# 小智常驻接入服务（免刷机，独立联调）

适配 ESP32-S3、`bread-compact-wifi`、固件 1.9.4 和 WebSocket v1。语音沿用 [M1/M2](opennova-xiaozhi-voice.md) 的豆包识别、独立 Codex CLI 问答与豆包合成。仅给一台小智使用，不接入工作台 Bot。原有短时模式、USB 模式保持独立。服务没有一小时到期限制。

## 固定地址和网络条件

- Mac 控制页默认为 [本机控制页](http://127.0.0.1:60907/)，仅本机可以打开。设备端口默认 60908，仅监听所选网卡上的私有 IPv4。配置地址和语音地址都使用同一稳定主机名。旧临时数字地址不会跟随 IP 变化，需要一次手动迁移。
- 默认使用 [Mac 的本地主机名](https://support.apple.com/guide/mac-help/change-computers-local-hostname-mac-mchlp2322/mac) 加 `.local`。Mac 保持登录、唤醒，与小智在同一可信局域网，允许设备互访和多播。[mDNS 的作用范围是本地链路](https://www.rfc-editor.org/rfc/rfc6762#section-3)。Mac 本机检查通过、手机能访问，均无法证明这块小智能解析该主机名。
- [固件 1.9.4](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/idf_component.yml) 使用 [esp-ml307 网络组件](https://components.espressif.com/components/78/esp-ml307/versions/3.3.7)。其 Wi-Fi HTTP 和 WebSocket 都经过主机名解析。[ESP-IDF v5.4 默认启用 mDNS 查询](https://github.com/espressif/esp-idf/blob/v5.4/components/lwip/Kconfig#L59-L65)。由此推断可先试 `.local`，实际编译选项、名称缓存和无线网络仍须真机验证。
- 如果多播不可用，可在首次初始化时用 `--host xiaozhi.home.arpa` 指定路由器已配置、随 DHCP 更新的局域网 DNS 名。也可用 `--host` 指定已保留的私网 IPv4，该方案依赖 IP 不变。服务不会修改路由器、Mac 名称或 Wi-Fi。跨网段需打通名称解析和双向通信。Mac 连其他网络前应先关闭服务，尤其不要在公共网络使用。
- 与 [v1.9.4 的配置处理](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/ota.cc#L153-L169) 和 [WS 连接逻辑](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/protocols/websocket_protocol.cc#L76-L101) 配合，使用两个独立的私密路径，避免依赖曾经丢失的单独令牌字段。小智仍须能保存和读回 URL 及两个设备标识。不会下发固件、解绑或清空已存网络。

## 在开发工位运行

准备项目规定的 Node 24、桌面工作区的 `ws`、已安装正式版的 Python 和 VAD 模型、系统 libopus、已登录的 Codex CLI 与有效语音配置。按 [语音环境说明](opennova-xiaozhi-voice.md#在硬件工作树启动) 使用已有的本机配置文件。登录服务只继承 `OPENNOVA_SECRETS_FILE` 的绝对路径，不把密钥写入 plist，也不继承终端里的语音密钥环境变量。

1. 在硬件工作树用 `check` 只读核对本机解析。默认网卡为 `en0`。若需指定，给 `check` 与 `init` 使用相同的 `--interface`、`--host`、`--port`、`--panel-port` 参数。
2. 机主同意后执行一次 `init`，创建私有配对文件。重复初始化会拒绝覆盖。用 `validate --voice` 离线核对本地语音依赖、配置文件和控制端口，不发起问答。
3. 首次联调可先在前台运行。关闭终端或按 Ctrl+C 会结束前台服务。常驻模式另行选择，两个模式共用同一配对文件，不能同时运行。

```sh
node tools/voice/xiaozhi-service.mjs --candidate check
node tools/voice/xiaozhi-service.mjs --candidate init
node tools/voice/xiaozhi-service.mjs --candidate validate --voice
node tools/voice/xiaozhi-service.mjs --candidate run
```

### 登录常驻

经机主确认，退出前台服务后再执行下列注册和查询命令，无需 sudo。按需用 `OPENNOVA_NODE` 指定 Node 24 可执行文件的绝对路径。安装前会以实际后台环境校验本地依赖。注册结果只说明 launchd 已接收任务，仍须核对控制页和设备认证时间。

```sh
python3.11 -I -B tools/voice/xiaozhi-launchagent.py --candidate install
python3.11 -I -B tools/voice/xiaozhi-launchagent.py --candidate status
```

用户登录后由 launchd 启动，进程退出后重拉，节流间隔 15 秒。Mac 睡眠、关机或退出登录时无法接入。登录项使用创建时的工作树及 Node 路径。移动工作树或更改运行环境前先卸载。正式版升级前先闭麦，等语音进程退出并与研发总管协调。停止并移除本服务的登录项用以下命令，保留本地配对。

```sh
python3.11 -I -B tools/voice/xiaozhi-launchagent.py --candidate uninstall
```

## 一次迁移与验收

1. 保持闭麦。手机连接家庭 Wi-Fi，打开控制页「首次配网与断线恢复」显示的不含密钥的根地址，应看到 `{"reachable":true}`。这一步只验证手机能通过名称访问 Mac。失败时先查网络和系统局域网访问权限，不改小智。
2. 机主确认设备空闲、没有升级后，按 [M0 配网流程](opennova-xiaozhi-migration.md#操作与判定) 进入热点。保留旧值，复制控制页中主动展开的完整私密地址，替换「高级选项 → 自定义 OTA 地址」。确认含英文 `http://` 前缀、固定端口和完整路径，保存后重新核对。若仍处于配网，确认没有升级后单独短按 RST。无需重选已有 Wi-Fi。
3. 「上次获取配置」应更新，随后按一下对话键。保持闭麦时，核对「上次认证通过」是否更新、小智是否显示“麦克风已关闭”并自动回到待机。控制页记录服务已发送提示，实际显示需在设备上确认。控制页点「解除闭麦」后重新唤醒，才会开始问答。
4. 在获得真实语音联调授权后，确认一次短问答、追问、结束对话和语音闭麦。观察控制页并手动闭麦兜底。断线后不续播、不重发请求、不自动恢复旧对话。唤醒或按键由原厂固件发起。
5. 保持独立供电并按下表复测。各记录首次尝试成功与否、两项时间、闭麦状态、实际听到的结果，不保存原始串口、音频、地址和身份标识。

| 场景 | 预期 |
| --- | --- |
| 小智连续冷启动 3 次 | 每次自动获取配置，唤醒时认证。合法开机请求立即清理旧连接 |
| Wi-Fi 中断后恢复 | Mac 自动重试监听，控制页持续可用。无响应的旧 WS 由 15 秒心跳检测清理 |
| 同一网卡换 IP | 每 3 秒检查地址。自动改绑，配置和 WS 地址均不变。名称缓存更新后再唤醒 |
| Mac 服务重启，小智不断电 | 默认闭麦，已有配对可直接验证旧 WS 地址，无需先重取配置 |
| Mac 重新登录、休眠后唤醒 | 检查服务就绪与网络恢复，再验证配置和唤醒。重启进程一律闭麦 |
| 闭麦时按对话键 | 认证时间更新，小智显示“麦克风已关闭”约 2.2 秒后回到待机。语音进程不启动 |
| 设备地址或身份不匹配 | 禁止语音。核对设备、网络、地址及配对文件，不降级认证 |

## 闭麦提示

仅常驻服务使用此流程。配对、私密路径和协议校验通过后，闭麦连接只读取设备首个问候。服务在固件等待握手时先发 [原厂 alert 消息](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/application.cc#L481-L489)，使用屏幕文字和板载提示音，无需语音合成。约 2.2 秒后一起发送服务端问候和正常关闭帧，避免固件等待问候超时。设备通过[断开回调](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/application.cc#L409-L415)清除提示并返回待机。鉴权失败仍拒绝连接。原临时 Wi-Fi 和 USB 工具的行为不变。

闭麦提示连接不能启动语音进程，即使途中解除闭麦也须重新唤醒。板上唤醒检测仍可运行。受[固件握手时序](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/protocols/websocket_protocol.cc#L147-L199)影响，设备可能短暂进入聆听或发出少量音频帧。Mac 对提示连接的任何音频直接丢弃，不解码、不保存、不转发，也不调用识别、Codex 或语音合成。需要物理断麦时应断开设备供电。

## 私密数据与回退

HTTP 和 WS 为明文，适用范围仅限可信局域网内的个人验证。持有私密地址和设备标识的人可能冒用设备。首次持正确私密路径、板型和版本发起配置的设备会绑定。使用 `~/Library/Application Support/OpenNova Xiaozhi Candidate/pair.json` 存储随机种子、设备指纹和非敏感地址配置，目录 0700、文件 0600。不要分享配网地址、配置文件或串口日志。控制页收起地址不会清除剪贴板。

如需更换设备、地址或凭据，先停止服务，机主确认后将配对文件移到私有备份位置，重新初始化并迁移。泄露后不能复用旧配对。恢复小智云时，将自定义 OTA 恢复为原值，最初为空则清空，保存后核对启动状态。卸载登录项本身不会改变设备配置。

## 验证边界

原临时模式已有独立供电问答和语音闭麦的真机记录。一次断电后设备成功请求配置，随后 Mac 原 IP 消失，未再观察到对应语音握手。此现象不能证明新服务的重连效果。

常驻模式已用临时目录、回环 HTTP/WS、模拟网卡、语音进程和 launchd 验证。闭麦提示专项覆盖正常关闭、首帧无效、握手超时、解除闭麦竞态、丢弃音频、设备重启及客户端不回应关闭帧。

闭麦提示改版前，常驻模式已实测固定名称取配置、独立供电冷启动、注册登录项后设备不断电再次认证、Mac 切回家庭网络后重新接入。跨独立热点无法接入，同一家庭网络内实际分配不同 IP 仍待验证。此前的闭麦握手记录不能代替新版屏幕提示和待机验收。
