# H2.6 自媒体短视频创作开发与验证记录

2026-12-26 · 多媒体工程师 · 正式版 `--candidate` 源码

## 交付状态

入口为「工作台 → 自媒体 → 短视频创作」。工作台路由为 `#/work/new/social/short-video`。本轮已将实现和测试应用到共享工程，未改 PRD、版本号或安装包，未重启或替换用户的 OpenNova。安装和集成验收由研发总管协调。

## 12 月 26 日晚 · 联网调研修正

正式版的全局联网开关在工作台启动时读取。已在本机按用户授权同步同一工程的搜索专用密钥并开启联网。已用安装包内的配置读取器核对下次启动时的读取和搜索标志，未重启服务、调用真实搜索或重试用户任务。仅改配置不会把下列源码修正带入已安装程序。

- 项目创建前通过已鉴权的 `short-video-state` 查询 `researchOnly`，只返回网页读取、主题搜索两个布尔值。不带密钥和运行时配置。关闭联网时带链接的请求在上传前提示移除链接，服务端重试也先检查联网能力，再调用图片分析。
- 继续使用工作台搜索服务和受限公开网页读取器。带选题文字的合法链接即使要求登录也能独立搜索，搜索失败时保留已读网页正文。仅有不可读链接时不从私有素材拼搜索词。调研卡片和策划输入都标记已取得的证据与缺口，搜索服务异常、零结果和联网关闭分别提示。
- 本次扩展回归在正式版内置 Node 下通过 185 项，临时 SQLite 项目模拟两个角色、受限视频页、工作台重新加载配置和原项目重试。用真实正文提取器处理模拟 HTML，未访问真实平台。生产前端构建通过。模拟页面已核对浅色 1150 × 738、深色 386 × 875 和移除链接后保留选题。未验证真实账号可用额度、搜索结果质量、站点可访问性或正式版集成后的 UI。
- 复跑时沿用下方的环境变量，在 `services/bot` 执行 `node --test --test-concurrency=4 tests/short-video-*.test.mjs tests/research-*.test.mjs`。
- [网络参考视频理解方案](opennova-short-video-web-understanding.md) 为下一阶段设计。当前版本只处理网页文字与搜索摘要，网络浏览器视频观察和 ASR 未开发。

## 操作流程

1. 输入想法、公开文章链接或本地素材。主素材支持图片、视频、Word、PDF、UTF-8 纯文本及 Markdown。另可添加 12 张编号参考图。编号的用途由用户在想法中描述，删除后不重排已有编号。默认竖屏 9:16、720p、自动时长，可改横屏 16:9、1080p 或自定义 1 至 300 秒。没有发布平台、角色类型、授权复选框或独立角色库。
2. 调研页可以改摘要、选来源和调时长。网络资料由工作台的检索服务和受限网页读取器提供。纯链接可根据已读取的文章标题继续检索。不会从私有文稿自动提取搜索词。只有链接且未读到正文时提示补充选题或改用本地素材。联网检索停用且未提交链接时，结果注明仅基于现有素材。
3. 当前模型生成三种方向并默认选中推荐项。可编辑、换一组或回到历史组。根据选择生成剧本、分镜与角色安排。支持查看完整剧本，修改画面、声音、台词、时长和制作方式，并锁定镜头。
4. 有角色时展示角色和场景，无角色时展示开场、中段、收尾等关键帧。图片显示「AI 生成」或「用户上传」及已有图号。可上传替换、按文字要求局部改图、对比候选、取消、采用或恢复历史图片。无固定场景开关。
5. 确认图片后生成镜头。H3 多图先生成首帧，单图直接用作首帧。选择 HappyWan 时提示将图像和提示词发往阿里云百炼，需要明确确认。另可用已有素材、静帧或以图片缓慢推近的图形动画。暂停在当前项完成后生效。项目重新打开只查询状态，续取沿用原任务回执。提交结果不明且无回执时阻止再次提交。
6. 镜头完成后在同一项目内进入剪辑对话卡片。按分镜自动安排节奏。可选字幕、配乐，编辑独立字幕、按对话提出修改、核对需要重做的镜头、锁定其他镜头或单独重做。合成前可核对方案。支持回看、比较最近两版和恢复历史版本。改分辨率需重新本地合成。
7. 点击「定稿并导出」后，文件位于项目工作目录 `short-video/export-v版本号-随机后缀/`。包括 `成片.mp4`、`封面.jpg`、`字幕.srt`、`制作单.json`。封面从原始镜头取帧，避开新增的烧录字幕。制作单保留素材来源和摘要，过滤链接的查询参数、片段及凭据。

## 实现文件

以下路径相对 `services/bot/`。

