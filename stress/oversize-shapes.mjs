// 超长场景两种形态：
//   A) 单条用户消息 37k（像粘贴一大段日志）
//   B) 历史大、当前问题短（DSH agent 会话的真实形态，工具输出累积）
// 期望：不秒 413；走「预算折半 + 重试」，能成则 200。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';

const filler = (n) => {
  const unit = '这是一段用于占用上下文的填充文本，用来模拟 agent 会话里累积的工具输出。';
  return unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
};

async function send(messages, label) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: false, messages }),
    signal: AbortSignal.timeout(240000),
  });
  const text = await r.text();
  let content = '';
  try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 240); }
  console.log(`[${label}] HTTP ${r.status} ${Date.now() - t0}ms → ${JSON.stringify(content.slice(0, 100))}`);
  return r.status;
}

const a = await send([{ role: 'user', content: filler(37039) + '\n\n以上是资料，请只回两个字：收到' }], 'A 单条 37k');
const b = await send([
  { role: 'user', content: filler(20000) + '\n（历史：一大段工具输出）' },
  { role: 'assistant', content: '收到，历史已记录。' },
  { role: 'user', content: '只回两个字：收到' },
], 'B 历史 20k + 短问题');
console.log('\n结论：' + (a !== 413 && b !== 413 ? '✅ 都没有被秒拒' : (a === 413 ? '⚠️ A 仍 413（可接受：单条确实超上限）' : '❌ B 被 413，不该')));
