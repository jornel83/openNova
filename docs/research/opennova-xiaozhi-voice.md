# 小智语音联调（M1、M2）

目标是用现有面包板验证收音、扬声器和连续问答。配置入口、板型限制及恢复原小智云的方法见 [M0 实机记录](opennova-xiaozhi-migration.md)。不刷机，不改 Wi-Fi 列表，不改云端绑定。该工具独立运行，未接入正式版 Bot 或工作项目。

## 运行范围

| 模式 | 第一次发言 | 此后发言 |
| --- | --- | --- |
| `--echo` | 本地回放 | 本地回放，全程不请求识别、合成或模型 |
| `--echo-first` | 本地回放 | 第一次成功发完回声后切到 Codex，包括在服务有效期内重新按键建立的新连接 |
| `--codex` | Codex 问答 | Codex 问答 |

- 仅限可信且隔离的局域网。配置和设备侧音频使用明文 HTTP、WS。随机地址与令牌不是生产设备授权机制。单次运行只接收一台指定板型和版本的设备，同时只允许一个连接。服务 60 分钟后关闭。设备的本地配置会保留。
- M2 会消耗服务用量。人声段发往豆包 ASR，转写与最近最多四轮已发完的问答发往独立的 Codex CLI，答案发往豆包 TTS。只用虚构测试内容，避免谈及私密信息。联调工具不写入录音、原文和回答文件，设备屏幕只显示阶段。第三方服务各有自己的数据处理规则。
- 每次问答在空临时目录使用已登录的 Codex，默认 `gpt-6-luna`、低推理强度、只读沙箱、临时会话，禁用联网搜索、应用、插件、子代理、Shell 和电脑控制等功能。不复用研发对话，语音无法批准操作。设备断线后会话上下文清空。详见 [Codex 非交互运行](https://developers.openai.com/codex/noninteractive/)。
- 已验证的 M0 约束为 ESP32-S3、`bread-compact-wifi`、固件 1.9.4、WebSocket v1。设备输入是 16 kHz 单声道 Opus，输出是 24 kHz 单声道 Opus。使用协商的帧长定时发包。设备协议参考 [小智 v1.9.4 收发与状态切换](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/application.cc#L365-L424) 和 [监听、打断消息](https://github.com/78/xiaozhi-esp32/blob/v1.9.4/main/protocols/protocol.cc#L38-L67)。

## 在硬件工作树启动

先核对 `git branch --show-current` 为 `codex/team/hardware`。需要项目指定的 Node 24、桌面工作区的 ws 依赖、已安装正式版的 Python 3.11 和 Silero 模型、系统 libopus。使用正式版运行时期间不要替换安装包。M2 还需要已登录的 Codex CLI、可用模型和语音凭据。联调机使用 Codex CLI 0.180.0-alpha.5.1。用 `codex login status` 核实本机状态。通过已有环境变量 `OPENNOVA_SECRETS_FILE` 指定本机忽略的配置文件，或使用项目已有的 `DOUBAO_ASR_API_KEY` 和 `DOUBAO_TTS_API_KEY`。配置文件中的 `doubao.tts_api_key` 可回落到 `doubao.api_key`。不要把凭据放到命令参数或版本库中。

若设备已经保存 M0 地址且 Mac 私网 IP 未变，在当前进程环境中提供 `OPENNOVA_M0_RESUME`（原 M0 临时网址）。未提供时工具生成新地址，需按 M0 说明在手机配网页填写。然后在已确认的可信私网启动联调，示例使用 en0。

```sh
node tools/voice/xiaozhi-voice.mjs --candidate "$(ipconfig getifaddr en0)" --echo-first
```

1. 出现就绪提示后，确认设备空闲、未升级，单独短按一次 RST 让设备取回新的令牌。不要按 BOOT。等到 `ota` 和待机。仅重新打开对话时不用再次重启。
2. 单击右侧最下面的黑色对话键，等屏幕显示聆听，说一句短语。应先听到自己的声音。若只做 M1，请选择 `--echo`。
3. 对于 `--echo-first`，等屏幕回到聆听，再说一句带虚构代号的请求。等答复播完，在同一次连接中追问代号。以真人听到的内容为验收依据。不要在思考和播放时抢说下一句。
4. 播报时短按对话键检查打断，观察 `aborted` 后是否能重新发言。聆听时短按对话键结束。约 35 秒无人声也会断开。待机后再次按键可重连。单次收音上限约 20 秒。Ctrl+C 关闭服务，若要回到原云端，另按 M0 恢复步骤操作。

## 判断故障

| 事件 | 处理 |
| --- | --- |
| 无 `ota` 或无 `listen-confirmed` | 检查私网地址、端口、防火墙、是否重取配置，参照 M0 区分配置访问和有效握手 |
| 有 `listening` 无 `speech` | 检查按键、距离、麦克风和环境噪声。静音不会发起模型请求 |
| `asr-failed`、`codex-failed` 或 `tts-failed` | 分别核对语音识别、CLI 登录与模型可用性或合成服务。屏幕提示后等设备回到聆听再试 |
| `sent-frames`、`echoed` 或 `answered` | 表示已发包，仍需机主确认扬声器有声、清晰、未截尾和回答正确 |
| `disconnected` | 清空当前上下文。服务尚未过期时重新按键，否则重启服务并重取令牌 |

离线回归用 `node --test tools/voice/tests/xiaozhi-probe.test.mjs` 及 `python3.11 -I -B scripts/test-python.py tools/voice/tests/test_xiaozhi_voice.py <临时报告路径>`。回环测试不连接真实设备或在线服务。

## 2026-12-29 联调记录

### 自动测试与模拟设备

- Node 24 执行 `node --test tools/voice/tests/*.test.mjs services/bot/tests/voice-view.test.mjs`，65 项通过。并发执行时既有的模拟浏览器启动用例曾在两秒内未取得临时回执，随后串行及原并发命令均通过。小智专项 11 项，包括凭证、协议、单连接、第二轮首包、实时模式、断开重连和工作进程错误。
- Python 3.11 执行 `python3.11 -I -B scripts/test-python.py tools/voice/tests <临时报告路径>`，207 项通过。小智专项 8 项，覆盖静音、语音切分、回声转问答、取消、失败恢复、子进程隔离和回复完整性。本机 libopus 1.5.2 对 10、20、40、60 ms 帧长均完成回环。
- 手动服务验证使用回环地址模拟设备，用合成短句作为临时输入，真实调用豆包和 Codex。M1 发回 52 帧。M2 使用同一连接，识别约 1.37 秒，模型约 16.10 秒，合成约 0.65 秒，发回 27 帧。对返回的 Opus 解码并再次识别，得到正确的算术答案。单次计时只用作定位等待阶段，不作为性能承诺。

### 真机待验

正式版 26.1229.104 完成安装后，Mac 沿用 M0 地址启动了独立联调服务。主机自检与配置入口 GET 均正常，USB 串口可见设备待机心跳。提交前尚未收到本轮设备重新取配置的请求。M0 真机握手和上述模拟音频都不能替代以下验收。

- 设备重新取配置后，确认黑色对话键发起握手，听到回放，核对清晰度和句尾。
- 连续两轮询问虚构代号，由机主确认回答和上下文。实测播报中按键打断，核对恢复聆听和无旧音频残留。
- 检查板上音量键、待机后重连、异常断网恢复。网络生产授权、撤权以及 OpenNova 手机控制另行联调。