| 位置 | 作用 |
| --- | --- |
| `web/workbench-workflows.mjs`、`web/workbench-projects.jsx` | 自媒体入口、项目恢复、普通对话切换 |
| `web/short-video-studio.jsx`、`web/short-video-studio.css`、`web/short-video-shared.jsx` | 步骤导航、进度、错误与恢复、媒体控件、深浅色和窄窗 |
| `web/short-video-brief.jsx`、`web/short-video-planning.jsx`、`web/short-video-looks.jsx`、`web/short-video-review.jsx` | 从选题到导出的页面和项目剪辑卡片 |
| `host.mjs`、`controls.mjs`、`web-http.mjs` | 生命周期、工作台鉴权、短视频操作和媒体预览 |
| `projects/assets.mjs`、`projects/trash.mjs` | 专用导入、回执和文件身份校验、运行中项目删除保护 |
| `projects/short-video.mjs`、`projects/short-video-model.mjs`、`projects/short-video-files.mjs` | SQLite 工作流、动作防重、分支版本、项目资产和成片交付 |
| `projects/short-video-plan.mjs`、`projects/short-video-plan-sources.mjs` | 模型策划、公开资料、文稿、图片与视频抽帧 |
| `projects/short-video-media.mjs`、`projects/short-video-cut.mjs` | 生成回执、视频和图片执行器、FFmpeg 剪辑与封面 |
| `tests/short-video-*.test.mjs` | 8 组专项测试，覆盖入口、规划、定妆、媒体、剪辑、审阅、项目状态与工作流 |

## 验证记录

- 采用正式版内置 Node、FFmpeg 和 ffprobe。宿主导入与生产前端构建通过，构建产物写入临时目录。
- 95 项专项测试通过。共享工程扩大回归合计 414 项通过，包含上述 95 项。现有音乐页面的测试数据触发 1 条 React 重复键警告，未导致测试失败，本轮未改音乐页面。
- 使用独立 SQLite 项目、模拟调研和媒体生成、既有样片的素材副本，在内嵌浏览器检查新建、推荐方向、分镜、定妆、局部要求、取消预览、重新打开项目、剪辑、播放和导出。检查浅色常规布局和深色 386 像素内容区。实际合成的测试片为 720 × 1280、12 秒、H.264、30 fps、360 帧、AAC，整片解码通过。测试素材重复用于验证流程，不作为真实生成质量样片。
- 补充四文件交付后，通过本机 HTTP 测试验证会话、上传、静帧和图形动画、字幕独立修改、真实合成、导出、分段播放及无会话拒绝访问。封面、避开黑场、横屏 1080p、字幕与混音、导出冲突回滚另有专项测试。
- 模拟服务覆盖重启、暂停、回执缺失、续取、过期修改和重放请求。验证单镜头重做保留其他镜头，改字幕和分辨率不重新提交视频任务。

在工程根目录用 zsh 执行以下命令可复跑。这些测试使用临时项目和模拟服务。

```sh
export OPENNOVA_BIN_DIR=/Applications/OpenNova.app/Contents/Resources/runtime/bin
export PATH="$OPENNOVA_BIN_DIR:/opt/homebrew/bin:$PATH"
cd services/bot
node --test --test-concurrency=4 tests/short-video-*.test.mjs \
  tests/{music-host,music-studio,project-assets,project-trash,project-trash-guard,workbench-navigation,workbench-generative-cards-view,workbench-conversation,workbench-image-composer,web-controls,projects-view,project-chat-images}.test.mjs \
  tests/{ai-edit,ai-edit-studio,image-edit,recast-control,workbench-feature-form,workbench-delivery-presentation,research-native-view,project-menu-safety}.test.mjs
```

## 实测边界与后续验收

- 未提交真实 Spark、百炼、配乐或付费模型请求。未验证真实账号的联网搜索、模型输出、人物一致性、局部改图、对白、口型、计费和生成时长。真实任务前需核对用户授权和已有回执。
- 视频理解采用抽帧，未转写原片音轨。新增对白通过视频模型提示词请求，字幕按分镜时长分配，尚无单独配音轨或逐字语音对齐。无台词时独立字幕可以为空。图形动画为本地平滑推近。
- H3 使用 576p 源片，导出直接缩放至 720p 或 1080p，无 AI 超分。H3 最短生成 4 秒，HappyWan 最短生成 2 秒，短镜头按计划裁剪。已有素材时长不足时，画面停留末帧并补静音。
- 已写入的正式回执不会因重新打开项目而重新提交。已明确失败的镜头由用户确认重试后，若需要首帧可能再次生成并产生费用。跨文件发布遭遇突然断电时可能留下部分文件。
- 建议研发总管安排正式版集成后，在独立项目按「文章改编、热点短剧、双角色科普」各做一次真实验收，覆盖至少一次局部改图、锁定镜头、暂停续取、二次合成与导出回放。
