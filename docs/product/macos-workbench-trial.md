# macOS 候选版日常试用与发布检查

## 开始试用

从访达打开 `~/Applications/OpenNova 试用版.app`。看菜单栏的「OpenNova 试用版」，用 ⌘, 打开「设置与诊断」。首次使用是空白工作区。需要真实对话时再自行登录 ChatGPT。试用版不会导入其他通道的账号文件、API 密钥、历史或排队任务。

| 本机通道 | 应用标识 | ~/Library/Application Support 下的目录 | Bot / Web 端口 |
| --- | --- | --- | --- |
| 旧内部版 | `local.opennova.internal` | `OpenNova` | 19560 / 19561 |
| 候选版 | `local.opennova.workbench-candidate` | `OpenNova Workbench Candidate` | 19760 / 19761 |
| 独立试用版 | `local.opennova.workbench-trial` | `OpenNova Workbench Trial` | 19860 / 19861 |

同一通道的副本共享数据，移动或改名无法隔离。两版可能共用系统钥匙串中的加密服务和同一个 DSH Computer Use 辅助程序的系统授权。不要通过重置钥匙串或撤销系统权限来切换版本。手动选取的外部项目、网页和第三方应用仍会产生真实改动。先用副本试用，避免两个版本同时编辑同一项目。

## 建议的前三个工作日

| 时段 | 试用动作 | 通过条件 |
| --- | --- | --- |
| 首日 | 启动双窗，关闭再从「窗口」菜单恢复。用试用目录建立一个小项目，退出再打开 | 项目和历史仍在，旧版内容没有混入。首次启动电脑操作关闭 |
| 次日 | 用测试文件尝试文档或图片任务。暂停、补充说明、重启再继续 | 文件可打开，任务只续跑一次，交付内容与所选项目一致 |
| 第三日 | 有模型额度且明确同意时再试电脑操作。先在练习窗口拒绝一次，再分别批准输入和点击。最后关闭电脑操作 | 拒绝后无写入，批准后仅目标窗口变化一次，两个窗口的状态一致 |

**遇到越权、重复执行、意外调用模型、历史丢失或状态不明，立即暂停试用。** 结果不明的输入或点击先人工检查目标，避免重发。记录构建号、时间、操作、预期与实际结果，不附账号、密钥、未脱敏日志或真实截图。观察期由实际覆盖情况决定，未做的项目保留待验。

## 切回原版

1. 确认试用任务已结束或暂停。用 ⌘Q 退出，关掉窗口仍可能保留服务。
2. 从原位置打开之前的应用，例如 `/Applications/OpenNova.app`。核实它的通道和项目。保留试用目录，试用期间产生的记录不会自动合并到原版。
3. 如需迁移真实历史，先清点待恢复请求、排队任务、自动化和待核对电脑操作。停写后核对应用锁、两个端口和相关进程。按[停机备份规程](../research/opennova-team-recovery.md)显式传入原通道 Bot 目录和端口，独立备份同级 Workspace、配置和外部项目，保护账号材料。验证备份、恢复路径和原版可读性后再切换。勿直接用旧程序打开已升级的数据。

## 本机验证命令

使用已构建的干净独立工作区，按 [macOS 打包说明](../../packaging/macos/README.md)准备依赖。以下命令适用于 Apple Silicon、macOS 15 或更高版本。旧版参数须指向可信且 Harness 修订不同的包。

```sh
node scripts/project.mjs doctor
node scripts/source-audit.mjs
node scripts/test.mjs
node scripts/project.mjs test:bot
node --test packaging/macos/tests/*.test.mjs
python3.11 -B -m unittest discover -s scripts/macos/tests
python3.11 -B scripts/macos/build.py --trial
app="output/macos/workbench-trial/stage/OpenNova.app"
python3.11 -B scripts/macos/check_release.py "$app"
python3.11 -B scripts/macos/smoke.py "$app"
node scripts/verify-harness-migration.mjs \
  "/Applications/OpenNova.app/Contents/Resources/app" "$app/Contents/Resources/app"
```

预检依赖本工作区保留的对应签名产物。整包冒烟使用临时目录和模拟账号。迁移脚本在临时目录创建非空历史并分别恢复 Bot 和 Workspace。三者均不能证明用户的实际历史已经迁移。

## 正式发布前

- [ ] 记录试用反馈，复测修复，确认无未解决的越权、丢数据、重复执行或启动阻塞问题。
- [ ] 复核原工程试用期间的变动，选定正式应用标识、版本号、数据迁移及回退策略。在干净提交上重建并保存构建清单。
- [ ] 建立包含双窗、Computer Use 与正确运行时的正式分发流程。当前默认 DMG 仍是旧内部版。两个工作台通道只生成本机应用，`check_release.py "$app" --release` 应拒绝本地包。
- [ ] 完成应用和嵌套组件的正式签名、辅助程序摘要及授权复核、公证和票据验证。为正式通道增加可独立验证的发布检查，不能通过修改清单或跳过拦截放行。
- [ ] 在干净机器及实际升级副本上验证首次启动、登录、权限引导、升级和回退。记录构建、摘要、已知限制与回滚入口，再决定是否分发。
