# OpenNova 开发与上游维护

## 源码与包管理边界

`engine/harness/`、`engine/bot/` 和 `engine/siwc/` 是普通 Git 跟踪目录。它们由 `git subtree --squash` 导入，源码压缩包中也完整存在；运行时不会克隆或链接外部 Harness/Bot/SIWC。三个上游各自的 README、测试、许可、开发文档与锁文件均保留。子目录中的 `.github/workflows` 不作为 OpenNova 根目录工作流执行。

根目录是产品编排层，保留独立依赖边界，避免迁移时改写上游整个 workspace：

| 项目 | 依赖锁 | 安装 |
| --- | --- | --- |
| 桌面桥接 | `services/bot/desktop/package-lock.json` | 根 setup 自动 npm ci |
| OpenNova | `pnpm-lock.yaml` | 根目录 pnpm frozen install |
| Harness | `engine/harness/pnpm-lock.yaml` | Harness 目录 pnpm frozen install |
| Bot 插件 | `engine/bot/ds-bot/package-lock.json` | Bot 目录 npm ci |
| SIWC | `engine/siwc/package-lock.json` | npm ci，选择 @siwc/local 和根构建依赖 |

根目录 `pnpm run setup` 依次执行以上安装；设置 `CI=true`，防止 Harness 安装脚本修改 OpenNova 的 Git hooks。Node 固定主版本 24，pnpm 固定 11.28.5。需要 C/C++ 编译工具；macOS 使用 Xcode Command Line Tools。开发环境需预装 Python 3.11、uv 和 FFmpeg 才能运行完整测试。

`pnpm run build` 调用上游构建，再使用根目录声明的 esbuild 构建 OpenNova 网页。Bot 通过 `services/bot/resolve.mjs` 从仓库内 Harness 的包 exports 加载 peer，避免 Cordis/运行时实例重复；网页同样复用 Harness 的 React。OpenNova 直接加载受版本管理的 `services/bot/host.mjs`，不在用户数据目录生成可执行插件包装器。

## 构建与验证

```sh
pnpm run setup
pnpm run build
pnpm run doctor
pnpm run audit:sources
pnpm test
pnpm run test:bot
```

默认回归包括产品 Node 测试和 ASR、语音、TTS、安装器、视频、文档、图片的 Python 测试。运行时冒烟测试会在临时目录启动真实 Harness/Bot，使用本地模拟模型验证请求、取消和重启后历史，不使用用户的 Bot 状态、模型凭据或麦克风。`test:bot` 运行被导入 Bot 的完整测试集，通过相同的包解析规则加载 Harness。

构建完成后写入 `output/build/manifest.json`，记录源文件内容摘要、上游版本、Node 主版本与运行时产物摘要。启动时拒绝缺失或陈旧构建；源码、锁文件或适配层变化后重新 `pnpm run build`，依赖变化先 `pnpm run setup`。诊断不会把 OpenNova 的 HEAD 当成 Harness 的来源版本。

源码 ZIP 无需 `.git` 也可安装和构建：Harness 的展示用构建标识由编排器传入，有 Git 时使用 OpenNova 提交，无 Git 时使用内容摘要；上游来源始终以 `upstream.lock.json` 为准。源码包内不能包含机器配置、`node_modules`、缓存和构建产物。

