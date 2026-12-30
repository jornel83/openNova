# P7 · OpenNova macOS 好友全模型内测与正式分发计划

2026 年 12 月 26 日更新。本文记录开发和验收目标，不代表已制作外发包、开通新账号或取得第三方授权。

2026 年 12 月 30 日的 P7-A 工程交付、复测方法与待验项目见[好友内测版验收记录](spark-friends-beta-acceptance.md)。

## 本轮决策

**P7-A 好友内测默认开放 Spark 当前接入的全部三种生成模型。** 同一安装包、每人一个独立邀请码。激活后即可使用图片、视频和音乐生成，每日用量不限。机主只填邀请码数量和到期时间，沿用现有[批量签发逻辑](../../deploy/spark/access.py#L244)和[全模型校验](../../services/bot/images/spark-api.mjs#L255)。取消原计划新增的外测模型白名单、逐模型开关及按批次选模型的开发任务。

| 阶段 | 交付内容 | 分发范围 |
| --- | --- | --- |
| P7-A 好友内测 | 独立的 OpenNova Beta 应用和 DMG，保留 Ad Hoc 临时签名、手动更新。暂缓 Developer ID 和 Apple 公证 | 先用机主控制的独立测试身份跨网验收。通过后由机主确认好友名单，建议首批 2～3 人，观察 7 天 |
| P7-B 正式分发 | Developer ID 签名、Apple 公证及票据验证，完善升级、反馈和容量保障 | 根据首轮结果决定是否扩大到 5～10 人和更大范围 |

沿用家庭 Spark 和公网 HTTPS 8443 受邀入口，私网 9443 只对已获私网权限的身份开放，管理仍由机主完成。无需新增云服务器。受邀人只需安装 OpenNova Beta，不需要安装 Tailscale、部署模型或获得机主 API Key。安装包用受控下载链接单独交付，邀请码逐人私发。[Funnel 有带宽限制](https://tailscale.com/docs/features/tailscale-funnel)，测试时记录家庭上行和大文件下载耗时。

### 当前基础

- 本轮核对的正式版为 0.1.0 Build 84，已包含短视频工作室，使用临时签名，未公证。以此为集成参考，和多媒体工程师确认最终纳入的稳定版本。保留本机正式版 `--candidate` 的现有工作流和[发布检查](../../scripts/macos/check_release.py#L110)，用隔离工作区和独立产物目录制作外发包。不得直接分发现有机主应用或旧内部 DMG。
- [公网生成与下载](spark-funnel-acceptance.md)、[批量邀请码](spark-batch-acceptance.md)和[默认邀请码界面](spark-connection-acceptance.md)已有验收记录。仍需在第二台未安装 Tailscale 的 Mac 上验证首次下载、安装、跨网访问和升级。

## P7-A 全模型范围

| 本地模型 | 好友默认权限 | 实机验收 |
| --- | --- | --- |
| MiniMax H3 Image | 图片生成、AI 改图、角色美化出图 | 文生图、参考图编辑、美化出图各完成一次，核对输入、输出及回执归属 |
| MiniMax H3 Veda | 文生视频、首帧生视频 | 分别生成并播放，同日验证第二条视频，常规项目覆盖一次超过 4 秒的请求 |
| ACE Music V1 Flash | 纯音乐和歌曲生成 | 生成纯音乐和带歌词歌曲并播放，常规项目覆盖一次超过 60 秒的请求 |

“全模型”覆盖当前 Spark API 已接入的图片、视频、音乐模型。项目中的常规视频目标时长为 4～15 秒，音乐为 10～600 秒。[快速创作](../../services/bot/web/spark-quick.jsx)保留图片、4 秒视频和 30 秒纯音乐预设，无需对话账号。保留短视频工作室入口，核对它调用 Spark 的各环节。对话、脚本策划或美化建议等依赖额外模型的步骤单独标明所需配置，不能自动使用机主凭据或切换至付费服务。

### 邀请和资源保护

| 项目 | 本轮约定 |
| --- | --- |
| 邀请 | 机主填写数量和本地到期时间。一个码对应一个独立账号，可激活一台设备。未使用的码和账号同时到期 |
| 默认用量 | 每日生成不限量，无单独的视频日限额。保留用量统计、模型规格和设备资源保护 |
| 每人排队和运行 | 两者合计最多 1 项 |
| 每人上传 | 存储 256 MiB，每分钟上传 60 MiB |
| 用户管理 | 沿用最多 24 个未撤销账号的容量，含待激活与已过期账号。机主可逐人调整权限、修改配额、添加设备或撤销。已有单人自定义及私网授权保持原样 |
| 隔离 | 每位用户只能查看和下载自己的任务与成果。机主令牌、管理接口、SSH 和源码升级均不随访客身份开放 |

### 开发排期

按一名熟悉仓库的开发者估算，**P7-A 共 4.5～8 人日**。省去新增模型管理界面的时间，用于多模型工作流和跨设备验收。授权回复、设备协调和 7 天观察另计。若登录或媒体依赖需要大规模替换，另行评估。

| 阶段 | 交付和完成条件 | 人日 |
| --- | --- | ---: |
| P7-A1 独立打包 | 冻结已验收的代码与依赖，预留独立应用标识、数据目录、端口、钥匙串和安装路径。与机主版可共存，互不覆盖 | 1～2 |
| P7-A2 精简和隔离 | 保留核心工作台、媒体创作和短视频入口。移除机主配置、私网管理、部署工具、源码升级和无关权限，核对第三方组件与登录依赖，保留设备凭据保护 | 1～2 |
| P7-A3 全模型联调 | 复用批量邀请码和三模型权限。验证一个码激活后返回三种模型，项目与快速创作使用同一受邀身份。模型缺失时明确报错并记录原因，禁止静默降级或转付费服务 | 0.5～1 |
| P7-A4 好友安装包 | 核验应用及嵌套组件的 Ad Hoc 签名，制作 DMG、SHA-256 摘要、安装及升级说明、隐私说明、反馈与撤销指引。标明未经 Apple 公证 | 0.5～1 |
| P7-A5 跨网验收 | 在干净 Mac 用独立身份完成三类模型真实生成、下载、隔离、断网恢复、升级和回退，回收测试授权并形成验收记录 | 1.5～2 |

### 验收和首批发放

- [ ] 自动化测试仅用临时目录和模拟服务。手动验收使用独立测试项目、素材副本和专用身份，保留现有生成回执，避免重复提交。
- [ ] 准备另一台 Apple Silicon、macOS 15 及以上的 Mac，使用不同宽带或手机热点。通过浏览器下载并核对摘要，无 Xcode、Tailscale 和机主配置也能安装和启动。按 [Apple 的安全提示](https://support.apple.com/zh-cn/102445)处理首次打开提醒，记录是否需单独确认，遇损坏或恶意软件警告即停止。无需关闭系统保护。
- [ ] 首次连接直接显示邀请码输入。核对域名和素材去向后激活，同一账号能看到三种模型。先在无对话账号的快速创作中分别生成并下载图片、短视频和纯音乐，再在常规项目补测上表其余功能。每项核对回执、文件内容和可打开性。三种模型都完成真实生成和下载后，才能标记全模型验收通过。
- [ ] 验证两位受邀用户的任务、文件和用量隔离。同一账号排队加运行上限生效，上传存储与速率按人计算。检查邀请码重复兑换、到期、单独撤销、断网后按原回执恢复，不影响其他用户。
- [ ] 使用测试项目验证短视频流程中的本地生成步骤。[短视频策划](../../services/bot/projects/short-video-plan.mjs)依赖文本模型，画面分析可能需要视觉模型，相关账号由测试者自行配置。单列未覆盖步骤。仅使用媒体生成时不要求麦克风、辅助功能、录屏或完全磁盘访问。
- [ ] 机主 Mac 离线、Spark 在线时仍能访问。检查家庭网络重连和 IP 变化后的恢复。升级保留项目、回执和设备授权，验证回退及紧急暂停。停止 8443 入口不会撤销账号或取消已接单任务，处置步骤见[机主手册](../../deploy/spark/README.md#部署和暂停)。
- [ ] 回收独立测试身份。发放前核对下方授权和隐私事项，确认人员及时间。每位好友收到同一份 DMG、校验摘要、自己的邀请码、简明说明和反馈渠道。首周跟踪排队、失败率、下载中断、磁盘和撤销问题，再决定扩容。

## 好友发码前的授权和隐私核对

全量开放是产品设计。第三方授权单独跟进，不增加邀请码填写项。可以先做开发、打包与机主自测。若有授权未确认，在发放记录中注明待办，先保留机主控制的独立测试范围。好友身份和免费测试本身不代表已获模型服务授权。

| 项目 | 上线前的判断与动作 |
| --- | --- |
| H3 Image | [许可第 I、IV、V 节](https://huggingface.co/MiniMaxAI/MiniMax-H3-Image/blob/main/LICENSE)将远程 API 纳入托管服务，对第三方提供此服务需事先获得单独书面授权。免费邀请也不能据此豁免。可从 [MiniMax 授权入口](https://platform.minimax.io/console/license)申请。发码前核实书面授权覆盖好友远程调用，包括图片、改图、角色美化和短视频工作流 |
| H3 视频 | 按[视频模型许可](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE)核实使用限制、商业标识、收入条件及 Veda 其他权重。H3 图片和视频公开许可均排除欧盟、英国、韩国和美国。核对用户所在地和成品使用地区，按实际获得的许可执行 |
| ACE Music | [许可第 3、4 节](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash/blob/main/LICENSE)对以音乐生成为主的服务和综合助手内附属功能有不同规定。按实际产品、API 用途和收入条件判断，存疑时先获取书面确认。创作、播放、关于及下载等适用页面显示可点击的 [ACE Music](https://acemusic.ai) 署名 |
| 客户端组件 | [SIWC 随包许可](../../engine/siwc/LICENSE#L16)对公司业务或有预期商业用途的测试有限制，即使免费也需核实。建议外测首包移除未获相应授权的登录组件和补丁，单独保留自有设备凭据保护功能。Build 83 随包的 FFmpeg 启用了 GPL、x264 和 x265，按[FFmpeg 许可说明](https://ffmpeg.org/legal.html)核实再分发、对应源码和声明义务，必要时改用合适构建或精简依赖。逐项复核[第三方组件](../../THIRD_PARTY_NOTICES.md) |
| 数据与内容 | 首次激活展示机主、域名、上传内容、谁能访问、保存与删除规则、生成限制和投诉入口，留存同意版本。按具体许可落实用途限制、内容防护、举报和处置。提示词、歌词、图片和结果会经网络在机主 Spark 处理。现有清理仅覆盖特定数据，详见[保留范围](../../deploy/spark/README.md#异常与数据保留)，不要承诺所有痕迹七天内删除 |

以上是工程发布条件建议。实际授权以部署的版本、使用地区、适用协议及权利方书面范围为准。

## P7-B 正式分发

完成好友内测后，根据反馈另行排期。复用 P7-A 已验收的全模型访问与受邀账号隔离，补齐正式签名、公证、升级和容量保障。切换签名身份时重点测试钥匙串、授权和项目迁移。未经公证的好友包不作为正式发行包放行。

### 机主需要准备什么

| 准备项 | 具体做法 | 可以交给开发侧的信息 |
| --- | --- | --- |
| 发布主体 | 个人实验可选个人会员。拟以公司长期发行，建议直接用组织会员，确认法人实体、签约权限、工作邮箱、网站和 D‑U‑N‑S 编号。普通 Apple Developer Program 年费 99 美元或当地等值，以注册页为准。[注册条件](https://developer.apple.com/programs/enroll/)和[中文费用说明](https://developer.apple.com/cn/help/account/membership/program-enrollment/) | 个人或组织、会员是否有效、所选团队的 [Team ID](https://developer.apple.com/help/glossary/team-id/) |
| 应用身份 | 确定分发显示名、稳定的反向域名应用标识和长期签名团队。若外测数据要延续到公开版，第一包前确定标识和迁移规则 | 拟用名称、域名或标识前缀、联系邮箱、分发渠道 |
| 签名和公证 | 账户持有人在签名 Mac 配好 Developer ID Application 证书与私钥，并在本机钥匙串保存公证凭据 | 身份是否可用、所选团队、公证配置名称。无需发送密码、验证码、证书私钥、App 专用密码、.p12、.p8、机主访问令牌或真实邀请码 |

### 机主的一次性操作

1. 登录有双重认证的 Apple 账户并确认会员有效。中国大陆可按 [Apple Developer App 注册指引](https://developer.apple.com/cn/help/account/membership/enrolling-in-the-app/)办理。无需购买企业内部分发计划。
2. 优先检查团队是否已有获授权的可用签名 Mac。新建本地签名身份时，由账户持有人在 Xcode 的账户证书管理界面创建 **Developer ID Application**。也可以在该 Mac 的钥匙串访问里生成 [CSR](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request)，在[开发者后台](https://developer.apple.com/cn/help/account/certificates/create-developer-id-certificates/)选择对应证书，上传 CSR，将下载的证书安装回生成私钥的钥匙串。核对证书下有配套私钥，保留安全备份，无需撤销原有证书。仅发布 DMG 时不用 Developer ID Installer。将来做签名 PKG 才需要它。
3. 公证初期建议使用 [App 专用密码](https://support.apple.com/zh-cn/102654)配合本机钥匙串。在自己的终端运行下方交互命令，根据提示选择 Apple 账户方式、输入账号、Team ID 和 App 专用密码。只需告诉开发侧所选的配置名称。签名证书负责证明开发者身份，公证凭据用于向 Apple 提交软件。详见 [Apple 公证凭据说明](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool)。

```sh
xcrun notarytool store-credentials "OpenNova-Notary"
```

### 开发侧的每次发布流程

1. 在隔离工作区固定已验收源码与依赖，生成外测专用的文件清单和第三方声明。检查应用标识、版本、运行时架构、隐私用途说明和签名身份。预留首次公证前的包内容复核，确认可以将软件提交给 Apple。
2. 按[苹果独立分发签名流程](https://developer.apple.com/documentation/xcode/creating-distribution-signed-code-for-the-mac)由内到外签名。覆盖保留的 Node、Python、原生模块、动态库、媒体工具、钥匙串助手与主应用。为应用和命令行目标启用 Hardened Runtime 和可信时间戳，按目标验证最小权限，实测 JIT、动态库加载和设备凭据读写。签名后不再修改应用内容。
3. 制作可拖入“应用程序”的只读 DMG，并用 Developer ID Application 签名。按[Apple 的嵌套容器指引](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)只提交最终 DMG。公证是自动化安全检查，独立于 App Store 审核和模型授权。[公证要求](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
4. 下面仅示意公证环节，前提是外发包已正确签名且已获准上传。等待 `Accepted`，留存提交编号和日志，拒绝或超时先查状态与原因。接受后才附加并验证票据，最后计算用于分发的 SHA-256。命令参考 [Apple 自定义公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)。

```sh
xcrun notarytool submit "OpenNova-Beta.dmg" --keychain-profile "OpenNova-Notary" --wait
```

```sh
xcrun stapler staple "OpenNova-Beta.dmg"
xcrun stapler validate "OpenNova-Beta.dmg"
shasum -a 256 "OpenNova-Beta.dmg"
```

5. 单独核对镜像签名、挂载后应用和所有嵌套签名的团队、运行时权限、票据及 Gatekeeper 结果。发布记录保存在签名包外，列明源码版本、构建号、签名团队、公证提交编号、最终摘要、授权范围和实机证据。
