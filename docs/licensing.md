# 分享和改动 OpenNova 前，先分清各部分的许可

如果你和朋友出于个人学习、实验的目的接手代码，请从 [Codex 交接指南](../CODEX_HANDOFF.md) 开始。**仓库公开可读，整套代码有多种许可。** 拿去做公司项目、客户交付或有商业计划的产品前，尤其要先确认 SIWC 的使用范围。

## 先看你会用到哪部分

| 内容 | 许可与原文 | 修改或分享时要留意 |
| --- | --- | --- |
| OpenNova 自有代码 | [Apache License 2.0](../LICENSE) | 再分发时附许可证，标明改动，保留适用的署名及 NOTICE。 |
| DeepSeek Harness | [MIT](../engine/harness/LICENSE) 与[第三方声明](../engine/harness/THIRD_PARTY_NOTICES.md) | 保留版权和许可文本，随附依赖分别核对。 |
| DeepSeek-Bot | [Apache License 2.0](../engine/bot/LICENSE) 及 [Bot 子包](../engine/bot/ds-bot/LICENSE) | 保留子包声明及改动说明。 |
| Sign in with ChatGPT DevKit（SIWC）和本地补丁 | [非商业许可 v1.0](../engine/siwc/LICENSE)、[第三方声明](../engine/siwc/THIRD_PARTY_NOTICES.md)、[补丁说明](../patches/siwc/README.md) | 适用于该组件源码及编译产物。分享修改版要遵守原许可第 4 节。 |
| 运行时、媒体模型和外部服务 | [第三方清单](../THIRD_PARTY_NOTICES.md) | 模型文件、品牌素材、服务条款和账号权限需另外核对。每位开发者自行配置自己的账号。 |

## 关于 SIWC 的三个常见问题

**我只是和朋友试验，可以做什么？** 第 1、2 节允许没有预期商业应用的个人学习、实验和开发。若是为公司、雇主或客户的业务开发或测试，即使暂时免费，也可能不符合该用途。商业使用 OpenAI 的这部分贡献需要另行取得书面协议。

**只用其他登录方式就可以整包商用吗？** 仓库的安装与构建仍包含 `engine/siwc/`。切换模型或不登录不会移除这些文件。若有商业计划，请先确认授权，或独立评估移除或替换该组件后的源码、补丁、依赖和产物。第 1 节也说明，独立编写的软件仅因接口调用、链接或通信，并不会自动成为该组件的修改版。

**怎么分享自己改过的版本？** 对 SIWC 保留许可、版权、专利、商标及归属声明，在改过的文件中显著标记改动。按第 4 节将有权许可的相关修改以同一许可分发，不额外限制接收者的权利。保留[补丁许可](../patches/siwc/LICENSE)与[来源记录](../upstream.lock.json)。只发送需要分享的代码，排除个人配置、账号、对话、原始素材和生成回执。

## 演示素材和参考视频

代码许可不代表已取得第三方影片、音乐、商标或人物肖像的再分发权。完整 Git 仓库的 `docs/ref/` 包含早期参考视频，独立开发可以[跳过下载](../CODEX_HANDOFF.md#精简克隆)。在新版源码中，`git archive` 默认排除该目录的 MP4。该设置不会改写旧标签或删除 Git 中的文件。对外提供示例、数据集或二进制包前，请按实际来源核对媒体权利。

## 桌面版分发

源码、自行在本机构建的应用、给别人分发的安装包是三种交付物。本项目的 `--candidate` 用于本机。对外分发前需另行审查依赖、随包模型、许可文本和品牌资源，并完成[项目的分发检查](product/macos-workbench-trial.md)与 [Apple 签名和公证流程](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)。

本文是仓库所附许可证的阅读索引。具体权利与义务以对应版本的许可原文及适用协议为准。
