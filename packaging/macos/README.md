# OpenNova macOS packaging

**Use `--candidate` for development, testing and local upgrades.** The builder leaves a signed `OpenNova.payload` in a `stage.noindex` directory. Never rename it to `.app`, open a staging copy, or keep an old `.app` beside an installation. Such copies can appear as extra launch targets and share the same profile.

## Native workbench candidate

The unified app keeps `local.opennova.workbench-candidate` and installs at `/Applications/OpenNova.app`. Use **OpenNova → 数据空间** to select a space, confirm, finish active work and quit with ⌘Q. Reopening a window or retrying startup keeps the current space. The selection takes effect on the next full launch. The old trial and separate friends Beta builds remain archived.

| Space | Profile under `~/Library/Application Support` | Bot / Web / Studio TTS ports | Keychain helper in `output/bin` |
| --- | --- | --- | --- |
| 主空间 (default) | `OpenNova Workbench Candidate` | 19760/19761/19762 | `siwc-keychain` |
| 旧 Beta 空间 | `OpenNova Beta` | 19960/19961/19962 | `siwc-keychain-beta` |
| 测试空间 | `OpenNova Test` | 20060/20061/20062 | `siwc-keychain-test` |

The launcher records only `main`, `beta` or `test` in the private file `~/Library/Application Support/OpenNova Data Space`. A missing file selects main. An invalid file stops startup before opening a database. Each space keeps its own WebKit sessions, projects, model settings and credentials. The app opens existing data in place. External projects remain at their original paths. Opening the same external project in different spaces edits the same files. Spark permissions follow the account in that space. Selecting a space does not change developer access.

During installation, the controller and installer coordinate on the channel directory under `~/Library/Application Support/OpenNova Upgrades.noindex`. For in-app upgrades starting with Build 75, the driver also holds an exclusive lock on `feature-upgrades/.launch-lock` in the main profile until it is safe to relaunch. The native launcher redirects Dock clicks to the independent progress window. The controller and its authorization child check the same lock before writing configuration. The directory may remain after an upgrade. Its presence alone never blocks startup.

The driver checks the service, workspace, runtime ID, build and both windows' web assets after restart. Only then does the installer retire old rollback packages. On failure the driver can restore the exact program exchanged by this transaction after idle and identity checks. It rechecks the recovered service and assets and records the outcome in the failed attempt's `status.json`. User data, external projects and applied source changes stay in place.

Studio TTS requires the deployment path `tts.studio_tts_dir` in the profile. The desktop controller reserves its own loopback port only while using Studio and connects it to a private SSH forward. If the port is busy, close the conflicting listener before retrying. The default Doubao provider does not use this port.

Build from the repository root on Apple Silicon macOS 15 or later with the repository dependencies and engines prepared, Node 24, pnpm, uv, standalone uv-managed Python 3.11.15, FFmpeg/ffprobe, Xcode tools and Git. Ensure `python3.11` selects the standalone interpreter. Homebrew framework Python is unsuitable for bundling.

### Build and validate offline

Starting with sequence 85, the main app shows `YY.MMDD.sequence` in **关于 OpenNova** and **设置 → 通用设置**. For example, `26.0109.85` denotes the 85th build, packaged on January 9, 2026 in the build machine's local time. For each new release, pass the next integer with `--candidate --feature-build N` and keep increasing it across dates. The installer compares the numeric `CFBundleVersion`. The source package keeps its independent version.

Each signed candidate writes a small JSON record to `output/macos/workbench-candidate/releases/` with the public version, time, source digest and signed launcher SHA-256. Match the latter against `shasum -a 256 /Applications/OpenNova.app/Contents/MacOS/OpenNova` to identify the exact installed artifact. A packaging record alone does not confirm installation.

Run `python3.11 -I -B scripts/macos/install.py --audit` to check the main installation at `/Applications/OpenNova.app`. It verifies the app identity and registration, checks for duplicate main apps, and reports the build and running status. Integrate the profile-aware host and account services before building. The builder rejects a missing or mismatched Keychain service for the default, `FRIENDS_BETA` or `TEST_PROFILE` compilation.

```sh
pnpm run build
python3.11 -I -B -m unittest discover -s scripts/macos/tests
node --test packaging/macos/tests/*.test.mjs
python3.11 -I -B scripts/macos/build.py --candidate
payload=output/macos/workbench-candidate/stage.noindex/OpenNova.payload
python3.11 -I -B scripts/macos/check_release.py "$payload"
python3.11 -I -B scripts/macos/smoke.py "$payload"
```

