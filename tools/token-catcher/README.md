# TokenCatcher

一个 12KB 的 WebView 壳，用来**自动获取云盘令牌**并写入代理的 `config.json`。

## 为什么需要它

云盘的 AI 接口要 `Authorization: Basic base64("pc:手机号:令牌")`。这个令牌只在**登录响应**里出现一次，
网页版没有 AI 助手，抓不到；手动 F12 复制又要每两三周重复一次。

TokenCatcher 直接加载网页版登录页，注入钩子截获登录响应里的 `token`，连同手机号一起
POST 给本机的代理 `/setup`，代理自动拼成 `Basic` 串并写回配置。

## 用法

1. 从 [Releases](https://github.com/lzp665/mc-loud-proxy/releases) 下载 `TokenCatcher.apk`（由 GitHub Actions 构建，debug 签名）
2. 打开，等页面加载
3. 手机号 + 验证码登录
4. 看到「令牌已写入代理 ✓」即成功

推送地址写死 `http://127.0.0.1:8787/setup`，所以代理必须跑在同一台手机上。

## 它做了什么

| 环节 | 实现 |
|---|---|
| 进网页版 | 伪装桌面 Chrome UA（手机 UA 会被强制跳「下载 App」） |
| 截令牌 | hook `JSON.parse`，扫登录响应里的 `token` / `authToken` |
| 截请求头 | hook `fetch` / `XMLHttpRequest.setRequestHeader`，取 `Authorization` |
| 取手机号 | 读登录页 `input` 里的 `1[3-9]\d{9}`，存 localStorage 复用 |
| 精简界面 | 检测到 `.login-box` 后加 `.mc-clean`，用 `visibility` 隐藏其余元素 |
| 推送 | `POST /setup`，只推像令牌的值，失败静默，成功才提示 |

## 自己构建

GitHub Actions 会自动构建（workflow `Build TokenCatcher`），产物上传为 `TokenCatcher-apk` artifact；Release 里的 `TokenCatcher.apk` 也来自该流程。

Termux 里：

```bash
pkg install aapt apksigner dx zipalign openjdk-17
cd tools/token-catcher
bash build.sh
```

`build.sh` 会优先使用 Android SDK 的 `android.jar`（没有则下载兼容 jar），并使用仓库内的 `debug.keystore` 固定 debug 签名（没有则自动生成），输出 `TokenCatcher.apk`。

## 注意

- debug 签名，安装需允许「未知来源」
- 仓库内的 `debug.keystore` 仅用于 debug 签名（口令 `android`），不是正式发布密钥
- 旧版仓库里提交的 `TokenCatcher.apk` 使用的是另一把已丢失的 debug 密钥；如已安装旧版，安装新构建的 APK 前需先卸载
- 令牌等同于账号凭据，APK 只往本机 127.0.0.1 发，不要改成本机以外的地址
- 网页版登录会顶掉旧令牌（同账号会话互踢），所以**取令牌就用这个 App 登录**
