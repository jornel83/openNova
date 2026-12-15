// Modified by OpenNova: bound first output and subsequent stream inactivity independently.
// Modifications use the SIWC Noncommercial License v1.0; see ../../../LICENSE.
import { ChatGPTError, isObject } from "./errors.js";
import type { StreamTransportEvent } from "./types.js";

const firstOutputMs = 300_000;
const idleMs = 180_000;
const contentDeltas = new Set([
  "response.output_text.delta", "response.reasoning_text.delta", "response.reasoning_summary_text.delta",
  "response.function_call_arguments.delta", "response.refusal.delta",
]);

export function streamDeadline(caller: AbortSignal, observe?: (event: StreamTransportEvent) => void) {
  const controller = new AbortController();
  const signal = AbortSignal.any([caller, controller.signal]);
  let timer: ReturnType<typeof setTimeout>;
  let receivedOutput = false;
  let progressChars = 0;
  let outputChars = 0;
  const completedItems = new Set<number>();
  function emit(event: StreamTransportEvent) {
    try { observe?.(event); } catch { /* Observers do not own the request. */ }
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new ChatGPTError(
      receivedOutput ? "model_stream_idle_timeout" : "model_first_response_timeout",
      receivedOutput ? "ChatGPT stopped sending output." : "ChatGPT did not send its first output in time.", true,
    )), receivedOutput ? idleMs : firstOutputMs);
    timer.unref?.();
  }
  arm();
  emit({ type: "request-dispatched" });
  return {
    signal,
    headers() { emit({ type: "response-headers" }); },
    progress(event: Record<string, unknown>) {
      let size = 0;
      if (contentDeltas.has(String(event.type)) && typeof event.delta === "string") size = event.delta.length;
      // Some responses expose complete tool arguments or opaque reasoning only at item completion.
      if (event.type === "response.output_item.done" && typeof event.output_index === "number"
        && !completedItems.has(event.output_index) && isObject(event.item)) {
        const item = event.item;
        const material = item.type === "function_call" ? item.arguments : item.type === "reasoning" ? item.encrypted_content : undefined;
        if (typeof material === "string" && material.length) {
          size = material.length;
          completedItems.add(event.output_index);
        }
      }
      if (!size) return;
      receivedOutput = true;
      arm();
      if (event.type === "response.output_text.delta") emit({ type: "model-text", outputChars: outputChars += size });
      else emit({ type: "model-progress", progressChars: progressChars += size });
    },
    checkTimeout() { controller.signal.throwIfAborted(); },
    close() { clearTimeout(timer); emit({ type: "request-ended" }); },
  };
}
