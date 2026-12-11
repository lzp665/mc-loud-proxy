#!/usr/bin/env node
/**
 * 鉴权 / 会话生命周期的零依赖回归测试（对应 mc_loud_proxy_review.md 的 1.1–1.4、2.1、4.3）。
 *
 * 设计取舍：server.mjs 是单文件、无导出，直接 import 会**启动整个服务**（监听端口 +
 * 打上游）。所以这里不 import，而是从源码里**按函数名提取真实实现**再求值：
 *   · 测的是真代码，不是复制粘贴的副本 —— 实现被改坏，测试一定红；
 *   · 不联网、不起端口、不需要 config.json 里的凭据，CI 里可以直接跑。
 * 另外几条是「接线契约」：断言那些调用点确实换成了安全实现（防回退）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');

/** 从源码里抠出一个具名函数的完整文本（按花括号配对，跳过字符串里的括号）。 */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`源码里找不到函数 ${name}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  let i = open;
  let quote = null;
  for (; i < src.length; i++) {
    const c = src[i];
    const prev = src[i - 1];
    if (quote) {
      if (c === quote && prev !== '\\') quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

const fns = new Function(
  'crypto',
  `${extractFn(SRC, 'isLoopback')}\n${extractFn(SRC, 'safeEqual')}\nreturn { isLoopback, safeEqual };`,
)(crypto);
const { isLoopback, safeEqual } = fns;

// sweepSessions 依赖外层 sessionMap / sessionSeen / SESSION_TTL_MS / console，用参数注入。
const makeSweep = new Function(
  'sessionMap', 'sessionSeen', 'SESSION_TTL_MS', 'console',
  `${extractFn(SRC, 'sweepSessions')}\nreturn sweepSessions;`,
);

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`✅ ${name}`); pass++; }
  catch (e) { console.log(`❌ ${name}\n     ${e.message}`); fail++; }
}
function eq(actual, expect, hint) {
  if (actual !== expect) throw new Error(`${hint || ''} 期望 ${JSON.stringify(expect)}，实际 ${JSON.stringify(actual)}`);
}

// ---------- 1. safeEqual：常量时间比较 ----------
t('safeEqual 相同字符串 → true', () => eq(safeEqual('abc123', 'abc123'), true));
t('safeEqual 不同字符串 → false', () => eq(safeEqual('abc123', 'abc124'), false));
t('safeEqual 空串不做"空==空"放行', () => {
  eq(safeEqual('', ''), false);
  eq(safeEqual('', 'x'), false);
  eq(safeEqual('x', ''), false);
});
t('safeEqual 长度差异不抛异常（sha256 后等长）', () => {
  eq(safeEqual('a', 'a'.repeat(4096)), false);   // timingSafeEqual 遇到不等长会 throw，这里必须不炸
});
t('safeEqual 非字符串入参 → false', () => {
  eq(safeEqual(undefined, 'x'), false);
  eq(safeEqual(null, null), false);
  eq(safeEqual(123, '123'), false);
});
t('safeEqual 含中文/emoji 的等值串 → true', () => {
  eq(safeEqual('密钥-测试🔑', '密钥-测试🔑'), true);
  eq(safeEqual('密钥-测试🔑', '密钥-测试🔓'), false);
});

// ---------- 2. isLoopback：反代头必须否决回环 ----------
const req = (ip, headers = {}) => ({ headers, socket: { remoteAddress: ip } });
t('isLoopback 127.0.0.1 → true', () => eq(isLoopback(req('127.0.0.1')), true));
t('isLoopback ::1 / ::ffff:127.0.0.1 → true', () => {
  eq(isLoopback(req('::1')), true);
  eq(isLoopback(req('::ffff:127.0.0.1')), true);
});
t('isLoopback 局域网地址 → false', () => eq(isLoopback(req('192.168.1.5')), false));
t('isLoopback 带 x-forwarded-for 的回环 → false（反代绕过防线）', () => {
  eq(isLoopback(req('127.0.0.1', { 'x-forwarded-for': '8.8.8.8' })), false);
});
t('isLoopback 带 forwarded / x-real-ip → false', () => {
  eq(isLoopback(req('127.0.0.1', { forwarded: 'for=8.8.8.8' })), false);
  eq(isLoopback(req('127.0.0.1', { 'x-real-ip': '8.8.8.8' })), false);
});
t('isLoopback 缺 socket / 缺 headers 不抛异常', () => {
  eq(isLoopback({}), false);
  eq(isLoopback({ headers: {}, socket: {} }), false);
});

// ---------- 3. sweepSessions：TTL 淘汰 + 时间戳表同步 ----------
function mkSweep(ttl, entries, seen) {
  const sessionMap = new Map(entries);
  const sessionSeen = new Map(seen);
  const logs = [];
  const sweep = makeSweep(sessionMap, sessionSeen, ttl, { log: (m) => logs.push(m), warn: () => {} });
  return { sweep, sessionMap, sessionSeen, logs };
}
t('sweepSessions 过期条目被删且返回 true', () => {
  const now = Date.now();
  const s = mkSweep(1000, [['old', 'sid-old'], ['new', 'sid-new']],
    [['old', now - 5000], ['new', now]]);
  eq(s.sweep(), true);
  eq(s.sessionMap.has('old'), false);
  eq(s.sessionMap.has('new'), true);
  eq(s.sessionSeen.has('old'), false);
  eq(s.sessionSeen.has('new'), true);
});
t('sweepSessions 全部新鲜 → 返回 false（不触发多余写盘）', () => {
  const now = Date.now();
  const s = mkSweep(60000, [['a', '1'], ['b', '2']], [['a', now], ['b', now]]);
  eq(s.sweep(), false);
  eq(s.sessionMap.size, 2);
});
t('sweepSessions SESSION_TTL_MS=0 → 关闭淘汰，一条不删', () => {
  const s = mkSweep(0, [['a', '1']], [['a', 0]]);
  eq(s.sweep(), false);
  eq(s.sessionMap.size, 1);
});
t('sweepSessions 清掉没有对应绑定的孤儿时间戳', () => {
  const now = Date.now();
  const s = mkSweep(60000, [['a', '1']], [['a', now], ['ghost', now]]);
  s.sweep();
  eq(s.sessionSeen.has('ghost'), false);
  eq(s.sessionMap.has('a'), true);
});

// ---------- 4. 接线契约：安全实现必须真的被调用 ----------
const setupBlock = SRC.slice(SRC.indexOf("if (p === '/setup' && req.method === 'POST')"),
  SRC.indexOf("if (p === '/admin/token' && req.method === 'POST')"));
const adminBlock = SRC.slice(SRC.indexOf("if (p === '/admin/token' && req.method === 'POST')"),
  SRC.indexOf("if (p === '/admin/token' && req.method === 'POST')") + 2200);

t('契约 /setup：非回环 + 空 adminToken → 403', () => {
  if (!setupBlock) throw new Error('没找到 /setup POST 分支');
  if (!/isLoopback\(req\)/.test(setupBlock)) throw new Error('/setup 未调用 isLoopback(req)');
  if (!/if \(!CFG\.adminToken\)[\s\S]{0,120}?forbidden/.test(setupBlock))
    throw new Error('/setup 未在空 adminToken 时返回 forbidden');
  if (!/safeEqual\(/.test(setupBlock)) throw new Error('/setup 未使用 safeEqual');
  if (/req\.socket\.remoteAddress/.test(setupBlock)) throw new Error('/setup 仍自行判断 remoteAddress');
});
t('契约 /admin/token：safeEqual + 复用 persistConfig，不再手写 renameSync', () => {
  if (!adminBlock) throw new Error('没找到 /admin/token 分支');
  if (!/safeEqual\(/.test(adminBlock)) throw new Error('/admin/token 未使用 safeEqual');
  if (/renam?eSync|writeFileSync/.test(adminBlock)) throw new Error('/admin/token 仍在手写临时文件落盘');
  if (!/persistConfig\(/.test(adminBlock)) throw new Error('/admin/token 未复用 persistConfig');
});
t('契约 启动日志：SHOW_KEY 默认掩码（默认值不是 1）', () => {
  const m = /process\.env\.SHOW_KEY \|\| '([^']*)'/.exec(SRC);
  if (!m) throw new Error('没找到 SHOW_KEY 的默认值');
  eq(m[1], '0', 'SHOW_KEY 默认值');
  if (!/SHOW_KEY=0 已隐藏/.test(SRC) && !/slice\(0, 8\)/.test(SRC))
    throw new Error('掩码输出没实现');
});
t('契约 会话绑定：读取走 getBoundSession（命中即续期），不再裸 sessionMap.get', () => {
  if (!/function getBoundSession\(/.test(SRC)) throw new Error('没实现 getBoundSession');
  if (/sessionMap\.get\(convKey\)/.test(SRC)) throw new Error('仍有裸 sessionMap.get(convKey) 读取点');
  if (!/getBoundSession\(convKey\)/.test(SRC)) throw new Error('读取点未换成 getBoundSession(convKey)');
});
t('契约 会话绑定：容量上限 + TTL 淘汰都已接线', () => {
  if (!/SESSION_MAP_MAX/.test(SRC)) throw new Error('缺少 SESSION_MAP_MAX');
  if (!/SESSION_TTL_MS/.test(SRC)) throw new Error('缺少 SESSION_TTL_MS');
  if (!/sweepSessions\(\)/.test(SRC)) throw new Error('sweepSessions 没有被调用');
  if (!/sessionSweepTimer = setInterval/.test(SRC)) throw new Error('缺少定时清理');
});
t('契约 模型切换：切换动作在 withModelLock 内二次确认', () => {
  const i = SRC.indexOf('if (needSwitch) {');
  if (i < 0) throw new Error('没找到 needSwitch 分支');
  const blk = SRC.slice(i, i + 1200);
  if (!/withModelLock\(async \(\) => \{/.test(blk)) throw new Error('切换未进 withModelLock');
  if (!/if \(want === currentUpstreamModel && thinkForSync === currentUpstreamThinking\) return;/.test(blk))
    throw new Error('锁内缺少二次确认，重复切换不会被折叠');
});
t('契约 重试路径也要模型锁（attempt > 0 不再无条件跳过）', () => {
  const i = SRC.indexOf('const needLock =');
  if (i < 0) throw new Error('没找到 needLock 判定');
  const stmt = SRC.slice(i, SRC.indexOf(';', i));   // 跨行取完整语句
  if (/attempt === 0 &&/.test(stmt)) throw new Error('needLock 仍被 attempt === 0 限制，重试路径无锁');
  if (!/needsModelLock\(\)/.test(stmt)) throw new Error('needLock 未按 needsModelLock() 判定');
});

console.log(`\n==== ${pass}/${pass + fail} passed ====`);
if (fail) process.exit(1);