macOS CI 从 `git archive` 导出的临时源码运行同一套 setup/build/test/test:bot 命令，验证无 Git 元数据的安装路径，并故意提供无效的旧 Harness 路径。首次安装需要联网和数 GB 空间。工作流使用 GitHub [运行器镜像列表](https://github.com/actions/runner-images#available-images) 中的 `macos-15` arm64 环境。

### 测试分组与跳过项

在 macOS 上，`pnpm test` 自动运行桌面控制器、原生打包、安装回退和诊断脱敏测试。单独复测可运行 `pnpm run test:macos`。真实嵌套签名测试需要 Apple Silicon 构建产物，CI 已在测试前执行 `python3.11 -I -B scripts/macos/build.py --phase computer-use`。本地缺少该产物时会列出跳过原因。这个构建步骤只在工程输出目录准备辅助程序，无需安装应用或开启电脑操作权限。

视频测试优先使用 `OPENNOVA_PORTRAIT_PYTHON`，图片组优先使用 `OPENNOVA_IMAGE_PYTHON`。默认分别选用首帧技能锁和图片锁对应的 Python 3.11 环境。可用 `pnpm run setup -- --image-only` 准备这两套环境。缺少对应环境时会退回 `OPENNOVA_PYTHON` 或 `python3.11`，测试过程不会自行下载依赖。

旧版图片 SDK 的兼容性用例在独立进程中运行。参见[隔离安装与离线检查](../tools/image/README-openai-legacy.md#独立运行环境)。`pnpm test` 在设置了 `OPENNOVA_LEGACY_SDK_PYTHON` 或已存在 `output/image/runtime/py311-sdk354/bin/python` 时运行这一组。两个位置都不可用时会单独列出该组和补测方法。CI 显式准备并指定解释器。专用命令 `pnpm run test:legacy-sdk` 要求解释器及锁定版本匹配，空组、跳过或失败均返回非零退出码。

命令结束时，`OpenNova skipped tests or groups` 逐项列出用例或整组跳过原因，包括 Python 在类初始化时产生的跳过。CI 中视频、图片和 macOS 打包 Python 组有跳过时会失败。每组的原始测试输出仍实时显示。

### 短时稳定性测试失败后

短测与正式构建共用 `output/team-soak.lock`。短测成功后清理临时目录。失败时，测试输出中的 `Retained` 指向保留的私有目录。先查看 `exit.json`、`runner.log` 和 `run/` 下已有的 `owner.json`、`status.json`、`result.json`、`host.log`。手动运行 `scripts/team-soak.mjs` 时，`--home` 指向运行目录本身。日志和数据库留在本地。

运行 `node scripts/team-soak-lock.mjs --inspect` 只读检查当前锁。只有 `recoverable` 为 `true` 且已核对运行编号时，才可使用 `node scripts/team-soak-lock.mjs --recover <runId>`，将占位符替换为本次编号。恢复时会再次检查原进程身份、结果归属和清理状态。构建锁、活动进程、缺失报告或清理未确认的情况均需保留现场，核查原运行进程和日志。不要删除未知锁来重试。

## ChatGPT 授权与语音依赖

```sh
pnpm run setup -- --chatgpt
pnpm run build
pnpm run test:chatgpt
node services/agent/authorize.mjs
pnpm start
```

`upstream.lock.json` 统一管理 Harness、Bot、SIWC。SIWC 源码在 `engine/siwc/`，构建在 `engine/siwc/packages/local/dist/`；文本与工具模型调用使用同一套 SDK。旧的 `output/deps/siwc/` overlay 不再被读取，旧外部 SDK 目录保留但不参与运行。`patches/siwc/0001-stream-items.patch` 已应用到跟踪源码，构建时不要再次应用。

默认 `pnpm test` 包含 SIWC 协议测试；`pnpm run test:chatgpt` 可以单独运行这些测试。它们使用模拟响应，不登录、不访问 Keychain。上游 SDK 本地测试可运行 `node --test engine/siwc/packages/local/test/*.test.mjs`。`--chatgpt` 准备仓库内的 macOS Keychain helper；macOS 的 `build` 也自动完成此步骤，`bootstrap.py --check --web` 只检查本地依赖；`--web` 作为兼容参数保留。

旧 `agent.harness_root`、`agent.siwc_root`、`agent.keychain_helper` 以及对应的源码路径环境变量不再决定实现位置。Keychain helper 源码在 `services/agent/keychain.swift`，本机产物固定为 `output/bin/siwc-keychain`。构建记录其源码和二进制摘要，缺失或变更时原子重建，不访问 Keychain。迁移已有安装时保留已受系统信任的程序副本及摘要；全新安装从完整 Swift 源码编译。Keychain 条目身份不变；新编译的程序可能需要系统访问许可，不应删除原条目。`OPENNOVA_SIWC_STORAGE` 继续指定外部授权数据，原会话和记忆仍在仓库外。配置文件与凭据不要提交到仓库。

`pnpm run audit:sources` 可在 checkout 或无 Git 源码包内检查源码链接、嵌套仓库、submodule/gitlink 和包清单中的本地路径依赖。它排除安装依赖与生成产物，不能替代对任意自定义插件的人工审阅。产品默认路径回归还验证旧外部 SDK/helper/video 路径不会改变实现。Node、Python、Swift、uv、FFmpeg 和通过锁文件安装的第三方包仍是正常环境依赖；可选 Studio TTS 是本仓库服务的远端部署，位置必须显式配置。

SIWC 原始代码和 OpenNova 对其所做的修改采用其 **Noncommercial License v1.0**，保留在 `engine/siwc/LICENSE`、`patches/siwc/LICENSE` 中；其非商业限制不因纳入 OpenNova 而改变。OpenNova 独立自有代码继续采用根目录许可。不要将整个源码包描述为全部采用 Apache-2.0。

## 同步上游

导入来源和精确 SHA 见 `upstream.lock.json`。Harness 基线为 `5cbf6b8d614020bb10f4c1343b0f26c61a40767f`，Bot 基线为 `20ebc9213cbbde7249d71786765f86be00dc6663`，SIWC 基线为 `0a36fefeb913055c8c7a1a29b63d82b96b2e841a`。当前 Harness 快照的版本字段为 `0.3.0-rc.2`。旧补丁 `bf89008192` 和 `cccbe9cb47` 的公网限制、编码和错误处理由 `services/agent/web-http*.mjs` 继续维护。已应用的 Markdown 和 Bot 补丁与校验值见清单。

先保证工作区干净，在维护分支同步。以下 `<reviewed-upstream-ref>` 必须替换成已审阅的上游 tag 或提交；不要将这些命令作为日常启动步骤：

```sh
git subtree pull --prefix=engine/harness https://github.com/jornel83/deepseek-harness.git <reviewed-upstream-ref> --squash
git subtree pull --prefix=engine/bot https://github.com/Fei2411/DeepSeek-Bot.git <reviewed-upstream-ref> --squash
git subtree pull --prefix=engine/siwc https://github.com/openai/sign-in-with-chatgpt-devkit.git <reviewed-upstream-ref> --squash
```

每次只同步一个组件，审阅差异、解决与本地补丁的冲突，更新 `upstream.lock.json` 的 `revision`、`version` 和适用补丁。SIWC 的修改文件保留变更声明，刷新已应用补丁及其 SHA-256；若上游已收录补丁，明确记录其退役。保留 subtree merge/squash 的提交消息和 `git-subtree-*` 元数据，否则下次同步可能找不到基线。导入后的普通修复提交无需伪造 subtree 元数据。

优先在 `services/` 编写 OpenNova 策略与插件；确需改动 `engine/` 时遵循相应目录的 AGENTS.md，使用单独的、可解释的补丁提交，不大规模重命名上游包。不能同时保留另一个作为运行时依赖的 Harness 副本。

同步后运行安装、构建、产品回归、Bot 回归和受影响 Harness 包测试。涉及模型协议再运行上游 SIWC 测试；涉及音频再做真人测试。最后验证全新源码导出，更新许可与第三方声明后发布。仅升级 manifest 中的版本而未更新源文件会被检测为不匹配。

## Harness 0.3 迁移验证

开发环境使用 Node 24.22.3 以上的 24.x，CI 和内部 macOS 包固定为 24.24.0。启动器优先使用 `OPENNOVA_NODE`，随后检查 PATH 和 Homebrew。主机、SDK 任务、语音共用同一份引擎。工具可见范围按 Agent 和当前请求计算，执行时再次检查。Web 配置显式关闭 `ui-cua` 和 `cua-runtime`。[电脑操作](computer-use.md)通过独立的前台工具接入原生通道。默认关闭，系统授权由用户在面板中主动发起。

在已构建的新版工程中运行以下命令。参数是另一个已完成构建的升级前 OpenNova 工程根目录。工具使用独立的临时目录、本机临时端口和模拟模型，在退出时清理自己的测试数据。

```sh
node scripts/verify-harness-migration.mjs /absolute/path/to/previous/openNova
```

脚本用旧版创建聊天、项目记忆、图片、交付文件和暂停的 Agent 任务，停写并验证备份。新版在原路径续跑、重启并核对任务回执、历史、文件内容和图片预览。回退时分别恢复 Bot 快照和同级 Workspace 副本，用旧版确认历史和任务未改变。退出后删除临时数据。日常数据的回退另按[团队恢复规程](research/opennova-team-recovery.md)操作，不让旧程序直接写入新版数据。

也可以把已签名候选包的代码目录作为第二个参数。脚本在隔离的本地服务中检查两个窗口的网页资源、电脑操作默认关闭及切换前后的数据。它不打开应用、不连接原生辅助程序，不需要模型授权。

```sh
node scripts/verify-harness-migration.mjs /absolute/path/to/previous/openNova \
  "output/macos/workbench-candidate/stage.noindex/OpenNova.payload/Contents/Resources/app"
```

第一参数也可以指向旧版已构建的 `.app/Contents/Resources/app`，两端 Harness 修订须不同。打包产物不含测试目录，脚本会从当前源码载入离线模拟模型。只使用受信任的本机工程或安装包。

用 `git archive` 导出的源码验证无 Git 构建。macOS 打包依赖 Git 文件清单，须在干净的 Git 工作区运行。本机开发、测试和升级使用正式版 `--candidate`。按[工作台升级流程](product/macos-workbench-trial.md#本机安装与升级)对 `OpenNova.payload` 预检、冒烟，再用 `install.py` 安装到 `/Applications/OpenNova.app`。同一通道的所有副本共用数据目录和端口，避免直接启动构建副本。运行 `python3.11 -I -B scripts/macos/install.py --audit` 只读检查正式版安装路径、注册状态和额外副本。

## 本次验证边界

已在 macOS/Apple Silicon、Node 24.24.0 环境进行整合；仓库内 Harness/Bot 的完整构建和本地模拟模型测试覆盖加载、数据持久化与取消。CI 配置用于后续重复验证，其远端运行结果以实际 CI 为准。Linux/Windows 产品入口、真实云端调用和目标设备麦克风效果不在本次自动验证范围内。

本次整合的具体命令范围、计数和源码导出结果见[整合验证记录](research/opennova-engine-subtree-verification.md)。

SIWC 纳入仓库后的验证和原目录切换记录见[SIWC 整合验证](research/opennova-siwc-subtree-verification.md)。

工程外源码引用复查、检查命令和数据保留结果见[源码独立性验证](research/opennova-source-independence-verification.md)。

桌面交互源码在 `extensions/browser`、`services/bot/desktop` 和 `tools/desktop`。根 setup 安装其锁定依赖，默认测试包含扩展测试；构建摘要包含扩展源码。`pnpm start` 与语音入口默认只打开右侧 Nova 面板，工作窗口按需打开；`--no-ui` 用于无窗口运行。
