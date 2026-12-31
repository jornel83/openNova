# OpenNova Beta 26.1230.109 的 ChatGPT 授权与离线验收

好友版沿用 `local.opennova.friends-beta`、独立钥匙串服务和 `~/Library/Application Support/OpenNova Beta`。在「设置 → 模型」编辑 ChatGPT，点「使用 ChatGPT 账号授权」并打开授权页。本人在浏览器确认共享后，还需将 ChatGPT 设为默认，才能用于对话、策划和视觉分析。授权可取消、重新发起或切换账号。若 14555 回调端口冲突，先结束其他登录流程，再发起新授权。详见[随包说明](../../packaging/macos/好友内测说明.txt)。

首次打开、旧版占位默认值和移除当前默认 API 提供商均显示未选择模型。授权不会覆盖已有 API Key，也不会改变 Spark 受邀身份。仅用邀请码即可快速创作图片、视频和音乐。机主发码、SSH、私网直连、电脑控制、语音和源码升级仍然关闭。

## 在临时环境中复核

从已核对的工作树启动一个临时 Shell，将 `CANDIDATE_PAYLOAD` 指向已签名的 26.1230.109 正式版候选暂存目录 `stage.noindex/OpenNova.payload`。以下检查使用候选包自带的运行时，仅读取候选包。组装步骤会刷新当前工位的 Beta 暂存目录，不生成 DMG。复核已签名的 Beta 暂存目录或只读挂载的应用时，可跳过组装步骤并将 `app` 改为该目录的绝对路径。

```sh
set -eu
umask 077
export HOME="$(mktemp -d /private/tmp/nova-beta-XXXXXX)"
export TMPDIR="$HOME"
env -i HOME="$HOME" TMPDIR="$HOME" PATH="$PATH" \
  OPENNOVA_TEST_CANDIDATE_PAYLOAD="$CANDIDATE_PAYLOAD" \
  python3.11 -I -B scripts/macos/tests/test_friends_beta.py -v
env -i HOME="$HOME" TMPDIR="$HOME" PATH="$PATH" \
  python3.11 -I -B scripts/macos/friends_beta.py --candidate "$CANDIDATE_PAYLOAD" --phase assemble
app="$PWD/output/macos/friends-beta-chatgpt/stage.noindex/OpenNova.payload"
node="$app/Contents/Resources/runtime/bin/node"
codesign --verify --deep --strict -R '=identifier "local.opennova.friends-beta"' "$app"
env -i HOME="$HOME" TMPDIR="$HOME" PATH=/usr/bin:/bin \
  "$node" scripts/macos/check_friends_beta_siwc.mjs "$app"
env -i HOME="$HOME" TMPDIR="$HOME" PATH=/usr/bin:/bin OPENNOVA_TEST_BETA_PAYLOAD="$app" \
  "$node" --test services/bot/tests/friends-beta-models.test.mjs
env -i HOME="$HOME" TMPDIR="$HOME" PATH=/usr/bin:/bin \
  "$node" scripts/macos/check_friends_beta.mjs "$app" --isolated-host
```

- SDK 检查比对构建清单、8 个编译模块、修改声明和 6 个运行依赖的加载路径及许可文件。使用模拟加密接口读取空账号，不调用系统钥匙串、不打开浏览器。账号测试将模拟服务接到包内对话和读图路径，核对用户明确选择后才调用、切走后拒绝旧的 ChatGPT 读图请求。
- `--isolated-host` 用随机回环端口单独启动两次包内宿主，检查工作台、未登录状态、拒绝机主请求和临时项目保留。只有 19960 和 19961 均空闲时才去掉该参数复核原生控制器的固定端口启动。两种方式都使用临时 HOME，不兑换邀请码。不要为测试退出其他实例。
- 模拟授权回调与冲突的测试在 `services/agent/tests/model-oauth.test.mjs`。它使用工作树编译的 SIWC 和模拟发现服务，无需可用的 ChatGPT 账号。实际浏览器授权、真实额度与服务响应、分发包验收需单独记录。

## 交付辨识

新版 `release.json` 带 `chatgptOAuth: true`，包内 `packaging/macos/friends-beta.json` 为版本 2。由研发总管验收合并后从主工程构建，预期文件为 `output/macos/friends-beta-chatgpt/release/OpenNova-Beta-26.1230.109-ChatGPT-mac-arm64.dmg`。请单独核对新包摘要和随包说明。旧版 `output/macos/friends-beta/release/` 与新目录分开保留。
