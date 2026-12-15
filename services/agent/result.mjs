/** Accept only the current turn's successfully committed, uninterrupted assistant text. */
import {safeError} from './errors.mjs';

export function completedReply(result) {
  const terminal = result.events.findLast(event => event.type === 'turn/end');
  if (terminal?.data?.reason?.kind === 'error' && terminal.data.reason.error) {
    const error = safeError(terminal.data.reason.error);
    const turn = terminal.data.turn;
    // A tool can fail after a successful model step. Attribute only a failed model attempt.
    const last = Number.isSafeInteger(turn) && result.events.findLast(event =>
      event.data?.turn === turn && ['step/start', 'assistant/message', 'assistant/attempt'].includes(event.type));
    const step = last?.data?.step;
    const finish = last?.type === 'assistant/attempt' && Array.isArray(last.data.stream) && last.data.stream.at(-1)?.chunk;
    if (Number.isSafeInteger(step) && step > 0 && finish?.type === 'finish' && finish.reason?.kind === 'error') {
      error.modelStep = step;
    }
    throw error;
  }
  const assistant = result.events.findLast(event => event.type === 'assistant/message');
  const text = assistant?.data?.message?.content
    ?.filter(block => block.type === 'text').map(block => block.text).join('');
  if (terminal?.data?.reason?.kind !== 'completed' || !assistant?.data ||
      assistant.data.interrupted || assistant.data.turn !== terminal.data.turn ||
      !text?.trim() || text !== result.finalResponse) throw new Error('incomplete_agent_turn');
  return text;
}
