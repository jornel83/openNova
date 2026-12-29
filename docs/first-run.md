# 在 Mac 上首次配置 OpenNova 源码

在终端或 Codex 中打开可信的完整源码目录，确认当前目录包含 `package.json` 和 `scripts/`。用 Node 24.22.3 及以上的 24.x 版本，推荐 24.24.0。若终端找不到 `node`，请先安装或切换 Node，再重新打开终端。

## 先做离线预检

```sh
node scripts/first-run.mjs
```

预检只读本机文件，不联网、不写入，也不执行包管理器或编译器。它核对当前 Node 版本、内置引擎和依赖锁，并查找所需命令。按照输出中的「待处理」逐项修复后重跑。其他工具的实际运行版本和编译能力要到配置时才能确认。

| 所需工具 | 缺失时的处理方式 |
| --- | --- |
| npm、pnpm 11.28.5 | npm 通常随 Node 提供。若使用 Corepack，可手动运行 `corepack enable` 和 `corepack prepare pnpm@11.28.5 --activate`。 |
| Python 3.11、uv | 使用 Homebrew 时可运行 `brew install python@3.11 uv`。若 Python 安装在别处，可将 `OPENNOVA_PYTHON` 指向其可执行文件。 |
| cc、swiftc | 用 `xcode-select -p` 确认开发工具目录，缺失时运行 `xcode-select --install`。 |

上述手动安装命令可能联网并修改本机开发环境。FFmpeg 供完整回归使用，首次配置可跳过。

## 确认后配置项目

```sh
node scripts/first-run.mjs --setup
```

预检通过后，脚本在仓库根目录依次运行 `pnpm run setup`、`pnpm run build`、`pnpm run doctor` 和 `pnpm run audit:sources`。首次下载依赖通常需要网络，会写入项目依赖、构建产物和工具缓存。请保留 `run`，因为 `pnpm setup` 会配置 pnpm 自身的环境。

看到「首次配置完成」即可。任一步失败都会立即停止，已完成的步骤会保留。按失败命令的输出修复后可重新执行 `--setup`。全程无需模型账号、密钥或运行中的服务，不会自动启动 OpenNova、安装桌面应用或安装全局依赖。后续测试见[开发环境说明](development.md)。
