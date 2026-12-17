# OpenNova macOS internal package

The internal distribution is a locally signed arm64 application in a DMG. It is not Developer ID signed or notarized. The native AppKit control panel starts the existing OpenNova services and Chrome integration. It has a separate account store, Bot home, workspace and default ports (19560/19561).

Build on Apple Silicon macOS with the repository dependencies and engines already built, standalone uv-managed Python 3.11.15, uv, FFmpeg/ffprobe, Xcode tools, and Git. Build tools are not required on the destination machine.

```sh
pnpm run build
python3.11 scripts/macos/build.py
```

`python3.11` must refer to the uv-managed standalone interpreter, not a Homebrew framework interpreter. The builder supports `--phase runtime|assemble|finalize|dmg` for diagnosis. It stages Git-visible source from the current working tree, including uncommitted source changes, plus an explicit engine build-output allowlist. Local configuration, credentials, workspaces, user output, caches and tests are excluded. The engine artifacts must correspond to the current source before staging. Product web assets are rebuilt with the build machine's toolchain and copied into staging.

The application is assembled under `output/macos/stage/OpenNova.app`; distributables go to `output/macos/release`. Run `python3.11 -B scripts/macos/smoke.py output/macos/stage/OpenNova.app` before the `dmg` phase. The runtime contains checksum-verified Node 24.24.0, standalone Python with a hashed dependency lock, native Swift helpers, the Silero model, FFmpeg and its relocated dynamic libraries, Git, and ripgrep. The runtime phase prepares pinned macOS 15 Homebrew bottles from `compat-bottles.json` without changing global installations. Finalization rejects native dependencies requiring macOS newer than 15.0 or absolute non-system library paths. Build source records stay outside the application. No Developer ID or signing account is required.

`stage-node.mjs` traverses the installed production workspace dependency graph, including peer and optional dependencies. It preserves internal relative links and rejects external or broken links. It does not run dependency installers on the destination machine. The app retains the source resources used by runtime package exports and executor hashes.

All runtime writes belong in `~/Library/Application Support/OpenNova/`. `OPENNOVA_APP_DATA` and both port variables can be overridden for isolated tests. The controller defaults to text mode, never starts authorization automatically, and only stops the Bot process it started. Configured secrets are stored in private files and are not sent over its UI event stream.

Use the included Chinese installation guide for first launch, Chrome extension pairing and optional service configuration. The package does not include a Chrome browser, personal project assets, account tokens, or local TTS model weights.

## Native workbench candidate

Run `python3.11 scripts/macos/build.py --candidate` with the same build prerequisites. The locally signed app is written to `output/macos/workbench-candidate/stage/OpenNova.app`. **All copies of a channel share the same user profile**, including copies renamed or moved to /Applications. Check the installed bundle ID before launch. An existing candidate can contain accounts, pending work and scheduled jobs.

For a separate daily trial, run `python3.11 -B scripts/macos/build.py --trial`. The app at `output/macos/workbench-trial/stage/OpenNova.app` uses `local.opennova.workbench-trial`, `~/Library/Application Support/OpenNova Workbench Trial/` and ports 19860/19861. Verify it with `python3.11 -B scripts/macos/check_release.py output/macos/workbench-trial/stage/OpenNova.app` and the full smoke suite before copying it to `~/Applications/OpenNova 试用版.app`. The preflight matches the signed launcher against this checkout's staging copy. Keep that copy for later checks. Neither workbench channel produces a DMG. See the [daily trial, rollback and release checklist](../../docs/product/macos-workbench-trial.md).

The candidate opens two AppKit windows containing the workbench and chat in WebKit. Its bundle identifier is `local.opennova.workbench-candidate`. The Bot, workspace, account and logs live under `~/Library/Application Support/OpenNova Workbench Candidate/`, with local ports 19760 and 19761. The app starts in text mode. Use **OpenNova → 设置与诊断… → 登录 ChatGPT** for the first account authorization. **窗口 → 显示工作台** and **窗口 → 显示对话** bring either window back.

