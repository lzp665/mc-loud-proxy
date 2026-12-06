# Windows 端 Agent 交接手册（mc-loud-proxy）

> ⚠️ **本文件会随仓库公开，禁止写入任何凭据**（密码 / token / PAT / 密钥）。
> 需要凭据时向用户索取，或从本机环境变量读取。2026-12-07 曾因写入 SSH 密码与 DSH token 造成泄露。

> 用途：压缩/换会话后靠这份文件接续。最后更新 2026-12-07 00:05。

## 坐标

- 源码仓库：`E:\DSH-Workspace\mc-loud-proxy-src`
- 部署目录：`C:\Users\Liao\mc-loud-proxy`（`start.ps1 stop|status`，启动走桌面「移动云AI代理」→ `start-hidden.vbs`）
- 代理监听：`0.0.0.0:8787`；health：`http://127.0.0.1:8787/health`
- 手机端 DSH：Termux `dsh web` → `127.0.0.1:20261`；SSH `u0_a284@192.168.1.9 -p 8022`

## 怎么把结论推给手机端 lead

1. 建隧道：`ssh -N -L 20261:127.0.0.1:20261 -p 8022 u0_a284@192.168.1.9`
   （密码由用户口头提供，**不要写进任何文档**；用完删掉 `C:\Users\Liao\dsh-lan\askpass.bat`）
2. 换 cookie：`GET http://127.0.0.1:20261/?token=<DSH_TOKEN>`（token 向用户索取，**不要写进任何文档**）
   → 303，取 `Set-Cookie` 里 `dsh-auth-xxxx=v1.…` 整段。token 不能放请求头（401）。
3. POST `http://127.0.0.1:20261/api/session/prompt`，body：

```json
{"type":"client-request","rpcId":"<uuid>","method":"session/prompt",
 "payload":{"args":{"request":{
   "requestId":"<uuid>",
   "sessionId":"session-3db0b724-eab5-4a27-8ef6-cdbc3cb7f198",
   "mode":"steer",
   "content":[{"type":"text","text":"…"}],
   "clientTimeZone":"Asia/Shanghai"}}}}
```

要点：顶层 `type:"client-request"`；`mode` 只认 `steer`；正文开头注明「Windows 端 Agent 推送，非用户本人」。

## 当前议题

**上下文预算 500K**——已定「可追溯 500K」+ 三层结构（权威归档 / 缓存 session / ≤32K 工作集），草案见 `docs/CONTEXT-500K-DRAFT.md`。下次先 review 草案，通过后才改 `SESSION_ARCHIVE`。

## 已知坑（摘要版）

- PowerShell `Set-Content -Encoding UTF8` 写 BOM → Node `JSON.parse` 失败；用 `[IO.File]::WriteAllText` + `UTF8Encoding($false)`。
- `edit` 工具改大文件会清尾随空格 → 用 node 脚本按字节替换，核对 `git diff --stat` vs `git diff -w --stat`。
- 文件是 CRLF 时替换串要转 `\r\n`，否则 0 匹配。
- sha 跨平台比：Windows CRLF 与 LF 数值不同，统一用 LF 或 `git hash-object`。
- DSH 会话 `session.v4.jsonl.zstd` 多帧：按 magic `28 B5 2F FD` 逐帧解压。
- 流式 handler 里用未声明变量（TDZ）会静默切断流 → `Stream ended without finish_reason`。
- 验收按 turn 判，不按 assistant message 数：工具调用步骤天然无 text。
- 归一/替换函数必须非空，测试必须断言非空。
- 工具名匹配要词边界：`memory_search` ≠ 联网；`pwsh` 算 shell。

## 仓库状态

- HEAD `ed49013`，工作区 clean；部署 sha `d4095a54…`（CRLF）与仓库一致。
- 未推：`656319a`、`9fa4f3f`、`ed49013`、`docs` 提交。
- 测试：`node tools/tests/toolmark.test.mjs`（18）+ `node tools/tests/ability.test.mjs`（43）。
