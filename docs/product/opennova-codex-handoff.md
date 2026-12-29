# OpenNova App 开发进展与 Codex 工程交接文档

> **首次接手请先读 [Codex 交接指南](../../CODEX_HANDOFF.md)。** 本页保留历史设计和当时的本机验证记录。请按当前分支的源码、测试和最新指南搭建自己的环境。

> 更新时间：2026-12-01
>
> 当前分支为 `codex/workbench`，修复前基线为 `9024ec0e82`。
>
> 适用对象：接手 OpenNova 继续迭代开发的 Codex / 研发工程师

> **2026-12-18 打包说明更新**　以下验收和待办保留交接时的记录。旧候选包路径、从构建目录启动和用内部 DMG 升级的做法均已停用。当前请按[本机工作台升级流程](macos-workbench-trial.md#本机安装与升级)操作。

---

## 1. 交接速览（先读这里）

OpenNova 是一款面向持续协同与专业内容生产的 macOS 双窗口 AI 助手应用（**左主窗：Luminous Optical Studio 多场景工作台**；**右伴随窗：Nova 实时语音/快捷对话窗**）。

截至本次交接，OpenNova 已完成从底层引擎整合、持续语音、项目上下文、多员工后台任务，到 **双窗口视觉统一** 与 **项目对话流 100% 真大模型动态卡片驱动** 的核心改造：

1. **工作台（Workbench）与原型同步**：完成「工作台 / 员工 / 任务」三栏内嵌圆角画布、浅色/深空双主题切换、`film`（医美影像）/ `social`（自媒体）/ `general`（通用）三场景入口与本地目录原生选择（`NSOpenPanel`）。
2. **伴随对话窗（Companion Chat）重构**：统一升级为 Luminous Optical Studio 浅色/深空双主题（与工作台实时跨窗同步），配备自动折叠光学声波环、顶部项目切换胶囊、一体式圆角输入坞与弹窗式音频设备面板。
3. **移除前端假状态机，打通真 LLM + `@json-render` 动态卡片管线**：彻底删除原先基于 `localStorage` 硬编码的 `RecastWorkflowCard` 与 `ProductionWorkflowCard`；保留新建项目初始表单，提交后流式上传真实素材至 `<project.workspace>/inputs/` 并触发首轮 `gpt-6.1-sol` 推理，在对话流内动态生成 `MediaGallery`、`InteractiveFormCard`、`VideoReviewCard` 卡片。
4. **验证与候选包就绪**　后端、前端与 macOS 打包共 **16 个测试套件 / 119 项断言全部通过**。当时构建的候选包已通过本地签名校验。

> **基线已保存。** 原有 28 个已修改文件以及 14 个新增文件（含本文）已分四次提交，从 `f7b283e913` 到 `9024ec0e82`，排除了 `.DS_Store` 和构建产物。后续从当前分支 HEAD 继续，先检查工作树，保留本地改动。

---

## 2. 系统架构与模型底座

### 2.1 仓库源码边界（零外部私有仓库依赖）

`engine/` 下三个核心底座均通过 `git subtree` 完整纳入本仓库，由根目录 `upstream.lock.json` 锁定版本与补丁摘要，日常开发优先在 `services/`、`packaging/`、`skills/`、`tools/` 编写产品逻辑：

| 目录 | 职责 |
| --- | --- |
| `engine/harness/` | DeepSeek Harness 运行时：Agent 工具循环、会话存储、上下文压缩、Cordis 插件体系 |
| `engine/bot/ds-bot/` | DeepSeek-Bot 插件底座：员工编排、后台任务管理、通知与状态机 |
| `engine/siwc/` | OpenAI Sign in with ChatGPT (`@siwc/local`) 官方 DevKit（含 `streamItems` 工具流补丁） |
| `services/agent/` | OpenNova 模型适配器（`provider.mjs`）、SIWC Keychain 凭据加密、Responses 协议投影、原生文件读取器 |
| `services/bot/` | Bot 宿主（`host.mjs`）、项目存储与路由、安全素材上传/预览、团队与技能、Web API/SSE 及 React 双前端（`services/bot/web/`） |
| `packaging/macos/` | 原生 AppKit 启动器（`Launcher.swift`）、无缝透明标题栏双 WebKit 窗口（`ProductWindows.swift`）与独立运行时打包器 |
| `skills/` · `tools/` | 内置技能（`aesthetic-video-workflow`、`video-production`、`image-production`）及音视频/文档/ASR Python 工具 |
| `extensions/browser/` | Chrome 桌面浏览器受控交互扩展 |

### 2.2 大模型与多模态工具分层（含硬门禁说明）

- **唯一 Agent 推理主模型：`opennova-chatgpt / gpt-6.2-sol`（GPT-6.2 Sol High）**
  - **授权链路**：通过 `services/agent/chatgpt.mjs` 调用 SIWC OAuth 独立订阅登录，凭据经 `output/bin/siwc-keychain` 存入 macOS Keychain（不读取环境变量通用 `OPENAI_API_KEY`）。
  - **硬门禁锁定**：`services/bot/configuration.mjs` 显式禁用了 Harness 自带的 `llm-deepseek`、`llm-deepseek-account`、`llm-pi-ai`；`services/bot/model-gate.mjs`、`services/bot/host.mjs`、`services/bot/team/registry.mjs` 对**主对话、项目意图路由、上下文压缩、后台员工任务（`background_agent_start`）**强制校验 `provider === 'opennova-chatgpt' && model === 'gpt-6.2-sol'`，其他模型会触发 `bot_model_not_allowed`。所有模型请求固定发送 `reasoning.effort: high`。
  - **本地多模态附件读取（`document_read`）**：`services/agent/native-file-reader.mjs` 同样使用 GPT-6.2 Sol High 原生读取 PNG/JPEG/WebP、PDF、DOCX、XLSX（单文件上限 `20 MiB`）。
- **非推理专项工具模型（仅在 Agent 调用对应工具时内部触发）**
  - **视频生成（`services/bot/skills/video.mjs`）**：火山方舟豆包 Seedance 系列（动态小样默认 `doubao-seedance-2-0-fast-260128`，成片默认 `doubao-seedance-2-5-260628`，密钥读取 `ark.key`；另支持 Spark / MiniMax H3 Veda）。
  - **图片与动图生成（`services/bot/images/generator.mjs`）**：`image_generate` / `gif_generate` 角色定稿生图、改图与 GIF 合成抽帧。
  - **联网搜索辅助（可选）**：启用 `web.enabled` 后支持 Exa 或 DeepSeek 官方检索（内部辅助模型 `deepseek-flash`）。
  - **持续语音（ASR / TTS）**：豆包流式 ASR + 本地 Studio Vivian (MLX) 或豆包云端 TTS（默认音色 `zh_female_vv_uranus_bigtts`）。

---

## 3. 已完成功能里程碑汇总

### 3.1 基础能力、项目上下文与文档链路（A1 / A2 / A4）
- **持续语音与流式播报**：支持 VAD 语音打断、最终答案流式提前上屏与按句预合成 TTS（`services/agent/speech-text.mjs` 自动剥离 Markdown 链接与代码块，避免朗读 JSON/代码）。
- **A1 项目上下文（`services/bot/projects/`）**：支持项目新建、置顶、归档、恢复与外部本地工作目录绑定；自然语言自动区分「项目工作（`focus: 'work'`）」与「日常闲聊（`focus: 'daily'`）」；支持记录决策/备选/待定项（`project_record`）及 `@json-render` 渲染的项目接续摘要。
- **A2 / A4 文件读取与文档生成**：接通本地文件与当前桌面打开文档读取（`document_read`）、可编辑 Word 与中文多页 PDF 生成（`document_generate`）及改动预览审批卡片（`ApprovalCard` / `document_proposal_decide`）。

### 3.2 后台任务与多员工团队系统（Team M1–M5）
- **后台执行**：支持前台短命令 `bash`、后台长耗时命令 `background_task_start` 以及独立工作区多步 Agent 任务 `background_agent_start`（默认 `permission: 'full'` Full Access），支持事件规则自动接续（`background_agent_rule`）。
- **总管验收与主动通知**：普通后台任务完成后默认由独立只读总管会话核验成果与证据，通过后释放前置依赖并通过 `services/bot/team/notifications.mjs` 在对话/语音中主动汇报（支持一键跨窗定位任务详情）；支持任务值守提醒、任务关闭与归档恢复。
- **技能库与医美工作流迁移**：内置版本化技能与经验候选沉淀；已完成 `aesthetic-video-workflow` 与 `video-production` 迁移验证（含人像首帧 `asset://` / 本地首帧校验、防重提交、FFmpeg 时间线裁剪拼接）。

### 3.3 多场景工作台重构（Luminous Optical Studio Workbench）
- **三栏壳层与双主题**：左侧 `66px` 一级导航（「工作台」「员工」「任务」）+ 中间 `244px` 可折叠场景项目树/筛选侧栏 + 右侧浮起圆角画布；支持 `浅色 / 深空` 主题即时切换、`⌘K` 全局搜索弹窗与窄窗（`≤ 780px`）响应式抽屉。
- **场景化新建入口**：
  - 欢迎页：呼吸光学 Nova 环 + 居中圆角输入框 + 左下角向上弹出的可搜索场景选择器 + 场景快捷示例。
  - `film`（医美影像）：2×2 实景卡片（「参考片换角色」「关键帧出图」「镜头生成」「剪辑成片」），其中「参考片换角色」配备三格光学取景器初始素材上传台（模板视频 + 前状态图 + 后状态图）与本地目录选择。
  - `social`（自媒体）：2×2 实景卡片（「选题策划」「图文创作」「封面设计」「发布排期」）及结构化简报初始表单。
  - `general`（通用）：直接进入空白项目对话。

### 3.4 伴随对话窗（Companion Chat）重设计与跨窗协同
- **视觉对齐与窗口精简**：重写 `services/bot/web/app.jsx` 与 `app.css`，与工作台共享 Luminous Optical Studio 色彩/圆角/字体令牌，并通过 `storage` 事件实时同步浅色/深空外观；`ProductWindows.swift` 将伴随窗默认尺寸调整为 `420×780`（最小 `380×600`），工作区拖拽与红黄绿交通灯内边距对齐。
- **核心交互组件**：
  - `NovaRing`（`nova-ring.jsx`）：空对话时展示完整光学声波环，产生消息后自动折叠为 `36px` 顶部迷你状态药丸（悬停或语音激活时展开）。
  - `Projects mode="dock"`（`projects.jsx`）：顶部紧凑项目上下文胶囊，支持一键切换活跃项目、切回「仅日常交流」或调起工作台新建项目。
  - `VoiceDevices variant="popover"`（`voice-devices.jsx`）：底部弹出式麦克风/扬声器选择与音量监测面板（修复了外层嵌套 `<form>` 导致保存按钮失效的问题）。

### 3.5 项目对话流真 LLM 化与生成式卡片管线（本次最新落地）
- **项目素材安全落盘与预览（`services/bot/projects/assets.mjs`）**：
  - `POST /web/upload/project-asset`：突破 JSON API `100 KB` 限制，支持二进制流式写入 `<project.workspace>/inputs/`（`O_CREAT | O_EXCL | O_NOFOLLOW`），完成 PNG/JPEG/WebP/MP4/MOV/WebM 魔数校验、大小限制（图片 `30 MiB` / 视频 `200 MiB`）、`SHA-256` 摘要及 `projects.reference` 自动绑定。
  - `POST /web/api/project-media-preview`：校验 `realpath` 严格位于 `project.workspace` 内后流式返回媒体字节；前端通过 LRU Blob URL 缓存渲染，重启 App 后历史卡片图片/视频持久有效。
- **动态 `@json-render` 卡片目录升级（`workbench-conversation-spec.mjs` / `workbench-conversation.jsx`）**：
  - 流式输出未闭合 ```` ```json-render ```` 代码块时自动渲染脉冲骨架屏 `CardSkeleton`，闭合后平滑替换为真实交互卡片；伴随窗（`conversation-message.jsx`）自动剥离代码块并渲染「在工作台查看交互卡片」入口。
  - 医美项目前台读图、排分镜时，当前请求的工具调用、回执和新增回复文本会刷新 10 分钟的空闲计时，单轮最长 30 分钟。中断后两窗保留正文及先前完整的卡片，未写完的卡片显示「交互卡片未生成完整」。接续时先查项目中已有的分镜图和复核记录。
  - `MediaGallery`：支持 `collapsible` 折叠回看与 `pairPaths` 上下双图对照排版。
  - `InteractiveFormCard`：支持下拉框/文本框联动实时改变上方分镜预览（如片尾上下顺序 `order`、居中/半身取景 `framing`）；点击确认后组装结构化自然语言指令调用 `sendPrompt` 发送给 Agent，并在后续产生新消息后自动标记 `_settled` 锁定表单防重复提交。
  - `VideoReviewCard`：支持视频播放、分段秒数点击跳转（seek）、带当前时间戳的修改意见回传以及一键定稿确认。
- **两阶段防误计费 Agent 协议（`services/bot/ui-protocol.mjs` + `host.mjs`）**：
  - 当 `focus === 'work'` 时自动注入 `UI_CARD_INSTRUCTIONS`；当 `sceneId === 'film'` 时额外注入 `FILM_SCENE_INSTRUCTIONS`：
    - **阶段 1（素材探测与分镜复核）**。项目上传后，Agent 在本地探测参考片、排好各镜的静图，用前台 `document_read` 将完成图交给已授权的视觉模型逐镜复核。分镜卡 `InteractiveFormCard` 的 `composedPath` 展示本版完成图，随卡给出可见问题或未核实处。调整画面后复核新版，再交给用户确认。原素材仍可在折叠的 `MediaGallery` 查看。生成付费视频需另获本次授权。
    - **阶段 2（确认后异步生成与审片）**：收到用户提交的分镜确认消息后，调用 `project_record` 落盘决策，并通过 `background_agent_start` 委派动态小样/成片生成任务；产物就绪后输出 `VideoReviewCard` 供用户逐段审阅或定稿。

---

## 4. 修复前基线包含的改动（`f7b283e913..9024ec0e82`）

| 模块 | 涉及文件 | 说明 |
| --- | --- | --- |
| **素材上传与媒体预览后端** | `services/bot/projects/assets.mjs` *(新增)*<br>`services/bot/controls.mjs`<br>`services/bot/web-http.mjs`<br>`services/bot/web/api.mjs` | 流式安全上传 `POST /web/upload/project-asset`、`realpath` 受限媒体预览 `project-media-preview` 及前端上传封装 |
| **Agent 动态卡片协议与上下文** | `services/bot/ui-protocol.mjs` *(新增)*<br>`services/bot/host.mjs`<br>`services/bot/projects/store.mjs`<br>`services/bot/projects/scenes.mjs`<br>`services/bot/team/notifications.mjs` | `@json-render` 输出规范、医美两阶段执行约束、`context()` 透传 `sceneId`、任务汇报跨窗联动 |
| **工作台前端与动态卡片** | `services/bot/web/workbench.jsx`<br>`services/bot/web/workbench.css`<br>`services/bot/web/workbench-art.css` *(新增)*<br>`services/bot/web/workbench-navigation.mjs`<br>`services/bot/web/workbench-composer.jsx` *(新增)*<br>`services/bot/web/workbench-workflows.mjs` *(新增)*<br>`services/bot/web/workbench-projects.jsx`<br>`services/bot/web/workbench-data.mjs`<br>`services/bot/web/workbench-conversation-spec.mjs` *(新增)*<br>`services/bot/web/workbench-conversation.jsx` *(新增)* | Luminous Optical Studio 三栏工作台、真实素材上传 + 首轮 `ask` 启动（移除硬编码假卡片）、`MediaGallery` / `InteractiveFormCard` / `VideoReviewCard` / `CardSkeleton` |
| **伴随对话窗前端** | `services/bot/web/app.jsx`<br>`services/bot/web/app.css`<br>`services/bot/web/nova-ring.jsx`<br>`services/bot/web/projects.jsx`<br>`services/bot/web/voice-devices.jsx`<br>`services/bot/web/conversation-message.jsx`<br>`services/bot/web/icons.jsx` | 伴随窗双主题重构、可折叠声波环、顶部项目切换胶囊、弹窗音频设备面板、动态卡片跳转按钮 |
| **macOS 原生窗口壳层** | `packaging/macos/Launcher.swift`<br>`packaging/macos/ProductWindows.swift` | 无缝透明标题栏双窗口、伴随窗尺寸与拖拽区适配、`NSOpenPanel` 目录选择、外观同步 |
| **自动化测试** | `services/bot/tests/project-assets.test.mjs` *(新增)*<br>`services/bot/tests/workbench-generative-cards-view.test.mjs` *(新增)*<br>`services/bot/tests/workbench-conversation.test.mjs` *(新增)*<br>`services/bot/tests/workbench-navigation.test.mjs` *(新增)*<br>`services/bot/tests/chat-dock-view.test.mjs` *(新增)*<br>`services/bot/tests/projects-scopes.test.mjs`<br>`services/bot/tests/projects-store.test.mjs`<br>`services/bot/tests/web-controls.test.mjs`<br>`services/bot/tests/web.test.mjs` | 覆盖流式上传与路径穿越拦截、3 类动态生成卡片交互与回传、伴随窗视图渲染及路由状态 |
| **产品与交互原型文档** | `docs/product/README.md`<br>`docs/product/opennova-workbench-handoff.md`<br>`docs/product/opennova-workbench-navigation.html`<br>`docs/product/opennova-chat-companion-design.html` *(新增)*<br>`docs/product/opennova-codex-handoff.md` *(本文档)* | 工作台与伴随窗高保真交互 HTML 原型及工程交接说明 |

---

## 5. 推荐 Codex 接手后的开发优先级（Backlog）

### P0：整理提交当前基线 & 真机全链路实测调优
本轮从已安装候选版的工作台提交三份本地合成素材，实测订阅模型 `gpt-6.1-sol`。分镜确认和后台派工使用项目「P0 验收 · 合成参考片」。随后在独立的新项目中复测首轮。

| 验收项 | 2026-12-01 结果 |
| --- | --- |
| 保存基线、首问错误处理 | 修复前基线为 `9024ec0e82`。修复 `8d6c59d497` 将首问送达状态保存在原项目中，刷新后重试复用原请求 ID 和已上传素材。 |
| 上传与本地实读 | 模板和两张 PNG 上传后逐字节比对一致。工具实际读了前后图并探测模板，得到 360×640、24 fps、4 秒、无音轨。 |
| 素材卡与分镜卡 | 前两次会话在工具阶段报 `network_error`。第三次在原项目沿用已有探测结果后，模型输出 `MediaGallery` 和 `InteractiveFormCard`，模板与三格预览在浏览器中成功加载。新项目的独立首问用时 166 秒，直接生成两张卡；三份素材、三格预览、六个确认字段均已核对。 |
| 真实卡片选项 | 修复 `748bb97e6c` 使「上后下前」实际交换对照图，「保留原图完整构图 / 头肩近景」改变预览取景，确认消息保留原选项并避免重复冒号。使用最终候选包的 Web 产物在 Chrome 回放真实卡片，核对了换位、取景和提交正文。 |
| 确认与派工 | 点击确认后，`project_record` 保存了一个 4 秒 Seedance 2.0 Fast 小样的决定。后台任务绑定了 `aesthetic-video-workflow` 和 `video-production`。 |
| 云端生成与审片 | 候选版缺少方舟凭据。员工完成本地预检，将缺项写入项目的 `analysis/round-01-blockers.md`。云端提交次数为零，尚待生成样片及验收 `VideoReviewCard`。 |

当时使用旧 `stage` 目录中的候选包验收。修复版通过严格签名校验和 7 项 macOS 冒烟。Node 24 下全量离线产品测试通过 1,402 项 Node 和 518 项 Python 用例，含图片 SDK 契约，零跳过。上游 Bot 回归通过 521 项。

#### 后续 P0 验收

1. 在候选版配置目录 `~/Library/Application Support/OpenNova Workbench Candidate/config/` 准备该环境的 `ark.key`，核对账号的模型与首帧准入，再在原项目生成已确认的单个 4 秒小样，验证实际文件、播放和逐段跳转。
2. 首轮已经独立成功一次。后续复现 `network_error` 时保留请求 ID、工具完成阶段及诊断码，继续定位间歇性连接失败。对于影响显示的模型字段变体，将真实样例加入卡片回归。卡片解析入口为 `services/bot/web/workbench-conversation-spec.mjs` 中的 `validateEmbeddedSpec`。

### P1：扩展其余专业场景指令与后台进度闭环
1. **细化其余 7 个场景快捷工作流的阶段提示词**：
   - 当前 `RecastStudioForm` 与 7 类 `WorkflowBriefForm` 均已打通真实首轮 `ask`，通用卡片协议 `UI_CARD_INSTRUCTIONS` 对所有项目生效，但场景细则目前重点定制了 `FILM_SCENE_INSTRUCTIONS`（参考片换角色）。
   - 后续可在 `services/bot/ui-protocol.mjs` 中按场景/模式补充：
     - 医美其余入口（「关键帧出图」「镜头生成」「剪辑成片」）与 `image_generate` / `video_edit` 的分阶段卡片配合；
     - `social` 自媒体四入口（「选题策划」「图文创作」「封面设计」「发布排期」）与 `StructuredCard`、`MediaGallery`、`ApprovalCard`（Word/PDF 稿件预览）的标准化产出约定。
2. **后台视频渲染期间的实时进度与主动回卡体验**：
   - 视频小样/成片后台生成通常耗时数分钟。优化对话流内 `TaskResultCard` 的实时阶段状态刷新，并在后台任务完成触发 `services/bot/team/notifications.mjs` 主动汇报时，让主会话更顺滑地直接呈现成品 `VideoReviewCard`（无需用户额外追问“做好了吗”）。

### P2：长会话体验、多屏适配与正式版打包合入
1. **长对话与富媒体性能**：验证包含数十张高分图与多段视频预览卡片的长项目对话滚动流畅度及 `useWorkspaceMediaUrl` Blob URL 释放策略。
2. **多屏与重连恢复**：验证外接显示器插拔、休眠唤醒及 Bot 重启后双窗口位置记忆与 SSE 自动重连。
3. **原 DMG 交付计划已停用**　无通道参数的构建仅供归档旧内部版。本机正式版沿用 `--candidate`，对外分发须另做签名和公证验收。

---

## 6. 开发、测试与打包速查命令

### 6.1 环境要求
- **macOS 15+（Apple Silicon）**、**Node 24**（`>=24 <25`）、**pnpm `11.28.5`**
- **Python 3.11.15**（打包脚本要求使用 `uv` 管理的 standalone Python，本机路径为 `~/.local/bin/python3.11`，不要用 Homebrew framework Python 跑 `scripts/macos/build.py`）、`uv`、`FFmpeg/ffprobe`、Xcode Command Line Tools。

### 6.2 日常构建与本地联调
```sh
# 1. 仅修改了 services/bot/web/ 下的 React/CSS 时，秒级重建前端产物：
node services/bot/web/build.mjs

# 2. 修改了后端/引擎适配或准备运行 pnpm start 前，执行完整构建（更新 output/build/manifest.json）：
pnpm run build

# 3. 使用独立开发端口与隔离数据目录启动服务（不污染日用数据）：
export OPENNOVA_BOT_HOME="$HOME/.local/share/opennova/workbench-dev/bot"
export OPENNOVA_BOT_PORT=18760
export OPENNOVA_BOT_WEB_PORT=18761
export OPENNOVA_SIWC_STORAGE="$HOME/.local/share/opennova/workbench-dev/auth"
./start.command --no-voice --no-ui
# 浏览器访问工作台：http://127.0.0.1:18760/workbench
# 浏览器访问伴随窗：http://127.0.0.1:18760/
```

### 6.3 自动化测试
```sh
# 快速运行工作台、伴随窗、素材上传、项目路由与 macOS 打包核心测试套件：
node --test \
  services/bot/tests/project-assets.test.mjs \
  services/bot/tests/projects-store.test.mjs \
  services/bot/tests/projects-service.test.mjs \
  services/bot/tests/projects-scopes.test.mjs \
  services/bot/tests/projects-view.test.mjs \
  services/bot/tests/chat-dock-view.test.mjs \
  services/bot/tests/voice-devices-view.test.mjs \
  services/bot/tests/web-controls.test.mjs \
  services/bot/tests/workbench-navigation.test.mjs \
  services/bot/tests/workbench-conversation.test.mjs \
  services/bot/tests/workbench-generative-cards-view.test.mjs \
  packaging/macos/tests/runner.test.mjs \
  packaging/macos/tests/controller.test.mjs

# 全量离线回归（包含 Node 产品测试、SIWC 协议测试、ASR/TTS/视频 Python 测试与模拟模型冒烟）：
pnpm test
pnpm run test:bot
```

### 6.4 macOS 本机打包与安装

本机正式版使用 `local.opennova.workbench-candidate`、端口 `19760 / 19761` 和原数据目录 `~/Library/Application Support/OpenNova Workbench Candidate/`。试用版使用 `local.opennova.workbench-trial`、端口 `19860 / 19861` 和 `~/Library/Application Support/OpenNova Workbench Trial/`。旧内部版的 `19560 / 19561` 已不用于这两个入口。

先按[打包说明](../../packaging/macos/README.md#native-workbench-candidate)准备依赖。`--audit` 只读核对已安装的正式版，不要求试用版存在。首次安装可跳过此步。以下命令不替换已安装的应用。

```sh
python3.11 -I -B scripts/macos/install.py --audit
python3.11 -I -B scripts/macos/build.py --candidate
payload="output/macos/workbench-candidate/stage.noindex/OpenNova.payload"
python3.11 -I -B scripts/macos/check_release.py "$payload"
python3.11 -I -B scripts/macos/smoke.py "$payload"
```

只对要升级的应用按 ⌘Q 完全退出。涉及数据迁移时先另做数据备份。预演用 `python3.11 -I -B scripts/macos/install.py --candidate --dry-run`。确认后运行 `python3.11 -I -B scripts/macos/install.py --candidate` 原位升级，复查 `--audit`，从 `/Applications/OpenNova.app` 打开。更新试用版时改用 `--trial` 和 `workbench-trial` 产物，只从 `~/Applications/OpenNova 试用版.app` 打开。不要按进程名终止应用或把构建产物改名为 `.app`。

---

## 7. 关键工程守则（Guardrails）

1. **模型门禁不可绕过**：不要私自修改 `services/bot/model-gate.mjs` 或 `configuration.mjs` 中的 `opennova-chatgpt / gpt-6.2-sol`，所有前台与后台 Agent 均绑定该订阅适配器。
2. **本地 Web 安全边界**：`services/bot/web-http.mjs` 暴露在本地回环端口，任何新增 HTTP/上传/预览端点必须保留 Loopback `Host` 校验、Same-Origin 校验、Session Cookie 校验与 `X-OpenNova-CSRF` / `X-OpenNova-Web: 1` 头部校验；所有项目内文件读写必须通过 `realpathSync` 校验位于 `project.workspace` 目录树内并配合 `O_NOFOLLOW` 防止软链逃逸。
3. **语音播报与动态卡片隔离**：`services/agent/speech-text.mjs` 会自动跳过三反引号代码块（```` ```...``` ````），因此动态界面协议必须保持在 ```` ```json-render ```` 代码块中输出，切勿改为裸 JSON 混入正文，否则会导致 TTS 朗读原始 JSON。
4. **意图路由措辞**：`services/bot/projects/routing.mjs` 会根据消息语义判断路由，前端自动组装的项目内交互回传消息（如卡片提交 Prompt）应使用「围绕当前项目『…』…」等承接措辞，避免出现「我新建了一个项目…」触发重复建项分支。
5. **许可证边界**：`engine/siwc/` 及其补丁遵循 **OpenAI Noncommercial License v1.0**（见 `engine/siwc/LICENSE`），不要将仓库整体声明为纯 Apache-2.0。
