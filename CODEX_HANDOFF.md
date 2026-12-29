# 用 Codex 接手 OpenNova

想继续开发，选 [main](https://github.com/jornel83/openNova)。也可以[下载 main 源码](https://github.com/jornel83/openNova/archive/refs/heads/main.zip)解压后打开。想重现 26.1229.107，选[固定标签](https://github.com/jornel83/openNova/tree/v26.1229.107)，按[该版本说明](docs/releases/v26.1229.107.md)操作。标签早于本指南和首次配置脚本。

## 1. 把这一条发给 Codex

在自己的 Mac 上用 Codex 打开一个空开发目录，或者打开刚克隆的仓库根目录。如果准备贡献代码，可先 Fork，打开自己的克隆目录。下面这段可直接复制。

```text
请帮我接手 https://github.com/jornel83/openNova ，目标是在独立环境完成开发准备。
先核对工作目录、仓库、远端、分支和未提交改动。在空开发目录里，按下方“精简克隆”从上游 main 建立新的 OpenNova 子目录，跳过历史参考视频。已有克隆或 Fork 就复用，先核对与上游 main 的差异，保留已有分支和改动。只在全新检出时从 main 建个人开发分支 dev/first-task。若是解压的源码且没有 .git，直接检查环境，跳过 Git 操作，不要在上层仓库提交。
阅读 AGENTS.md、CODEX_HANDOFF.md、README.md、CONTRIBUTING.md 和 docs/development.md。按任务查产品需求和相关源码，不继承原团队的对话、派工授权、服务地址或凭据。
先执行 node scripts/first-run.mjs。环境就绪时，允许联网安装本项目锁定的依赖，执行 node scripts/first-run.mjs --setup，再运行本指南的基础测试。缺少工具请列出修复方法，不修改系统或全局配置。即使构建受阻也请继续梳理代码。
用中文列出分支和提交、通过和失败的检查、产品能力与待验证功能、模块入口。测试只用临时数据与模拟服务。不要启动真实服务、接入设备、调用付费模型、操作我的其他项目、安装桌面应用或推送发布。等我给出第一项需求。
```

### 精简克隆

使用支持稀疏检出的 Git 时，可以在**空开发目录**执行这两条命令。若已取得完整源码或解压 ZIP，直接跳过。仓库里 9 个早期参考视频合计约 389 MB，开发工作台用不到。此方式保留代码与项目文档，按需下载以往的文件内容。

```sh
git clone --branch main --filter=blob:none --sparse https://github.com/jornel83/openNova.git OpenNova
git -C OpenNova sparse-checkout set --no-cone '/*' '!/docs/ref/'
```

在 Codex 中打开新建的 `OpenNova` 目录。若只看见根目录文件，请先确认第二条命令已成功。需要全部历史参考文件时，可在工作区干净且网络可用时执行 `git sparse-checkout disable`。旧 Git 不支持该选项时使用普通克隆即可。

## 2. 怎么知道接手成功

| 检查 | 看什么 |
| --- | --- |
| 开发基线 | `git status -sb` 和 `git log -1 --oneline` 显示预期分支和提交。没有覆盖已有改动。下载 ZIP 的用户跳过这项。 |
| 环境 | [首次配置](docs/first-run.md)的只读预检通过。首次下载依赖需要网络，配置成功后无需账号即可运行基础测试。 |
| 构建 | 安装依赖、构建、`doctor`、`audit:sources` 四步依次成功。没有启动应用，也没有向模型发送内容。 |
| 基础测试 | 以下命令退出码为 0，结果中没有失败。它只验证启动准备和源码边界，媒体服务效果另验。 |

```sh
node --test scripts/tests/first-run.test.mjs scripts/tests/project.test.mjs scripts/tests/source-audit.test.mjs
```

想自己运行界面时，在仓库根目录执行 `pnpm start -- --no-ui`，浏览器打开 [本地工作台](http://127.0.0.1:18560/workbench)。使用前先确认这两个默认开发端口 18560、18561 空闲。新开一个测试项目，在「设置 → 模型」配置自己的账号。结束本次独立开发服务时，在启动它的终端按 Ctrl+C。若终端提示复用了已有服务，请保留它。

## 3. 从需求找到代码

OpenNova 把对话、文件和任务组织在项目里。先在工作台确认入口，再沿对应操作找到宿主、项目逻辑和模型或工具接口。页面能打开和外部服务能完成任务要分别验证。

| 想改什么 | 从哪里看 | 怎么验证 |
| --- | --- | --- |
| 工作台、项目对话 | [页面组件](services/bot/web/) → [Web 请求](services/bot/web-http.mjs) → [操作分发](services/bot/controls.mjs) | [工作台用例](services/bot/tests/workbench-conversation.test.mjs) |
| 员工协作、项目、任务 | [团队](services/bot/team/)、[项目](services/bot/projects/)、[任务](services/bot/tasks/) | 检查项目切换、任务归属及中断后恢复 |
| 模型接入 | [宿主装配](services/bot/host.mjs) → [模型适配](services/agent/) | [文本模型用例](services/agent/tests/text-completion.test.mjs) |
| 图片和短视频 | [图片接口](services/bot/images/)、[图片工作流](services/bot/projects/social-image.mjs)、[短视频工作流](services/bot/projects/short-video.mjs)、[图片工具](tools/image/) | 用合成素材和模拟服务验证授权、画幅、重试和回执 |
| 桌面和语音 | [macOS](packaging/macos/)、[语音](tools/voice/) | 先跑离线测试，麦克风、系统权限与设备另行验证 |

[产品需求与优先级](docs/product/opennova-mvp-prd.md)记录目标，[工作台交接](docs/product/opennova-workbench-handoff.md)记录设计背景。两份文档有历史内容。判断某项是否已交付，请核对目标版本的入口、实现和测试。比如本版图片创作支持跨比例参考，实际可选尺寸还要看独立配置的 Spark 能力。仓库不附带原作者的模型额度、项目或机器。

## 4. 给 Codex 的第一项开发任务

```text
我要改【页面或功能】。现在【现象和复现步骤】，希望【可以核对的结果】。请定位实际入口、数据流和相关测试，先说明改动边界，再在当前开发分支完成最小改动，补充回归，用模拟服务验证。最后给我改动清单、测试结果、未验证项和手工验收步骤。暂不提交、推送、发版或调用真实服务。
```

准备分享改动时看[贡献流程](CONTRIBUTING.md)和[许可说明](docs/licensing.md)。请从自己的分支提 Pull Request 到上游 `main`。不要把用户数据、账号、本地地址、密钥、生成回执或构建产物放进提交。
