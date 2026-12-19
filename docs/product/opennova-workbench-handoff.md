# OpenNova 工作台原型与前端开发交接

更新于 2026 年 12 月 1 日。本文用于在另一台设备或由其他工程师继续工作台原型设计和前端开发；**完整的全栈工程进展、模型门禁、工作区改动清单与后续优先级请一并参阅 [Codex 工程交接文档](opennova-codex-handoff.md)**。交互原型已与当前 OpenNova App 工作台及伴随对话窗界面保持同步。

## 接手入口

| 资料 | 用途 |
| --- | --- |
| [工作台完整交互原型](opennova-workbench-navigation.html) | 在 Chrome 直接打开（单文件自包含）。与当前 App 同步的 Luminous Optical Studio 视觉与交互，包含浅色/深空模式、三栏内嵌画布、可扩展场景选择器、实景场景卡片、参考片换角色素材台与本地目录选择、项目资料与摘要抽屉、`@json-render` 对话流（含流式停止生成、结构化卡片、改动审批与来源）、员工名册、任务详情及伴随窗预览。 |
| [MVP 产品需求文档](opennova-mvp-prd.md#665-多场景工作台与动态界面) | 查看功能范围、动态界面与项目制作流程。涉及新建入口、三类场景与最新界面细节时，以本文和已同步原型为准。 |
| [macOS 双窗口方案与实测记录](../superpowers/specs/2026-11-29-macos-dual-window-app.md) | 查看双窗口、服务隔离、打包和候选版验收。 |
| [旧版深空工作台](archive/workbench/opennova-deep-space-ring.html) | 查阅早期工作窗口和环形 Nova 的设计背景。 |
| [前端说明](../../services/bot/web/README.md) · [开发环境说明](../development.md) | 查阅 Web 构建、Bot 会话和授权流程。 |

## 已定的交互和视觉方向

**双窗口与启动体验。** macOS 应用采用无缝透明标题栏工作台主窗，启动默认打开工作台（`showWorkbench()`）；点击顶栏右侧「Nova 伴随窗已连接」胶囊（或按 `⌘2`）唤出或聚焦右侧专用 Nova 对话窗。伴随窗承载语音控制、实时转写、快捷文字交流与任务汇报；点击汇报中的「查看任务」在工作台定位到对应任务详情。工作台项目内的对话显示在主画布，围绕该项目呈现消息、成果、工作流卡片与操作确认。

**三栏内嵌画布与外观（Luminous Optical Studio）。** 保留三栏结构并采用浅色（默认浅蓝灰底 + 白色内嵌圆角画布）与「深空」双主题切换，通过顶栏右侧 `浅色 / 深空` 胶囊即时切换：
- 最左 `66px` 主导航栏：展示「工作台」「员工」「任务」三个一级入口；侧栏收起时顶部显示蓝色水滴品牌点，底部放工作室标识。
- 中间 `244px` 动态侧栏：顶部放水滴品牌与收起按钮。在「工作台」下显示无边框「＋ 新项目」行、`⌘K` 全局搜索触发条、「置顶」区以及「医美影像」「自媒体」「通用」三场景折叠树；项目行用文件夹样式，悬停或聚焦显示行内「归档」「置顶」「⋮ 更多操作（项目资料与摘要 / 查看关联任务）」。「员工」侧栏精简为「搜索员工… ⌘K」与「员工名册」，「任务」侧栏展示四个任务视图；两者底部均带「项目范围筛选」。
- 右侧内嵌浮起圆角画布：顶栏左侧放展开侧栏按钮与面包屑，右侧放「Nova 伴随窗已连接」与「浅色 / 深空」切换。窄窗（`≤ 780px`）自动切为 `54px` 导航栏 + 抽屉式侧栏。

**新建项目与场景入口。** 点击「新项目」进入干净的居中欢迎页：顶部展示呼吸旋转的蓝色光学 Nova 光环，标题为「你想和 Nova 一起做什么项目？」（不加多余副标题），下方直接承接圆角输入框与 3 条场景快捷示例。输入框左下角使用向上弹出的**可搜索场景选择器**（「场景 · 通用 / 医美影像 / 自媒体」），切换场景保留各自草稿；右下角在待机时为蓝色渐变发送钮，生成回复期间切换为圆形红方「停止生成」钮（输入框内不放「关联资料」按钮）。点场景右侧「＋」进入对应快捷入口：

| 场景 | 点「＋」之后 |
| --- | --- |
| 医美影像 `film` | 进入 2×2 实景摄影卡片页（「参考片换角色」「关键帧出图」「镜头生成」「剪辑成片」）并附带场景输入框。点「参考片换角色」进入三格光学取景器素材台（模板视频 / 前状态图 / 后状态图）、项目名称与素材来源、可选「项目地址」本地目录选择器（原生 `NSOpenPanel` / 路径输入）及授权确认条；创建后按模板实际镜头和版式核对分镜，再进入动态小样 → 成片审阅 → 交付工作流卡。 |
| 自媒体 `social` | 进入 2×2 实景摄影卡片页（「选题策划」「图文创作」「封面设计」「发布排期」）并附带场景输入框；点任一卡片填写简报后生成可勾选制作步骤清单卡。 |
| 通用 `general` | 直接进入空白项目对话，发送需求后归入「通用」。 |

**项目对话与 `@json-render` 动态界面。** 打开项目默认直接进入沉浸式项目对话与工作流卡片流；从侧栏项目行「⋮ → 项目资料与摘要」可展开顶部抽屉，集中查看场景归类、工作目录、关联资料、项目目标、由 `json-render` 渲染的接续摘要及关联任务。项目消息流统一由 `@json-render` 渲染：用户气泡带来源/时间与悬停「复用」回填，Nova 回合支持流式打字光标、Markdown 与代码块、状态条（思考中 / 已取消 / 报错详情）、`StructuredCard` 结构化对比卡、`ApprovalCard` 改动预览与确认/拒绝、`TaskResultCard` 关联任务卡、`SourceList` 参考来源胶囊以及 `QuickActions` 快捷操作按钮。

## 实现进度

| 部分 | 当前已有 | 后续工作 |
| --- | --- | --- |
| 窗口、壳层与外观 | AppKit 无缝透明标题栏双窗（默认打开工作台，顶栏胶囊 / `⌘2` 呼出伴随窗），工作台与伴随对话窗均已统一升级为 Luminous Optical Studio 浅色/深空双主题并实时跨窗同步，支持原生目录选择、窄窗抽屉和 `⌘K` 全局搜索。 | 继续补充外接屏、重连恢复与长会话滚动性能验收。 |
| 场景、项目与工作流 | 已支持 `film`、`social`、`general` 三场景、可搜索场景选择器、2×2 实景卡片、参考片换角色光学初始素材台与 7 类简报初始表单；已移除前端 `localStorage` 硬编码假卡片，接通素材流式安全落盘（`<workspace>/inputs/`）与首轮真实 `gpt-6.1-sol` 推理及两阶段协议。 | 在真实云端凭证下做医美全链路实测调优，并为其余 7 类专业入口补充更细化的分阶段卡片 Prompt 约定。 |
| 项目对话、员工与任务 | 项目页已接入实时 SSE + `@json-render` 动态对话流（支持流式骨架屏、`MediaGallery`、`InteractiveFormCard`、`VideoReviewCard`、`StructuredCard`、`ApprovalCard`、`TaskResultCard`、`SourceList`），伴随窗自动将动态卡片折叠为工作台跳转入口。 | 优化耗时后台任务进行中的实时进度刷新与完成自动回卡体验，完成多轮交付端到端验收。 |

第一批 macOS 候选版已在 Apple Silicon Mac 上验收。Finder 冷启动打开两窗，左窗实测三个一级菜单，右窗发送 `732 + 279` 得到真实回复 `1011`，Bot 与 Agent 会话记录一致。移除右窗任务页后，另测了工作台任务列表和任务汇报的跨窗口跳转。

## 代码地图

| 文件 | 从哪里改 |
| --- | --- |
| [workbench.jsx](../../services/bot/web/workbench.jsx) · [workbench.css](../../services/bot/web/workbench.css) · [workbench-art.css](../../services/bot/web/workbench-art.css) | Luminous Optical Studio 三栏壳层、浅色/深空变量、顶栏伴随窗胶囊、窄窗抽屉、`⌘K` 搜索弹窗和实景卡片底图。 |
| [workbench-navigation.mjs](../../services/bot/web/workbench-navigation.mjs) · [workbench-workflows.mjs](../../services/bot/web/workbench-workflows.mjs) · [workbench-composer.jsx](../../services/bot/web/workbench-composer.jsx) | Hash 路由（`#/work`、`#/work/new/<scene>[/<mode>]`、`#/work/project/<id>`、`#/staff/roster`、`#/tasks/<view>[/<id>]`）、8 种工作流卡片定义、可扩展搜索式场景选择器与停止生成输入框。 |
| [workbench-projects.jsx](../../services/bot/web/workbench-projects.jsx) · [project-summary.jsx](../../services/bot/web/project-summary.jsx) | 侧栏项目树与行内归档/置顶/更多操作、光学光环欢迎页、2×2 实景卡片、参考片换角色素材台、项目资料与 `json-render` 接续摘要抽屉、项目内工作流卡。 |
| [workbench-conversation.jsx](../../services/bot/web/workbench-conversation.jsx) · [workbench-conversation-spec.mjs](../../services/bot/web/workbench-conversation-spec.mjs) | `@json-render` 项目对话流组件目录与规格生成器（Markdown、流式草稿、状态提示、`StructuredCard`、`ApprovalCard`、`TaskResultCard`、`SourceList`）。 |
| [scenes.mjs](../../services/bot/projects/scenes.mjs) · [项目存储](../../services/bot/projects/store.mjs) · [workbench-data.mjs](../../services/bot/web/workbench-data.mjs) · [web-http.mjs](../../services/bot/web-http.mjs) | `film` / `social` / `general` 场景枚举、项目级实时对话 SSE 流与目录选择接口（`project-directory-pick`）。 |
| [app.jsx](../../services/bot/web/app.jsx) · [ProductWindows.swift](../../packaging/macos/ProductWindows.swift) · [Launcher.swift](../../packaging/macos/Launcher.swift) | 专用 Nova 伴随对话窗、无缝工作台窗口拖拽/缩放/主题同步、原生 `NSOpenPanel` 目录选择器与跨窗口跳转。 |
| [build.mjs](../../services/bot/web/build.mjs) · [build.py](../../scripts/macos/build.py) | Web 共用 React、esbuild 与 `@json-render`，产物在 `output/bot/web/`；macOS 打包将两页带进候选 App。 |

## 换机、运行与验证

当前开发分支为 `codex/workbench`，工作台和伴随窗的修复前基线已保存至 `9024ec0e82`。换机时使用包含后续修复的分支版本。换机后的第一项核对是交接文档、原型 HTML、`workbench.jsx` 与 `ProductWindows.swift` 都在拉取的同一版本。提交范围只需要跟踪源码、原型与文档。授权、项目数据、机器配置与 `output/` 下的构建产物各自留在原设备或按既有流程重新配置。

### 用 Chrome 看原型和 Web 前端

单看交互原型时，从仓库根目录执行 `open -a 'Google Chrome' docs/product/opennova-workbench-navigation.html`，也可在 Chrome 中选择该文件。

从源码开发使用 Node 24、pnpm 11.28.5。按[开发环境说明](../development.md)准备构建工具，首次在仓库根目录执行以下命令。示例给前端开发分配单独的数据和端口。

```sh
pnpm run setup
pnpm run build

export OPENNOVA_BOT_HOME="$HOME/.local/share/opennova/workbench-dev/bot"
export OPENNOVA_BOT_PORT=18760
export OPENNOVA_BOT_WEB_PORT=18761
export OPENNOVA_SIWC_STORAGE="$HOME/.local/share/opennova/workbench-dev/auth"
./start.command --no-voice --no-ui
```

服务就绪后在 Chrome 打开 `http://127.0.0.1:18760/workbench` 和 `http://127.0.0.1:18760/`。只改 React/CSS 时，可用 `node services/bot/web/build.mjs` 重建网页并刷新。改动 Bot/API 后重新构建并重启服务。需要真实模型回复时，在同一环境按[项目授权说明](../development.md#chatgpt-授权与语音依赖)登录。

### 在 macOS 工作台核对

安装验证使用 Apple Silicon、macOS 15 或以上。依赖和打包步骤见[macOS 打包说明](../../packaging/macos/README.md#native-workbench-candidate)。本机开发、测试和升级只用正式版 `--candidate`。试用版保留作历史存档。

1. 在源码工作区完成回归测试，再用临时数据和模拟服务离线验证正式版签名产物。自动测试不提交真实 Spark 任务。
2. 升级前检查正式版任务，等待制作完成或按用户要求暂停，再完全退出应用。单独备份数据和外部项目，保留原程序及对应数据以便回退。
3. 按[工作台升级流程](macos-workbench-trial.md#本机安装与升级)预演并安装正式版，核对目标为 `/Applications/OpenNova.app`。仅从这个位置启动应用。
4. 手动验收使用正式版的独立测试项目和素材副本。处理真实项目时先核对现有任务和回执，避免重复提交 Spark。

打包和安装验证无需登录模型。以下涉及真实对话的功能手测另行进行，使用账号前先确认额度和授权。

### 回归清单

- 原型和前端都在宽窗与窄窗打开。检查三栏位置、菜单高亮、场景展开、长项目名、输入框、键盘焦点和中文输入法组词。
- 点击顶部「新项目」和每个场景的「＋」。核对通用入口为空白对话，两个专业场景的快捷入口为卡片页。功能接通后，验收换场景保留草稿、首条消息进入正确项目、刷新可接着聊。
- 打开一个项目概览后返回，核对全局选中项目。切换项目期间，已有任务和交付继续归入任务启动时的项目。
- 从右窗发一条真实文字消息，再点击任务汇报「查看任务」。核对右窗停在对话，左窗打开正确任务，重复操作复用同一个工作台窗口。
- 改动对应模块后运行项目、网页、任务通知和窗口的回归用例，再在正式版测试项目中做上述手测。

本次交接在 Node 24 实跑以下两组用例，分别通过 40 项和 72 项。

```sh
node --test services/bot/tests/projects-store.test.mjs services/bot/tests/web.test.mjs services/bot/tests/web-controls.test.mjs services/bot/tests/task-notification-view.test.mjs
node --test packaging/macos/tests/*.test.mjs extensions/browser/tests/*.test.mjs
```

## 建议接手顺序

1. **先做新项目首屏。** 用当前三栏壳实现空白对话，补齐 `general` 枚举和默认归类规则。先确认蓝灰配色下的原布局、三项场景选择和输入体验。
2. **打通一个通用项目的完整路径。** 支持创建、发送首条真实消息、收到回复、刷新重开和侧栏接续。用稳定的操作 ID、项目绑定和已有会话接口处理失败重试，验收重复提交只创建一个项目。
3. **接专业场景。** 先以「参考片换角色」接素材确认、分镜、小样和成片审阅，再复用项目对话和卡片框架接自媒体。卡片动作落到既有任务、结果和验收接口。工作台显示实际任务阶段与交付版本。
4. **核对大小窗口的显示效果。** 在正式版测试项目中用长对话、长文件名、多轮交付和图像或视频预览验收。
