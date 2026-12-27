# 本机 OpenNova 工作台

本机开发、测试和升级只用正式版 `--candidate`。试用版保留作历史存档，不用于开发、测试或日常升级。

按[工作台交接说明](docs/product/opennova-workbench-handoff.md#在-macos-工作台核对)验证正式版。自动测试用临时数据和模拟服务，手动验收用独立测试项目和素材副本。升级前核对任务状态，完全退出应用。保留已有生成回执，避免重复提交 Spark。

用 `python3.11 -I -B scripts/macos/install.py --candidate` 升级正式版。替换已有应用且存在 Bot 数据时，安装器会自动备份并校验数据和外部项目。常规升级和验收无需另建快照，打包时不另存历次程序副本。升级成功后只保留最近 1 组已校验的升级数据备份和 1 份程序回滚包。数据迁移仍须按[升级流程](docs/product/macos-workbench-trial.md#本机安装与升级)独立备份。

## 本机 Codex 研发分工

OpenNova 的六个工程师对话分别使用主工程同级的 `openNova-worktrees/<目录>`，分支为 `codex/team/<目录>`。即使对话从主工程启动，先用 `git worktree list` 定位自己的目录，核对 `git rev-parse --show-toplevel` 和 `git branch --show-current`。在对应工作树内完成设计、编码、构建和自测。目录或分支不匹配时，先向研发总管反馈，避免写入主工程或其他工位。

| 对话 | 目录 |
| --- | --- |
| 平台工程师 | `platform` |
| 协作系统工程师 | `collaboration` |
| 系统工程师 | `system` |
| 硬件工程师 | `hardware` |
| 多媒体工程师 | `multimedia` |
| Infra 工程师 | `infra` |

工程师从研发总管确认的集成版本开始工作，保留未交付改动。只提交本次任务涉及的文件，交付分支、起点与提交号、变更范围、自测结果及未验证项。不要把本机凭据、用户素材、生成回执或构建产物加入提交。

研发总管统一验收、合并和发布。使用 `codex/team/integration` 核对并集成各岗位的提交，检查主工程新增的改动后，将验收通过的增量同步到 `codex/workbench`。仅由研发总管按上方流程从主工程打包安装。工程师不自行合并到集成分支、覆盖主工程或升级正式版。
