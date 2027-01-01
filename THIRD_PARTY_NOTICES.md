# Third-party source and notices

OpenNova original code is distributed under the root Apache-2.0 license. That does not replace the licenses of included or optional components.

| Component | Source directory | Upstream | License |
| --- | --- | --- | --- |
| DeepSeek Harness | `engine/harness/` | https://github.com/deepseek-ai/deepseek-harness | MIT; see `engine/harness/LICENSE` and its third-party notices |
| DeepSeek-Bot | `engine/bot/` | https://github.com/Fei2411/DeepSeek-Bot | Apache-2.0; see `engine/bot/LICENSE` and `engine/bot/ds-bot/LICENSE` |
| Sign in with ChatGPT DevKit | `engine/siwc/` | https://github.com/openai/sign-in-with-chatgpt-devkit | Sign-in with ChatGPT DevKit Noncommercial License v1.0; see `engine/siwc/LICENSE` |
| MediaPipe Tasks 0.10.35 (selected Python modules and native library) | macOS runtime | https://pypi.org/project/mediapipe/0.10.35/ | Apache-2.0, see `runtime/licenses/mediapipe-LICENSE` in the app |

The macOS build also fetches Google's [Face Landmarker model bundle, float16 version 1](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task) separately for offline inference. See [Google's Face Landmarker documentation and model card](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) for model information and usage guidance. The build pins both downloads by SHA-256 in `scripts/macos/build.py`.

The HTTP fetch and Exa providers under `services/agent/` and the user-text projection in `services/bot/web/harness-ui.jsx` adapt DeepSeek Harness 0.2.1-alpha.2 code under the MIT license in `engine/harness/LICENSE`.

Precise import commits, versions and preserved Harness patches are recorded in `upstream.lock.json`. All included copyright, LICENSE, NOTICE and dependency license files remain part of the source distribution. Harness contains additional third-party software with its own terms; consult `engine/harness/THIRD_PARTY_NOTICES.md` and the files accompanying each package. The upstream repository names and attributions are retained for provenance; OpenNova is an independent integration.

SIWC is included at the revision in `upstream.lock.json`. It has a **noncommercial license**, including restrictions on commercial development, use and redistribution. The root Apache-2.0 license does not replace or expand those rights. Preserve `engine/siwc/LICENSE`, `engine/siwc/THIRD_PARTY_NOTICES.md`, package notices and upstream attribution. OpenNova's SIWC modifications carry source-file change notices and the same SIWC license; see `patches/siwc/README.md` and `patches/siwc/LICENSE`. Bundling source does not grant access to OpenAI services or rights to OpenAI trademarks and branded assets.

OpenNova with ChatGPT sign-in includes the local SIWC runtime under `engine/siwc/packages/local/dist/`. OpenNova modified the structured response and streaming support in `errors.js`, `index.js`, `items.js`, `responses.js` and `stream-transport.js`, and sign-in diagnostics in `oauth.js`. The modified modules retain change notices and the SIWC Noncommercial License v1.0. The distribution includes `engine/siwc/LICENSE`, `engine/siwc/THIRD_PARTY_NOTICES.md`, `engine/siwc/docs/dependency-inventory.json` and the notices included with its runtime dependencies.

Package dependencies are recorded in their respective lockfiles and retain their own licenses.

Audio/model weights, cloud services and account authorization are not distributed with the source. Follow the selected provider or model's terms when obtaining and using them. Existing component-specific notices in `services/`, `tools/` and `videos/` continue to apply.
