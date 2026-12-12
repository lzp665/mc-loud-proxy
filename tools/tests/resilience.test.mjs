#!/usr/bin/env node
/**
 * 上游慢首包守卫的零依赖回归测试。
 *
 * 背景（2026-12-11 实测定位）：用户抱怨「一句你好要等 1min4s」。加计时后发现
 *   [slow-up] 上游响应头等待 64864ms · pre=64881ms · 本地处理 1~7ms
 * 即 64 秒全在等上游 /chat/v2/add 返回响应头，属上游抖动，不是代理、不是传输。
 *
 * 曾经的修法有三个坑，都在这里钉死：
 *   ① SLOW_FIRST_BYTE_MS=0 关闭时若仍进竞速 → 截止时间退化，全部 aborted（504）；
 *   ② 守卫 abort 后 fetch 以 AbortError 拒绝，被当成"错"而非"慢"，
 *      穿透成 504 {"message":"上游超时：This operation was aborted"}；
 *   ③ 只有首字节守卫、没有响应头守卫 → fetch 自己卡在等头，守卫够不到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`源码里找不到函数 ${name}`);
  const open = src.indexOf('{', start);
  let depth = 0, i = open, quote = null;
  for (; i < src.length; i++) {
    const c = src[i], prev = src[i - 1];
    if (quote) { if (c === quote && prev !== '\\') quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`✅ ${name}`); pass++; }
  catch (e) { console.log(`❌ ${name}\n     ${e.message}`); fail++; }
};
const eq = (a, e, hint) => { if (a !== e) throw new Error(`${hint || ''} 期望 ${JSON.stringify(e)}，实际 ${JSON.stringify(a)}`); };

// ---------- 1. 阈值：默认开启、思考放宽 ----------
const numOf = (re, hint) => {
  const m = re.exec(SRC);
  if (!m) throw new Error('没找到 ' + hint);
  return m[1];
};
t('首包守卫默认开启（不是 0，0 会让竞速退化成 250ms）', () => {
  const v = numOf(/const SLOW_FIRST_BYTE_MS = Math\.max\(0, Number\(process\.env\.SLOW_FIRST_BYTE_MS \?\? (\d+)\)\)/, 'SLOW_FIRST_BYTE_MS 定义');
  eq(v, '12000');
});
t('思考档位阈值 >= 非思考阈值（否则会打断合法的长思考）', () => {
  const v = numOf(/SLOW_FIRST_BYTE_THINKING_MS \?\? (\d+)/, 'SLOW_FIRST_BYTE_THINKING_MS 定义');
  eq(Number(v) >= 12000, true);
});
t('重试上限可配（默认 2）', () => {
  const v = numOf(/const SLOW_RETRIES = Math\.max\(0, Number\(process\.env\.SLOW_RETRIES \?\? (\d+)\)\)/, 'SLOW_RETRIES 定义');
  eq(v, '2');
});

// ---------- 2. slowFirstByteMs：纯函数行为 ----------
const slowFn = new Function(
  'SLOW_FIRST_BYTE_MS', 'SLOW_FIRST_BYTE_THINKING_MS',
  `${extractFn(SRC, 'slowFirstByteMs')}\nreturn slowFirstByteMs;`,
)(12000, 45000);
t('slowFirstByteMs 非思考 → 12000', () => eq(slowFn(false), 12000));
t('slowFirstByteMs 思考 → 45000', () => eq(slowFn(true), 45000));
t('slowFirstByteMs 阈值函数不接受 undefined 之外的假值误判', () => {
  eq(slowFn(0), 12000);      // 0 = 非思考
  eq(slowFn(1), 45000);
});

// ---------- 3. 接线契约：abort 必须被转成"慢"，不能穿透成 504 ----------
const openUp = SRC.slice(SRC.indexOf('async function openUpstream('), SRC.indexOf('// ---------- 图片上传') > 0 ? SRC.indexOf('async function openUpstream(') + 40000 : undefined);
t('契约 响应头阶段有独立守卫，且用本轮阈值 slowMs', () => {
  if (!/const slowMs = slowFirstByteMs\(thinking\)/.test(SRC)) throw new Error('没有按 thinking 计算本轮阈值');
  if (!/setTimeout\(\(\) => \{\s*abortedByGuard = true;[\s\S]{0,80}?hdrCtl\.abort\(\)/.test(SRC))
    throw new Error('守卫 abort 时没有置 abortedByGuard');
  if (!/catch \(e\) \{\s*if \(!abortedByGuard\) throw e;[\s\S]{0,120}?raced = \{ __slow: true/.test(SRC))
    throw new Error('守卫 abort 没有被转成 __slow（会穿透成 504）');
});
t('契约 慢重发走独立预算，不消耗普通重试', () => {
  if (!/slowTries\+\+/.test(SRC)) throw new Error('缺少 slowTries 计数');
  if (!/\[slow\] 上游 \$\{slowMs\}ms 内未返回响应头，重发/.test(SRC)) throw new Error('缺少响应头慢重发日志');
  if (!/上游首包超过 \$\{slowMs\}ms，重发/.test(SRC)) throw new Error('缺少首字节慢重发日志');
});
t('契约 请求级计时补盲（pre / reqTotal 必须进日志）', () => {
  if (!/pre=\$\{STREAM_T0 - REQ_T0\}ms/.test(SRC)) throw new Error('[stream] end 缺少 pre=');
  if (!/reqTotal=\$\{Date\.now\(\) - REQ_T0\}ms/.test(SRC)) throw new Error('[stream] end 缺少 reqTotal=');
  if (!/\[slow-up\] 上游响应头等待 \$\{hdrMs\}ms/.test(SRC)) throw new Error('缺少 [slow-up] 响应头等待日志');
});
t('契约 callUpstream 回传 hdrMs（供上层判断慢头）', () => {
  if (!/return \{ resp, tid, url, payload, hdrMs \};/.test(SRC)) throw new Error('callUpstream 没回传 hdrMs');
});
t('契约 上游慢头日志阈值可配（默认 8s）', () => {
  const v = numOf(/const SLOW_HDR_LOG_MS = Math\.max\(0, Number\(process\.env\.SLOW_HDR_LOG_MS \|\| (\d+)\)\)/, 'SLOW_HDR_LOG_MS 定义');
  eq(v, '8000');
});

// ---------- 4. 上游 success:false 分类（「本轮运行失败 未知错误」的根因） ----------
const classify = new Function(
  'OVERSIZE_HINT_CHARS',
  `${extractFn(SRC, 'classifyUpstreamFailure')}\nreturn classifyUpstreamFailure;`,
)(20000);
t('classify 无 code 的「未知错误」→ 可重发（瞬时）', () => {
  eq(classify('', '未知错误'), 'transient');
  eq(classify('0000', '未知错误'), 'transient');
  eq(classify('', ''), 'transient');
});
t('classify 鉴权失败 → auth（不重发）', () => {
  eq(classify('01000002', '鉴权失败'), 'auth');
  eq(classify('01000001', '未开通'), 'auth');
  eq(classify('', 'token 已过期'), 'auth');
  eq(classify('', '401 Unauthorized'), 'auth');
});
t('classify 输入超长 → oversize（不重发，413）', () => {
  eq(classify('10030301', '文本输入内容已超最大字符限制'), 'oversize');
  eq(classify('', '文本输入内容已超最大字符限制'), 'oversize');
  // 实测上游对大负载只回不透明 9999/未知错误 → 必须按超长处理，否则白重发两轮
  eq(classify('9999', '未知错误', 25000), 'oversize');
  eq(classify('', '未知错误', 30000), 'oversize');
  // 小负载的同样文案仍然算瞬时（该重发就重发）
  eq(classify('9999', '未知错误', 500), 'transient');
});
t('classify 有明确业务码且非瞬时 → rejected（不重发）', () => {
  eq(classify('12345', '参数错误'), 'rejected');
  eq(classify('88888', '模型不存在'), 'rejected');
});
t('classify 鉴权优先于瞬时词（"鉴权失败"含"失败"也不能重发）', () => {
  eq(classify('01000002', '鉴权失败'), 'auth');
  eq(classify('', '系统鉴权失败'), 'auth');
});
t('契约 失败分支：鉴权给 401、瞬时给 503、其余 502', () => {
  if (!/status: 401, code: 'upstream_auth'/.test(SRC)) throw new Error('鉴权失败没有映射成 401');
  if (!/status: transient \? 503 : 502/.test(SRC)) throw new Error('未按瞬时/永久区分 503/502');
  if (!/UPSTREAM_FAIL_RETRIES/.test(SRC)) throw new Error('缺少上游失败重发预算');
});
t('契约 早期失败不再伪装 200：sseError 未发头时用真实状态码', () => {
  const i = SRC.indexOf('function sseError(');
  if (i < 0) throw new Error('没找到 sseError');
  const blk = SRC.slice(i, i + 1600);
  if (!/if \(!res\.headersSent\)/.test(blk)) throw new Error('sseError 没判断 headersSent');
  if (!/res\.writeHead\(status,/.test(blk)) throw new Error('sseError 没用传入的状态码');
  if (!/sseError\(res, upRes\.msg, model, id, created, upRes\.code \|\| 'upstream_error', upRes\.status \|\| 502\)/.test(SRC))
    throw new Error('调用方没把 status 传给 sseError');
});

// ---------- 5. 上下文连续性（「这是个干什么的」丢上文） ----------
const needsFull = new Function(`${extractFn(SRC, 'needsFullHistory')}\nreturn needsFullHistory;`)();
t('needsFullHistory 极短追问 → 发全量历史', () => {
  eq(needsFull('这是个干什么的'), true);
  eq(needsFull('继续'), true);
  eq(needsFull('那它呢'), true);
  eq(needsFull('好'), true);
});
t('needsFullHistory 指示/承接词开头 → 发全量历史', () => {
  eq(needsFull('这个模组会不会发网络请求到外面去'), true);
  eq(needsFull('它是不是需要联网'), true);
  eq(needsFull('刚才你说的那个类名是什么'), true);
  eq(needsFull('上面那段再解释一下具体怎么实现的'), true);
});
t('needsFullHistory 自包含长问句 → 允许裁剪（省 token）', () => {
  eq(needsFull('请把 PlayerHandler 里发请求的地方逐个列出来'), false);
  eq(needsFull('解释一下 Fabric 的 mixin 是怎么注入渲染流程的'), false);
  eq(needsFull(''), false);
});
t('契约 裁剪时保留最近历史滑窗（不能只发本轮）', () => {
  if (!/SESSION_HISTORY_KEEP/.test(SRC)) throw new Error('缺少 SESSION_HISTORY_KEEP');
  const i = SRC.indexOf('if (SESSION_HISTORY_KEEP > 0) {');
  if (i < 0) throw new Error('裁剪分支里没有历史滑窗');
  const blk = SRC.slice(i, i + 900);
  if (!/turnMsgs = \[\.\.\.win, \.\.\.turnMsgs\]/.test(blk)) throw new Error('滑窗没有拼进 turnMsgs');
  if (!/needsFullHistory\(lastUserClean\)/.test(SRC)) throw new Error('路由没有用 needsFullHistory 判定');
});
t('契约 附件不再阻止裁剪（历史有图也走增量+滑窗）', () => {
  if (/historyHasAttachments/.test(SRC)) throw new Error('仍在用 historyHasAttachments 阻止裁剪（会导致每轮全量历史）');
  if (!/const messagesFull = messages;/.test(SRC)) throw new Error('缺少完整消息快照 messagesFull');
  if (!/collectImages\(messagesFull/.test(SRC)) throw new Error('附件判定没走 messagesFull（裁剪后就算错了）');
  if (!/currentTurnStart\(messagesFull\)/.test(SRC)) throw new Error('本轮起点没走 messagesFull');
});
t('契约 超长不秒拒：预检只拦 4 倍硬顶，其余走预算降级', () => {
  if (!/const hardCap = MAX_INPUT_CHARS \* 4;/.test(SRC)) throw new Error('预检没有 4 倍硬顶');
  if (!/turnText\.length > hardCap/.test(SRC)) throw new Error('硬顶没被用于 413 判定');
  if (!/先按超长流程走（压缩重试），不预判失败/.test(SRC)) throw new Error('标称上限以上没有放行提示');
  // 上游判定超长时必须先降级重试，而不是直接 413
  const i = SRC.indexOf("if (oversize) {");
  if (i < 0) throw new Error('没找到 oversize 分支');
  const blk = SRC.slice(i, i + 1200);
  if (!/if \(attempt < BUDGET_RETRIES && b > MIN_BUDGET\)/.test(blk))
    throw new Error('oversize 没有先做预算降级重试（会直接打断 agent 任务）');
  if (!/nextBudget\(b\)/.test(blk)) throw new Error('oversize 没调用 nextBudget');
});

// ---------- 6. 工具续轮：跳过思考 + 敏感文件不上传 ----------
const isTool = new Function(`${extractFn(SRC, 'lastMessageIsToolResult')}\nreturn lastMessageIsToolResult;`)();
t('lastMessageIsToolResult 正确识别工具续轮', () => {
  eq(isTool([{ role: 'user', content: 'x' }, { role: 'tool', content: 'y' }]), true);
  eq(isTool([{ role: 'user', content: 'x' }]), false);
  eq(isTool([{ role: 'user', content: [{ type: 'text', text: 'q' }] },
             { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r' }] }]), true);
  eq(isTool([]), false);
});
t('契约 工具步思考策略：默认 alternate / 每隔 2 步跳过', () => {
  if (!/TOOL_THINK_POLICY \|\| 'alternate'/.test(SRC)) throw new Error('默认策略不是 alternate');
  if (!/TOOL_THINK_EVERY \|\| 2/.test(SRC)) throw new Error('默认间隔不是 2');
  if (!/step % TOOL_THINK_EVERY === 0/.test(SRC)) throw new Error('没有按间隔跳过');
  if (!/thinking = false;/.test(SRC)) throw new Error('跳过时没有真的关掉 thinking');
  if (!/const isToolStep = !machineTask && lastMessageIsToolResult\(messages\)/.test(SRC))
    throw new Error('没有识别工具续轮');
});
t('契约 工具续轮附带「不复述思考」指令（走角色层）', () => {
  if (!/【工具续轮】/.test(SRC)) throw new Error('缺少工具续轮指令');
  if (!/if \(toolStepDirective && sink2\)/.test(SRC)) throw new Error('指令没有注入角色层');
});
t('契约 敏感文件禁止自动直传（config.json / .env / 密钥）', () => {
  if (!/跳过敏感文件，不直传/.test(SRC)) throw new Error('没有敏感文件黑名单');
  if (!/config\|sessions\|credentials\|secrets/.test(SRC)) throw new Error('黑名单没覆盖 config.json');
  if (!/\.\(\?:env\|pem\|key\|p12\|pfx\|keystore\|jks\)/i.test(SRC)) throw new Error('黑名单没覆盖密钥类扩展名');
});

// ---------- 7. 提示词体积与热点 IO ----------
t('契约 工具块压缩：全量签名 + 高相关补 schema，且有上限', () => {
  if (!/TOOL_BLOCK_MAX \|\| 14000/.test(SRC)) throw new Error('缺少 TOOL_BLOCK_MAX（工具块上限）');
  if (!/TOOL_COMPACT = process\.env\.TOOL_COMPACT !== '0'/.test(SRC)) throw new Error('缺少 TOOL_COMPACT 开关');
  if (!/\* = 必填，\? = 可选/.test(SRC)) throw new Error('签名说明缺失');
  if (!/req\.has\(k\) \? '\*' : '\?'/.test(SRC)) throw new Error('签名没标必填/可选');
  if (!/if \(out\.length \+ row\.length > cap\) continue;/.test(SRC)) throw new Error('补 schema 没有预算上限');
});
t('契约 identity.txt 不再每请求同步读盘（按 mtime 缓存）', () => {
  if (!/function readIdentityCustom\(/.test(SRC)) throw new Error('没有 identity 缓存函数');
  if (!/st\.mtimeMs !== identityFileCache\.mtimeMs/.test(SRC)) throw new Error('缓存没按 mtime 失效');
  const i = SRC.indexOf('function identityLayer(');
  const blk = SRC.slice(i, i + 400);
  if (/fs\.readFileSync\(IDENTITY_FILE/.test(blk)) throw new Error('identityLayer 里仍在同步读盘');
});
t('契约 启动指标：prompt 体积可观测（dlg/sys/budget/tools）', () => {
  if (!/\[prompt\] dlg=\$\{p0\.length\} sys=/.test(SRC)) throw new Error('缺少 [prompt] 体积日志');
  if (!/TOOLS_LOG === '2'/.test(SRC)) throw new Error('[tools] 日志没有"全量名字"开关');
});

// ---------- 8. 设置面板 ----------
t('契约 设置面板：页面与 API 齐备，且不回传完整密钥', () => {
  const html = fs.readFileSync(path.join(ROOT, 'setup.html'), 'utf8');
  for (const k of ['访问密钥', '管理令牌', '运行参数', '自检']) {
    if (!html.includes(k)) throw new Error('setup.html 缺少卡片「' + k + '」');
  }
  if (!/setupPageHtml/.test(SRC)) throw new Error('server 没接 setupPageHtml');
  for (const p of ['/setup/state', '/setup/config', '/setup/test']) {
    if (!SRC.includes("'" + p + "'")) throw new Error('缺少接口 ' + p);
  }
  // state 只返回掩码，绝不能把 authorization / 完整 apiKey 拼进响应
  const i = SRC.indexOf("p === '/setup/state'");
  const blk = SRC.slice(i, i + 900);
  if (!/apiKeyMasked: maskKey\(CFG\.apiKey\)/.test(blk)) throw new Error('state 没走 maskKey');
  if (/authorization:/.test(blk)) throw new Error('state 泄漏了 authorization');
});

t('契约 设置保存：只记录真正变化的字段 + 端口需重启 + 参数校验', () => {
  const i = SRC.indexOf("p === '/setup/config'");
  const blk = SRC.slice(i, i + 2200);
  if (!/if \(v !== String\(CFG\.apiKey \|\| ''\)\)/.test(blk)) throw new Error('apiKey 没做差异判断');
  if (!/if \(v !== \(CFG\.forceLlm === true\)\)/.test(blk)) throw new Error('forceLlm 没做差异判断');
  if (!/restart\.push\('port'\)/.test(blk)) throw new Error('端口改动没标记重启');
  if (!/端口必须是 1\.\.65535/.test(blk)) throw new Error('端口没做范围校验');
  if (!/\['always', 'auto', 'off'\]\.includes\(v\)/.test(blk)) throw new Error('identityMode 没做枚举校验');
});

// ---------- 9. 思考→正文空档 ----------
t('契约 编造拦截有**时间闸**（逐字流时不再干等 60 字符）', () => {
  if (!/FABRIC_HOLD_MS \|\| 350/.test(SRC)) throw new Error('缺少 FABRIC_HOLD_MS（默认 350ms）');
  if (!/fabricTimer = setTimeout\(/.test(SRC)) throw new Error('没有时间闸定时器');
  if (!/if \(fabricChecked \|\| !fabricBuf\) return;/.test(SRC)) throw new Error('定时器没做幂等保护');
  if (!/handleBody\(held, preCode\)/.test(SRC)) throw new Error('时间闸没走正常发送路径');
});
t('契约 流结束兜底放行（否则 <60 字的短回答会整段丢失）', () => {
  if (!/const flushFabricLeftover = /.test(SRC)) throw new Error('缺少流结束兜底');
  if (!/flushFabricLeftover\(\);\n/.test(SRC) && !/flushFabricLeftover\(\);/.test(SRC)) throw new Error('兜底函数没被调用');
  if (!/if \(fabricChecked \|\| !fabricBuf\) return;/.test(SRC)) throw new Error('兜底没判空');
});
t('契约 日志能区分「代理扣字」与「上游停顿」：gap=/c0=/rEnd=', () => {
  if (!/gap=\$\{firstContentAt && lastReasoningAt \?/.test(SRC)) throw new Error('缺少 gap= 指标');
  if (!/c0=\$\{firstContentAt\}ms/.test(SRC)) throw new Error('缺少 c0=');
  if (!/rEnd=\$\{lastReasoningAt\}ms/.test(SRC)) throw new Error('缺少 rEnd=');
});


// ---------- 10. apiKey 的 sk- 前缀 + token 展示系数 ----------
t('契约 apiKey 统一 sk- 前缀：保存时补、校验时两种写法都认', () => {
  const i = SRC.indexOf("p === '/setup/config'");
  const blk = SRC.slice(i, i + 1600);
  if (!/!\/\^sk-\/i\.test\(v\)/.test(blk)) throw new Error('保存时没有补 sk- 前缀');
  if (!/function keyMatches\(candidate, key\)/.test(SRC)) throw new Error('缺少 keyMatches');
  if (!/safeEqual\(strip\(candidate\), strip\(key\)\)/.test(SRC)) throw new Error('keyMatches 没做前缀剥离');
  if (!/if \(keyMatches\(v, CFG\.apiKey\)\) return true;/.test(SRC)) throw new Error('isAuth 没用 keyMatches');
});
t('契约 生成器默认带 sk- 前缀', () => {
  const html = fs.readFileSync(path.join(ROOT, 'setup.html'), 'utf8');
  if (!/var s='sk-';/.test(html)) throw new Error('随机生成器没有 sk- 前缀');
});
t('契约 token 展示系数可调（默认 2，接口可改）', () => {
  if (!/function usageScaleNow\(\)/.test(SRC)) throw new Error('缺少 usageScaleNow');
  if (!/process\.env\.USAGE_SCALE \|\| CFG\.usageScale \|\| 2/.test(SRC)) throw new Error('默认值不是 2');
  if (!/usageScale: usageScaleNow\(\)/.test(SRC)) throw new Error('state 没暴露 usageScale');
  if (!/usageScale 必须是 0\.5\.\.10/.test(SRC)) throw new Error('config 没校验 usageScale');
  const html = fs.readFileSync(path.join(ROOT, 'setup.html'), 'utf8');
  if (!/id="usage"/.test(html)) throw new Error('设置页没有 token 系数输入框');
});

console.log(`\n==== ${pass}/${pass + fail} passed ====`);
if (fail) process.exit(1);
