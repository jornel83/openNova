# OpenNova 语音 Demo Agent

使用 **DeepSeek Harness + GPT-6.2 Sol High + OpenNova 独立 Sign in with ChatGPT 授权**。模型由官方 DevKit 调用，历史、会话和轮次由 Harness 管理。`worker.mjs` 通过 JSON 行协议提供 `ask → reply`，供 [语音客户端](../../tools/voice/README.md) 使用。

当前在 **MacBook Air** 执行，因为本机授权与 Keychain 存储已验证。Studio 仍负责 Vivian 推理；迁移 Studio 常驻 Agent 需要完成该机的独立授权和安全存储验证。

## 当前依赖和数据

| 项目 | 位置 / 版本 |
| --- | --- |
| Harness | 仓库内 `engine/harness/`；版本和本地补丁见根目录 `upstream.lock.json`，pnpm `11.28.5` |
| 启动方式 | 官方 SDK 启动 `dsh --profile sdk-minimal`，加载本目录 `voice.patch.yml`；通过 OpenNova 插件适配 |
| 官方 DevKit | 仓库内 `engine/siwc/`，提交 `0a36fefeb913055c8c7a1a29b63d82b96b2e841a`；`@siwc/local` 已构建 |
| 凭据加密程序 | `output/bin/siwc-keychain`（由仓库内 Swift 源码构建）；使用此前验证的 OpenNova Keychain 条目 `OpenNova.SIWC.Probe` |
| 独立注册与授权 | `~/.config/opennova-siwc-probe/`，沿用本次用户授权的 OpenNova 注册；凭据加密保存 |
| Harness 文字会话 | `~/.local/share/opennova/harness-home/sessions/`；不读取用户默认 Harness 配置 |

独立命令行工具可通过 `OPENNOVA_SIWC_STORAGE` 指定授权目录。`config/secrets.local.json` 中的豆包密钥不参与模型授权。不得读取或复用 Codex 的登录文件，也不自动使用环境中的其他模型 API Key。

### 统一版工作台

正式版启动器选定数据空间后，将 `OPENNOVA_DATA_PROFILE` 与 `OPENNOVA_APP_DATA` 一起传给宿主。切换空间需重新启动。ChatGPT 固定使用该空间的 `auth/`，模型配置和 Google OAuth 使用该空间的 `bot/`。命令行路径覆盖在统一版中不生效。

| 空间 | 数据目录 | `output/bin/` 下的钥匙串助手 | Swift 编译标记 |
| --- | --- | --- | --- |
| main | OpenNova Workbench Candidate | `siwc-keychain` | 无 |
| beta | OpenNova Beta | `siwc-keychain-beta` | `FRIENDS_BETA` |
| test | OpenNova Test | `siwc-keychain-test` | `TEST_PROFILE` |

模型配置优先沿用当前空间已保存的选择。旧主库若只有 ChatGPT 授权文件，保留原默认模型。旧 Beta 的 ChatGPT 占位项须有 `betaChatGPTSelected: true` 才生效。全新空间登录后需要主动设为默认，换号不会替换其他默认提供商。Spark 访客凭证保留各自的封装格式，模型登录和开发者模式均不授予 Spark 权限。

### 独立命令行工具

```sh
node services/agent/worker.mjs --check
```

这只检查独立订阅授权和模型目录。完整语音入口还会启动 Harness 验证实际配置。账户授权失效时运行 `node services/agent/authorize.mjs`，打开终端显示的本机入口，在 OpenAI 页面本人登录；不循环注册或回退到另一计费账户。

## 范围与实现

- `chatgpt.mjs`：官方客户端和 Keychain 加密读写，凭据不进入 stdout。
- `provider-core.mjs`：把 Harness 完整文字历史投影为官方 DevKit 的消息；仅完整成功的模型响应可提交，失败时不提交部分文字。
- `provider.mjs`：工作台使用固定的 Harness 模型标识以复用会话，在调用时读取工作台选择的提供商及模型。独立语音演示默认使用 ChatGPT。
- `voice.patch.yml`：中文语音交互提示词，关闭 Bash、PowerShell、工作目录工具和自动重试；保留运行时所需的工作目录服务。
- `worker.mjs`：校验授权和模型权限，维持单个 Harness 会话，退出时清理子进程。
- `result.mjs`：只接受当前轮次完整结束且未被中断的已提交回复。
- `authorize.mjs`：独立 OpenNova 登录入口；默认已连接时不重新授权。`--add-account` 添加并切换账号、保留旧账号，`--list-accounts` 列出账号，`--select-account ID` 选择已保存账号或接续其未完成授权。账号注册与凭据由 SIWC 分别保存，完成 OAuth 校验后才激活新账号。参见 [OpenAI 官方账号与会话说明](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)。