Keep the signed payload in this checkout for preflight checks against installed copies. The smoke suite uses temporary test data and simulated providers. Neither check requires a paid model. See the [trial and recovery guide](../../docs/product/macos-workbench-trial.md) for the separate data migration test.

If the builder reports an old `.app` in a legacy `stage` directory, verify the path, channel and build before moving that specific inactive build into a separate `.noindex` archive directory as `OpenNova.payload`. Keep it separate from the current staging payload. Retry the build after resolving the conflict.

### Unified DMG and compatibility checks

The release manager can produce a single DMG from the verified candidate above. Keep the same checkout, guide and signed payload throughout. The normal build and local upgrade do not create a disk image.

```sh
python3.11 -I -B scripts/macos/build.py --candidate --phase dmg
(cd output/macos/workbench-candidate/release && shasum -a 256 -c SHA256SUMS.txt)
```

The packager checks for local paths, account material and unexpected source files. It verifies the image, mounts it read-only and checks the enclosed app, all three profiles, the installation shortcut and guide before publishing `OpenNova-<version>-mac-arm64.dmg`, `SHA256SUMS.txt` and [安装说明.txt](统一版安装说明.txt). This build is ad hoc signed and has no Developer ID signature or Apple notarization. Manual replacement from the DMG does not run the local backup procedure.

Keep the original build inputs available through the DMG check. A few locked parsers contain PEM labels, and the pinned GnuTLS library embeds complete fixed samples. For those locations only, the audit compares the full original and signed file digests, the exact offsets and surrounding bytes, and both copies of the package lock or the local `native-build-inputs.json` record. API keys, invitations, additional markers and local paths still block delivery. On dependency or toolchain drift, independently verify the upstream package and review the full set of matches before updating the evidence in `unified_dmg.py`. Never derive new trusted hashes from a flagged payload alone or log the matching bytes.

1. Run `node --test packaging/macos/tests/data-spaces.test.mjs` for synthetic old Beta state, occupied ports, lock conflicts, cold starts, child environments and receipt preservation. The Python suite above simulates installation, recovery, signing and a mounted image. For an assembled app, `check_release.py` runs read-only diagnostics with a synthetic home and checks each helper against the build record.
2. For interactive acceptance use a disposable macOS account with a synthetic old Beta library, a project outside the library, simulated services and a pending test receipt. Never copy a personal library or Keychain. Verify the first launch opens main. Cancel a switch, then confirm Beta. Verify the current session stays in main. Quit and reopen. Confirm that Beta shows the original project and receipt without resubmitting any jobs.
3. Repeat with test and main. Confirm test starts empty and no space has acquired another space's account, cookies or settings. In the test fixture, hold the legacy library lock or either service port and check that opening the same space stops without changing its configuration. Release the fixture and retry. Check that a pending switch away from main blocks an in-app upgrade.

### Chrome Native Messaging

