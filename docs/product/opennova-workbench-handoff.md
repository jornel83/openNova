# OpenNova 工作台原型与前端开发交接

更新于 2026 年 11 月 29 日。本文用于在另一台设备继续工作台原型设计和前端开发。接手时先打开完整交互原型，再启动 React 前端对照实现进度。

## 接手入口

| 资料 | 用途 |
| --- | --- |
| [工作台完整交互原型](opennova-workbench-navigation.html) | 在 Chrome 打开。包含三个一级入口、三个项目场景、项目对话、医美影像和自媒体创建流程、员工和任务详情示例。原型中的样片内嵌在页面里，状态和交付使用演示数据。 |
| [MVP 产品需求文档](opennova-mvp-prd.md#665-多场景工作台与动态界面) | 查看功能范围、动态界面与项目制作流程。涉及新建入口和三类场景时，以本文记录的最新交互为准。 |
| [macOS 双窗口方案与实测记录](../superpowers/specs/2026-11-29-macos-dual-window-app.md) | 查看双窗口、服务隔离、打包和候选版第一批验收。 |
| [旧版深空工作台](archive/workbench/opennova-deep-space-ring.html) | 查阅早期工作窗口和环形 Nova 的设计背景。 |
| [前端说明](../../services/bot/web/README.md) · [开发环境说明](../development.md) | 查阅 Web 构建、Bot 会话和授权流程。 |

## 已定的交互和视觉方向

**两个窗口。** macOS 工作台在左，专用 Nova 对话窗在右。右窗直接显示聊天、输入、语音控制和必要的任务汇报。点击汇报中的「查看任务」，在工作台定位到对应的任务详情。工作台项目内的对话显示在左窗主区，围绕该项目呈现消息、成果和操作。

**工作台布局。** 保留原型的三栏结构。最左是「工作台」「员工」「任务」竖向主导航。中间侧栏随入口切换。右侧主区放项目、员工或任务内容。只有「工作台」入口显示「新项目」。项目按场景直接排列，每个项目行用文件夹样式，点击后接续该项目。搜索、置顶和返回位置按原型交互处理。

**新建项目。** 点侧栏顶部「新项目」，右边进入空白对话，显示「你想和 Nova 一起做什么项目？」，光标落在底部输入框。底部可选「医美影像」「自媒体」「通用」。切换场景时保留草稿，发送第一条非空消息后，项目出现在所选场景下。点场景右边的「＋」走对应的快捷入口。

| 场景 | 点「＋」之后 |
| --- | --- |
| 医美影像 `film` | 显示「参考片换角色」「关键帧出图」「镜头生成」「剪辑成片」卡片。用「眼周恢复过程演示片」检查素材 → 分镜 → 4 秒小样 → 成片审阅 → 交付。 |
| 自媒体 `social` | 显示「选题策划」「图文创作」「封面设计」「发布排期」卡片。 |
| 通用 `general` | 直接打开空白项目对话，发送需求后归入「通用」。 |

**首页视觉。** 已有一版浅蓝灰探索稿，方向是清晰的导航层级、淡蓝选中态、蓝色 Nova 光环和底部输入框。后续试色、调整字重和表面细节时，沿用原型的竖向导航、项目侧栏、右侧欢迎区和底部输入框位置。专用场景卡片的首屏沿用现有原型。

## 实现进度

| 部分 | 候选版已有 | 后续工作 |
| --- | --- | --- |
| 窗口与导航 | AppKit 管理两个独立窗口，分别在 WebKit 载入 `/workbench` 和 `/`。工作台三个一级菜单可切换，右窗已去掉任务标签栏。 | 继续验证窄窗口、恢复上次路由、重连和前后台切换。 |
| 项目 | React 工作台能创建和浏览 `film`、`social` 项目，列表和详情来自 Bot。项目详情显示目标、目录和任务，现有项目可归入场景。 | 增加 `general` 的前后端支持。现有 `#/work/new` 显示场景选择，场景内显示名称和目标表单。接入原型的空白对话、场景卡片、项目消息历史和可恢复的草稿。 |
| Nova 与任务 | 右窗已用真实模型收发文字。左窗员工与任务菜单使用真实 Bot 数据。右窗按任务 ID 跳转到已有工作台窗口。 | 工作台项目内发送消息、保存真实回复、生成分镜和发布清单等卡片仍待接入。用真实任务完成一轮交付或返工验收。 |

第一批 macOS 候选版已在 Apple Silicon Mac 上验收。Finder 冷启动打开两窗，左窗实测三个一级菜单，右窗发送 `732 + 279` 得到真实回复 `1011`，Bot 与 Agent 会话记录一致。移除右窗任务页后，另测了工作台任务列表和任务汇报的跨窗口跳转。

## 代码地图

| 文件 | 从哪里改 |
| --- | --- |
| [workbench.jsx](../../services/bot/web/workbench.jsx) · [workbench.css](../../services/bot/web/workbench.css) | 三栏壳层、一级菜单、二级菜单、窄窗导航和工作台样式。浏览项目时打开概览。明确选择「当前项目」才更新 Bot 的选中项目。 |
| [workbench-navigation.mjs](../../services/bot/web/workbench-navigation.mjs) · [workbench-projects.jsx](../../services/bot/web/workbench-projects.jsx) | Hash 路由、场景入口、项目列表和创建/详情组件。工作台常用路由有 `#/work/new`、`#/work/new/film`、`#/work/project/<id>`、`#/staff/roster`、`#/tasks/all/<id>`。 |
| [scenes.mjs](../../services/bot/projects/scenes.mjs) · [项目存储](../../services/bot/projects/store.mjs) | 共享场景枚举、创建与更新校验。新增 `general` 时保留旧项目的未分类状态。 |
| [workbench-data.mjs](../../services/bot/web/workbench-data.mjs) · [api.mjs](../../services/bot/web/api.mjs) · [web-http.mjs](../../services/bot/web-http.mjs) | 工作台读请求和同源 Web 会话。项目使用 `projects`、`project-detail`、`project-action`。右窗使用 `ask`、`result` 和 `snapshot`，`ask` 带选中项目 ID 和会话选中状态的修订号。工作台接入时需要验证消息写入其所属项目。 |
| [app.jsx](../../services/bot/web/app.jsx) · [ProductWindows.swift](../../packaging/macos/ProductWindows.swift) | 专用 Nova 对话窗以及「打开工作窗口」和「查看任务」的原生跳转。 |
| [build.mjs](../../services/bot/web/build.mjs) · [build.py](../../scripts/macos/build.py) | Web 共用 React 与 esbuild，产物在 `output/bot/web/`。macOS 打包把这两页带进候选 App。 |

## 换机、运行与验证

当前开发工作树从 `d7490872b9` 开出，记录交接时处于 detached HEAD，原型、工作台 Web 和 macOS 候选版改动在本地工作区。换机前把这批改动提交到命名分支，再推到另一台设备可访问的远端。换机后的第一项核对是交接文档、原型 HTML、`workbench.jsx` 与 `ProductWindows.swift` 都在拉取的同一版本。提交范围只需要跟踪源码、原型与文档。授权、项目数据、机器配置与 `output/` 下的构建产物各自留在原设备或按既有流程重新配置。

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

### 在 macOS 候选版核对

安装包候选验证用 Apple Silicon、macOS 15 或以上。依赖和打包步骤见[macOS 打包说明](../../packaging/macos/README.md#native-workbench-candidate)。完成常规构建后，用打包要求的 standalone Python 3.11.15 运行 `python3.11 scripts/macos/build.py --candidate`，然后双击 `output/macos/workbench-candidate/stage/OpenNova.app`。候选版独立数据位于 `~/Library/Application Support/OpenNova Workbench Candidate/`，使用端口 19760 与 19761。首次测试真实回复从菜单「OpenNova → 设置与诊断… → 登录 ChatGPT」完成授权。

### 回归清单

- 原型和前端都在宽窗与窄窗打开。检查三栏位置、菜单高亮、场景展开、长项目名、输入框、键盘焦点和中文输入法组词。
- 点击顶部「新项目」和每个场景的「＋」。核对通用入口为空白对话，两个专业场景的快捷入口为卡片页。功能接通后，验收换场景保留草稿、首条消息进入正确项目、刷新可接着聊。
- 打开一个项目概览后返回，核对全局选中项目。切换项目期间，已有任务和交付继续归入任务启动时的项目。
- 从右窗发一条真实文字消息，再点击任务汇报「查看任务」。核对右窗停在对话，左窗打开正确任务，重复操作复用同一个工作台窗口。
- 改动对应模块后运行项目、网页、任务通知和窗口的回归用例，再用真实候选版做上述手测。

本次交接在 Node 24 实跑以下两组用例，分别通过 40 项和 72 项。

```sh
node --test services/bot/tests/projects-store.test.mjs services/bot/tests/web.test.mjs services/bot/tests/web-controls.test.mjs services/bot/tests/task-notification-view.test.mjs
node --test packaging/macos/tests/*.test.mjs extensions/browser/tests/*.test.mjs
```

## 建议接手顺序

1. **先做新项目首屏。** 用当前三栏壳实现空白对话，补齐 `general` 枚举和默认归类规则。先确认蓝灰配色下的原布局、三项场景选择和输入体验。
2. **打通一个通用项目的完整路径。** 支持创建、发送首条真实消息、收到回复、刷新重开和侧栏接续。用稳定的操作 ID、项目绑定和已有会话接口处理失败重试，验收重复提交只创建一个项目。
3. **接专业场景。** 先以「参考片换角色」接素材确认、分镜、小样和成片审阅，再复用项目对话和卡片框架接自媒体。卡片动作落到既有任务、结果和验收接口。工作台显示实际任务阶段与交付版本。
4. **用真数据收尾视觉。** 取真实长对话、长文件名、多轮交付和图像/视频预览核对大小窗口。继续使用候选版做验证，合入日用版单独验收。