默认模式仍是文字对话适配，拒绝模型工具和图片输入。2026-10-13 新增的 `--web` 模式仅开放下面两种只读 Web 工具。视觉、文件和命令执行仍需另行接入。原轮流模式只朗读完整回复；默认持续模式按增量文本分句朗读；联网持续模式等待整轮完成后朗读。

## 联网工具桥接（2026-10-13）

```sh
pnpm run setup -- --chatgpt
pnpm run build
python3.11 tools/setup/bootstrap.py --check --web
OPENNOVA_PROXY=http://127.0.0.1:7897 /opt/homebrew/opt/node@24/bin/node tools/agent/chat.mjs --web
```

在 `config/voice.local.json` 的 `web.provider` 选择 `exa`（缺省）或 `deepseek`。真实密钥放在 Git 忽略的 `config/secrets.local.json`：分别使用 `web.exa_api_key` 或 `web.deepseek_api_key`；对应环境变量 `EXA_API_KEY` / `DEEPSEEK_API_KEY` 优先。只把所选后端的密钥交给 Harness，不自动切换或回退计费账号。默认不启用工具，只有显式 `--web` 加载 Web patch。CLI 支持 `/stop`、`/quit`；`--check` 只检查依赖、授权与运行时启动，不调用搜索。

DeepSeek 通过原生 `web-search-deepseek` 插件调用官方 Anthropic 兼容接口，搜索模型为 `deepseek-flash`，每次辅助模型请求最多一次服务端搜索、输出上限 2,048 Token。主对话模型继续使用 GPT-6.2 Sol High。每轮仍最多两次辅助搜索请求；这些限制不构成货币费用硬上限。仅取得链接和标题时，应按需 `web_fetch` 阅读正文后再做详细总结。

- `patches/siwc/0001-stream-items.patch`：在官方 DevKit 的 authenticated 路径增加 `streamItems`，沿用刷新和 Keychain。补丁已应用到 `engine/siwc/` 跟踪源码；根目录锁定安装并构建 `packages/local/dist/`，文本与工具路径共用该 SDK。没有向业务层暴露 token。
- `responses-protocol.mjs`：把允许的工具放进 `opennova` namespace，往返保留 call ID、结果、reasoning replay。只接收完成的输出；兼容订阅流的空 completed.output + output_item.done，截断、失败和取消不会提交可执行调用。
- `web.patch.yml`：沿用 Harness 原生 Web、DeepSeek 搜索、tool-web 和 timeout-policy。上游 0.3 移除 Exa 后，OpenNova 通过 `web-exa.mjs` 提供兼容适配，按配置只启用所选搜索后端。每轮最多 2 次搜索、3 次读取、6 次模型请求；每次搜索 1 个查询、最多 5 项，网页输出 12,000 字符。单次搜索 15 秒、读取 10 秒，从第一个 Web 工具启动至 Agent 完成最多 45 秒（包括工具间模型推理）、整轮 90 秒；不含 TTS。
- `time-context.mjs`：通过 Harness 上下文每步刷新本机时区与纽约时间，支持跨日会话；缺省年份与相对日期由提示规则结合上下文理解。
- `web-fetch-content.mjs`：通过 `web-http.mjs` 复用 OpenNova 的公网传输策略和原生网页转换，将原始 HTML 上限与模型文本上限分开，避免脚本 / 导航耗尽正文预算。没有浏览器执行或绕过站点访问限制。
- `web-http.mjs`、`web-http-network.mjs` 和 `web-http-policy.mjs` 延续 0.2.1 的公开地址限制。直连时校验全部解析地址并固定连接目标，配置代理时由代理解析域名并拒绝非公网 IP 字面量。原生联网、兼容模式和独立语音共用该传输层，保留同源跳转、匿名请求头、中文编码识别和 HTTP 错误状态。
- `web-policy.mjs` 在同一轮内去重。连续两次读取失败或临近时间 / 模型请求上限时关闭工具，留出最终答复机会。硬超时和用户取消仍有效。
- `web-policy.mjs`、`web-budget.mjs`：通过现有 control 插件注册 Harness hooks，原子计数、传播取消并清理定时器；不实现另一套 Agent 循环。
- `web-events.mjs`、`speech-text.mjs`：真实工具结果关联来源；同进程保留最近 100 项来源供追问。显示文本保留已核对的链接，播报文本去除链接、编号和代码块；搜索摘要与读取正文用 `retrieval` 区分。

JSONL ready 包含 `outputMode: incremental | settled-answer`。联网模式仅发送 `status{id,phase,step,toolCallId?}`、`sources{id,items}` 和最终 `reply{id,text,speechText,sources,sessionId}`，不发送工具循环中的正文 delta。错误与取消没有成功 reply。两条路径共享 ask / cancel / close 和会话管理。

