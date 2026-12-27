# OpenNova 产品文档

- [P7 好友全模型内测与正式分发计划](opennova-macos-external-beta-plan.md)说明一个邀请码访问本地图片、视频和音乐模型的默认权限、P7-A 打包及跨网验收，以及 P7-B 的签名和公证准备。
- [OpenNova 直连家用 Spark 的方案与开发计划](spark-direct-api-plan.md)说明如何通过 Tailscale 使用私有生成 API。机主已完成[Build 71 图片直连验收](spark-direct-api-acceptance.md)、[Build 73 视频直连验收](spark-veda-api-acceptance.md)、[Build 79 音乐直连验收](spark-music-api-acceptance.md)和[Build 80 受邀访问验收](spark-access-acceptance.md)。配对和维护见[机主手册](../../deploy/spark/README.md)。
- [Build 82 内测批量邀请验收](spark-batch-acceptance.md)记录批量签发、独立激活和逐人撤销。使用步骤与默认值见[机主手册](../../deploy/spark/README.md#批量创建内测邀请码)。
- [Build 81 公网邀请码验收](spark-funnel-acceptance.md)记录免装 Tailscale 的受邀连接、测试身份和分发边界。开户和暂停步骤见[机主手册](../../deploy/spark/README.md#一次性邀请码)，第三方分发条件见[P6 原计划](spark-external-distribution-plan.md)。
- [医美影像三项图片功能开发方案](aesthetic-image-development-plan.md)按定稿拆解图片编辑、AI 改图和角色美化，说明项目接续、模型限制、开发排期和验收用例。
- [医美影像的制作入口与后续规划](aesthetic-image-workflows.md)说明各个入口和图片的接续方式。在[角色美化原型](opennova-workbench-navigation.html#/work/new/film/beauty)中可逐项调整建议、滑动对比并选定后状态。
- [图片编辑与 AI 改图的交互需求](aesthetic-image-editing.md)涵盖新建首页、项目地址和对话卡片交付。可在原型中从[图片编辑](opennova-workbench-navigation.html#/work/new/film/image-edit)拆分前后状态图，或直接进入 [AI 改图](opennova-workbench-navigation.html#/work/new/film/ai-edit)，添加多张参考图，在「输入你的想法」里按图号说明各图用途。每轮可选 1～4 张候选图，选一张继续修改或定稿。
- [医美换角成片修订](recast-editions.md)说明如何修改已完成的视频、复用已认可镜头、查看历史版本和验证旧项目。

- [Codex 工程交接与开发进展汇总](opennova-codex-handoff.md)汇总 OpenNova App 当前整体架构、已完成里程碑（含双窗口重构与动态 `@json-render` 对话流管线）、工作区改动清单、后续开发优先级与测试打包命令。
- [MVP 产品需求文档](opennova-mvp-prd.md)记录功能范围、开发状态和验收要求。
- [产品概念](opennova-product-concept.md)记录产品定位、核心使用场景和硬件形态。
- [当前工作台原型](opennova-workbench-navigation.html)已同步当前 OpenNova App 的 Luminous Optical Studio 界面与交互：包含「工作台」「员工」「任务」三栏内嵌画布、浅色/深空切换、可扩展搜索式场景选择器、按场景排列的实景工作流卡片与参考片换角色素材台（含可选本地目录）、侧栏行内归档/置顶/资料摘要抽屉、`@json-render` 对话流与流式停止生成、员工名册、任务详情及 Nova 伴随窗预览。可直接在 Chrome 中离线打开，原型内嵌样片与演示数据。
- [伴随对话窗交互设计稿](opennova-chat-companion-design.html)展示与工作台统一为 Luminous Optical Studio 双主题的右侧 Nova 伴随对话窗交互原型（可折叠声波环、顶部项目胶囊、弹窗式语音设备与一体式输入坞）。
- [工作台原型与前端开发交接](opennova-workbench-handoff.md)记录已定交互、当前实现、换机步骤和后续验收。

## 归档

- [深空工作台与环形 Nova](archive/workbench/opennova-deep-space-ring.html)是早期桌面原型，展示工作窗口、环形对话窗和语音状态。另存有[原型源文件](archive/workbench/opennova-deep-space-ring-source.html)和[截图](archive/workbench/opennova-deep-space-ring.png)。
- [历史文档](archive/)保存早期外观设计和核心场景方案。
- [产品素材](assets/)保存产品文档使用的图片、视频和架构图。