### Computer Use in candidate 36

The OpenNova host requests a guarded macOS accessibility snapshot. The helper retains native references only for that client. Each ordinary application action requires a new confirmation. The helper checks the process, window, original control, role, state and geometry again before setting a text value or performing AXPress. Candidate 34 changed the embedded helper's build identity from candidate 33. Use the Finder shortcut in the Computer Use panel to locate the running copy if macOS needs new permission.

Build 35 adds a short wait to `read` for ordinary applications. By default, the host allows about two seconds for two consecutive observations to agree on the identities and key properties of the eligible controls. On a cold Chrome launch, the address bar can appear before page controls. An optional `waitFor` value specifies the exact accessibility label (1–160 characters). The host then waits up to about four seconds for a unique, stable match and issues only that control's `targetId`.

Build 36 adds a 2.4-second pause when an approved read finds a complete Chrome or Chromium window tree without a web area. Chromium can [defer accessibility activation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/chrome_browser_application_mac.mm) while it receives repeated requests. The host pauses at most twice per read, keeps the same native connection and verifies the application and window again before continuing. The receipt records the number of pauses in `wait.pageWaits` when applicable. If the web area is still missing after both pauses, `wait.reason` is `chrome_page_pending` and no control IDs are issued.

The receipt reports `wait.status` (`ready` or `timeout`) and `wait.attempts`. A timeout leaves a read-only observation with no actionable targets. Verify the window and label before starting another `read`. An unresponsive application can also cause the native request to time out and abort. The practice app, title-only observations and screenshots skip this wait. After approval, the helper rechecks the original target without waiting for a replacement or retrying a write or click. See the [Computer Use guide](../../docs/computer-use.md) for an example.

Build 38 keeps Computer Use off at startup. The companion and workbench share one approval. Both windows honor the first decision. A second identical decision dismisses the prompt without retrying the operation. Use the [recovery procedure](../../docs/computer-use.md) if the last write may have reached the target. A single pending row in the Bot home's `bridge.sqlite` stores a random ID and the action kind. It contains no replay data. Queued and interrupted Computer Use turns cannot enter automatic network recovery. Before downgrading, stop both windows and check the original application for outstanding effects. An older backup cannot reverse desktop actions.

The candidate assembly builds the arm64 Harness helper, its capture companion and a separate local practice app. To prepare just these components for a source checkout, use the following commands from the repository root with Node 24 and a Swift 6 compiler available.

```sh
python3.11 -B scripts/macos/build.py --phase computer-use
python3.11 -B -m unittest discover -s scripts/macos/tests -v
```

Development uses `output/macos/computer-use/darwin-arm64/current.json` and `output/macos/computer-use/OpenNova Practice.app`. A candidate carries only the selected generation under `Contents/Resources/app/engine/harness/packages/computer-use/cua-macos/native/bin/darwin-arm64/`. The helper executable is `<bundle>/DSH Computer Use.app/Contents/MacOS/dsh-cua-native`, where `<bundle>` is the content digest from `current.json`. The builder checks the digest, architecture, executable bits and nested signatures before and after signing OpenNova. The native smoke check resolves the installed path through the packaged provider without launching either application.

`Contents/Helpers/OpenNova Practice.app` has bundle identifier `local.opennova.computer-practice`. Its single window exposes `practice.window`, a 64-character field `practice.input`, the local preview button `practice.preview` and the result label `practice.result`. The preview stays in memory until the window closes.

This is a local development build. Swift 6 language mode rejects upstream actor-isolation code on the tested Xcode 16 and Command Line Tools 6.2.4 installations. The candidate uses Swift 5 language mode with warnings visible. The upstream publisher signs both native components ad hoc. macOS may ask for permission again after a code change. The helper manages its own standalone copy when launched from an outer bundle. Desktop authorization, actual AX input and capture require separate interactive testing. No Developer ID or notarization is included.