The unified app includes the unpacked extension in `Contents/Resources/app/extensions/browser` and the signed host in `Contents/Resources/runtime/bin/opennova-browser-native`. Keep the [public manifest key](https://developer.chrome.com/docs/extensions/reference/manifest/key) stable across upgrades. The unpacked extension ID is `cmdbmkpmhcgehnhjgdmhlogjlciapmnd`. A matching ID is only a routing constraint. The host also checks the launching Chrome process, and the Bridge requires a short-lived user intent before it can issue a pairing ticket.

Only an explicit connect or install action in the running `/Applications/OpenNova.app` can create the per-user [Chrome host manifest](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) at `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/local.opennova.browser.json`. This file contains the fixed path and the one allowed extension origin. An existing foreign file or alias blocks registration. Connecting activates Chrome without passing a URL. The extension initiates discovery at startup or on its reconnect alarm. Installing opens the [local instructions](浏览器扩展安装说明.txt) and reveals the extension folder in Finder. Chrome still requires the user to [load the unpacked directory](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world) and approve site access.

The host accepts one length-prefixed discovery frame. It checks the current application lock, voice launcher, process ancestry and accepted socket before sending a local Bearer request to `/desktop/native` over that same socket. The response is limited to the active profile, its loopback base, the protocol version and optional site and one-use ticket. A switch scheduled for the next launch cannot redirect a live connection. Multiple active profiles, mismatched process identities, unsafe files or a changed owner fail closed.

Offline verification uses a temporary HOME, the candidate Node 24 runtime and Python 3.11. Run these from the integrated checkout. The tests do not register with Chrome.

```sh
node --test packaging/macos/tests/browser-native*.test.mjs
python3.11 -I -B -m unittest discover -s scripts/macos/tests -p test_browser_native.py
```

The [fixture](tests/fixtures/browser-native.mjs) provides synthetic process listings, a private registration tree and a random loopback port. The [Darwin test](tests/browser-native-process.test.mjs) also exercises real process listings and accepted sockets with a disposable process tree. The release check validates the helper signature, extension ID, worker wiring and packaged dependencies. Existing releases without the host retain their old preflight path.

### Install or upgrade the local workbench

Finish or pause jobs, retain receipts and quit OpenNova and the old Beta with ⌘Q. Closing windows can leave services running. The local upgrade backs up the main profile only. For a data migration, take a separate [offline data backup](../../docs/research/opennova-team-recovery.md) first. Preview the target and check the channel and build number before installing.

```sh
python3.11 -I -B scripts/macos/install.py --candidate --dry-run
```

After the checks pass, use `python3.11 -I -B scripts/macos/install.py --candidate` and recheck with `python3.11 -I -B scripts/macos/install.py --audit`. Launch only `/Applications/OpenNova.app`. If a different application occupies the target, inspect it before proceeding. Do not delete apps by name.

When Bot data exists, `install.py --candidate` automatically creates and verifies an offline backup before replacing an existing main application. Each backup set under `~/.local/share/opennova/backups/` includes Bot state, Workspace, configuration, source code, external projects and the local `accounts` and `auth` directories when present. Routine upgrades and acceptance checks need no extra snapshots.

An upgrade saves the previous program at `~/Library/Application Support/OpenNova Upgrades.noindex/<channel>/<unique directory>/OpenNova.payload`. If installation fails after replacement, the installer attempts to restore the old program. This does not restore source code, user data or external projects. Check the installer report and the audit before reopening. For a later downgrade, verify data compatibility and preserve matching program and data backups before opening the older build.

A successful main upgrade keeps **one verified data backup set** from this upgrade and **one rollback package**, the program just replaced. Command-line upgrades remove older backups after installation checks and registration succeed. In-app upgrades also wait for a successful restart and service health check. The installer verifies the new rollback package before removing older main packages, including those from earlier installers. This applies even when the build number is unchanged.

Only registered, unmodified main upgrade data sets are eligible for removal. Separate migration backups, manual archives, trial backups, incomplete transactions and unrecognized directories are preserved. Builds alone, previews, first installs, skipped replacements and failed upgrades leave existing backups intact. Cleanup errors produce warnings and leave the new installation in place.

The workbench opens two AppKit windows containing the workbench and chat in WebKit. It starts in text mode. **窗口 → 显示工作台** and **窗口 → 显示对话** bring either window back. Use **OpenNova → 设置与诊断… → 登录 ChatGPT** only when an account is needed.

## Build details and legacy internal DMG

The builder supports `--phase runtime|assemble|finalize` for diagnosis. It stages Git-visible source from the current working tree, including uncommitted source changes, plus an explicit engine build-output allowlist. Local configuration, credentials, workspaces, user output, caches and tests are excluded. The engine artifacts must correspond to the current source before staging. Product web assets are rebuilt with the build machine's toolchain and copied into staging.

The runtime contains checksum-verified Node 24.24.0, standalone Python with a hashed dependency lock, native Swift helpers, the Silero model, FFmpeg and its relocated dynamic libraries, Git, and ripgrep. The runtime phase prepares pinned macOS 15 Homebrew bottles from `compat-bottles.json` without changing global installations. Finalization rejects native dependencies requiring macOS newer than 15.0 or absolute non-system library paths. Build source records stay outside the application. No Developer ID or signing account is required.

`stage-node.mjs` traverses the installed production workspace dependency graph, including peer and optional dependencies. It preserves internal relative links and rejects external or broken links. It does not run dependency installers on the destination machine. The app retains the source resources used by runtime package exports and executor hashes.

Running the builder without a channel flag targets the legacy `local.opennova.internal` control panel. This path is for DMG archival only. Never use this DMG to upgrade either installed workbench. Its staging payload is `output/macos/stage.noindex/OpenNova.payload`. For a phased legacy build, run `python3.11 -I -B scripts/macos/smoke.py output/macos/stage.noindex/OpenNova.payload` before `--phase dmg`. The archive goes to `output/macos/release`.

The legacy controller uses `~/Library/Application Support/OpenNova/` and ports 19560/19561. `OPENNOVA_APP_DATA` and both port variables can be overridden for isolated legacy tests. The controller defaults to text mode, never starts authorization automatically, and only stops the Bot process it started. Configured secrets are stored in private files and are not sent over its UI event stream. The Chinese guide inside the DMG applies only to this legacy package. The package excludes Chrome, personal project assets, account tokens and local TTS model weights.

## Computer Use in the workbench

The OpenNova host requests a guarded macOS accessibility snapshot. The helper retains native references only for that client. Each ordinary application action requires a new confirmation. The helper checks the process, window, original control, role, state and geometry again before setting a text value or performing AXPress. Candidate 34 changed the embedded helper's build identity from candidate 33. Use the Finder shortcut in the Computer Use panel to locate the running copy if macOS needs new permission.

Build 35 adds a short wait to `read` for ordinary applications. By default, the host allows about two seconds for two consecutive observations to agree on the identities and key properties of the eligible controls. On a cold Chrome launch, the address bar can appear before page controls. An optional `waitFor` value specifies the exact accessibility label (1–160 characters). The host then waits up to about four seconds for a unique, stable match and issues only that control's `targetId`.

Build 36 adds a 2.4-second pause when an approved read finds a complete Chrome or Chromium window tree without a web area. Chromium can [defer accessibility activation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/chrome_browser_application_mac.mm) while it receives repeated requests. The host pauses at most twice per read, keeps the same native connection and verifies the application and window again before continuing. The receipt records the number of pauses in `wait.pageWaits` when applicable. If the web area is still missing after both pauses, `wait.reason` is `chrome_page_pending` and no control IDs are issued.

The receipt reports `wait.status` (`ready` or `timeout`) and `wait.attempts`. A timeout leaves a read-only observation with no actionable targets. Verify the window and label before starting another `read`. An unresponsive application can also cause the native request to time out and abort. The practice app, title-only observations and screenshots skip this wait. After approval, the helper rechecks the original target without waiting for a replacement or retrying a write or click. See the [Computer Use guide](../../docs/computer-use.md) for an example.

Build 38 keeps Computer Use off at startup. The companion and workbench share one approval. Both windows honor the first decision. A second identical decision dismisses the prompt without retrying the operation. Use the [recovery procedure](../../docs/computer-use.md) if the last write may have reached the target. A single pending row in the Bot home's `bridge.sqlite` stores a random ID and the action kind. It contains no replay data. Queued and interrupted Computer Use turns cannot enter automatic network recovery. Before downgrading, stop both windows and check the original application for outstanding effects. An older backup cannot reverse desktop actions.

The candidate assembly builds the arm64 Harness helper, its capture companion and a separate local practice app. To prepare just these components for a source checkout, use the following commands from the repository root with Node 24 and a Swift 6 compiler available.

```sh
python3.11 -I -B scripts/macos/build.py --phase computer-use
python3.11 -I -B -m unittest discover -s scripts/macos/tests -v
```

Development uses `output/macos/computer-use/bundles.noindex/darwin-arm64/current.json` and `output/macos/computer-use/bundles.noindex/OpenNova Practice.app`. This staging change leaves the installed helpers and the system permission paths unchanged. The workbench carries only the selected generation under `Contents/Resources/app/engine/harness/packages/computer-use/cua-macos/native/bin/darwin-arm64/`. The helper executable is `<bundle>/DSH Computer Use.app/Contents/MacOS/dsh-cua-native`, where `<bundle>` is the content digest from `current.json`. The builder checks the digest, architecture, executable bits and nested signatures before and after signing OpenNova. The native smoke check resolves the installed path through the packaged provider without launching either application.

`Contents/Helpers/OpenNova Practice.app` has bundle identifier `local.opennova.computer-practice`. Its single window exposes `practice.window`, a 64-character field `practice.input`, the local preview button `practice.preview` and the result label `practice.result`. The preview stays in memory until the window closes.

This is a local development build. Swift 6 language mode rejects upstream actor-isolation code on the tested Xcode 16 and Command Line Tools 6.2.4 installations. The candidate uses Swift 5 language mode with warnings visible. The upstream publisher signs both native components ad hoc. macOS may ask for permission again after a code change. The helper manages its own standalone copy when launched from an outer bundle. Desktop authorization, actual AX input and capture require separate interactive testing. No Developer ID or notarization is included.