显式探针：`node tools/agent/web_probe.mjs --protocol-only` 验证真实工具往返与取消后继续；`--live-web` 使用当前所选后端验证真实搜索、读取及来源追问；`--fetch-only` 是公开网页测试夹具，禁止实际搜索，不代表真实搜索已通过。结果保存在 Git 忽略的 `output/agent/web-verification/`。详见[验收记录](../../docs/research/opennova-web-search-verification.md)。

## 持续对话桥接（2026-10-12）

`stream-worker.mjs` 为 `--continuous` 提供 `ask(id,text)` / `cancel(id)` / `close` JSONL 控制，输出 `ready`、`delta`、`reply`、`cancelled` 或受控 `error`。`delta` 含应用请求 ID 与 Harness attempt ID；最终结果仍通过 `completedReply` 校验，部分生成失败不会作为成功回复。

`stream.patch.yml` 加载 OpenNova 自有的 `voice-control.mjs` 插件，监听 Core 的 `agent/assistant-stream`，通过 `Agent.cancel()` / `whenIdle()` 结算取消。`voice-socket.mjs` 为每次进程建立当前用户独占的临时 Unix socket（目录 0700），退出清理。SDK 继续负责启动与提交；没有修改 Harness 上游或假定 SDK 有不存在的取消接口。

当前只允许一个活跃模型请求，日常插话取消后复用同一 Harness 会话。Python 保持独立 stdout 读取器，取消不阻塞本地音频控制；迟到增量和音频按请求 / 播放代次过滤。模型中途失败时，已显示文字保留，剩余播报取消，不自动从头重播。

真实固定版本验证：首个增量早于最终回复；取消后同一会话能回答并记住暗号。云端偶发过载仍可能导致单轮失败，取消成功不等于后续网络请求必然成功。所有 Agent 测试使用 `node --test services/agent/tests/*.test.mjs`。

2026-10-12：两轮真实 Harness 对话通过；持久化日志含两个 `user/message` 和两个 `assistant/message`，第二轮能回忆第一轮暗号。官方独立授权记录见 [验证文档](../../docs/research/opennova-chatgpt-subscription-verification.md)。

测试：`node --test services/agent/tests/provider.test.mjs`。调试可显式设置 `OPENNOVA_DEBUG=1` 查看本机 SDK 堆栈；正常运行只显示受控错误码。

## Harness 升级验证（2026-10-13）

本机从 `v0.1.6-alpha.2` / `ddefc45f` 快进到用户仓库 `origin/master` 的 `v0.2.1-alpha.2` / `d7432673`，使用 Node `24.14.1`、pnpm `11.28.5` 完成锁定依赖安装、清理旧产物和完整构建。

新版 `sdk-minimal` 默认注册 `working_directory` 工具，真实对话首先复现 `voice_demo_tools_disabled`。在 OpenNova 的 `voice.patch.yml` 中禁用 `tool-working-directory` 后通过验证；Harness 源码保持干净，适配器继续拒绝工具调用。

- `bootstrap.py --check` 通过；环境安装测试 1 项、Agent 测试 16 项、语音客户端测试 53 项通过。
- 真实 GPT 流式对话通过：收到文本增量后完成回复，增量拼接与最终提交文字一致。
- 生成中取消后，在同一会话继续提问，能回忆前一完整轮次的暗号；测试进程退出并完成清理。
- 原轮流模式的 `worker.mjs` 真实回复与进程清理通过。

本机验证记录位于 Git 忽略的 `output/setup/harness-upgrade-20261013/`。本轮验证覆盖 Agent 升级及相关回归，未重新进行麦克风 → ASR → Vivian 的现场听感测试。

## 环境重建

从仓库根目录运行 `pnpm run setup -- --chatgpt`、`pnpm run build`。Harness/Bot/SIWC 源码随 OpenNova 分发，安装不再访问私人 SSH 仓库或相邻工程。`tools/setup/bootstrap.py` 只准备或检查 Keychain helper；三个上游版本统一由 `upstream.lock.json` 固定。已有 helper 与授权数据保留。

旧 Harness/SIWC 外部源码路径设置不再生效。独立命令行工具的授权存储路径仍可配置，helper 固定使用工程内产物。默认 `pnpm test` 已包含 SIWC 协议测试，可通过 `pnpm run test:chatgpt` 单独运行。源码或补丁变化后需重建；构建摘要会检测陈旧产物。完整步骤见[开发说明](../../docs/development.md)。前面的日期段落记录历史验证，当前安装方式以本节和根 README 为准。

Keychain helper 固定从仓库内加载，旧 `keychain_helper` / `OPENNOVA_KEYCHAIN_HELPER` 不再生效。macOS 构建自动生成此程序，不读取凭据。迁移已有机器时可保留已受系统信任的本机编译产物及其构建记录；Swift 源码更新后重新编译，系统可能要求重新允许该程序访问原 Keychain 条目，不应删除或重建现有授权。
