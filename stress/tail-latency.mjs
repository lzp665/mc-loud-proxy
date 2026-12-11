// 尾延迟测量：正文最后一个字节到流结束之间等了多久。
// 用 SSE 解析出最后一条 delta.content 的时间点，与响应结束时间比较。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const N = Math.max(1, Number(process.env.N || 3));
const PROMPT = process.env.PROMPT || '用大约一百五十字介绍一下长城的历史，直接给正文。';

let worstTail = 0;
for (let i = 1; i <= N; i++) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: PROMPT }] }),
    signal: AbortSignal.timeout(150000),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let lastContentAt = 0, chars = 0, buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const ln of lines) {
      const t = ln.trim();
      if (!t.startsWith('data:')) continue;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try {
        const j = JSON.parse(p);
        const d = j?.choices?.[0]?.delta || {};
        if (typeof d.content === 'string' && d.content) { lastContentAt = Date.now(); chars += d.content.length; }
      } catch {}
    }
  }
  const total = Date.now() - t0;
  const tail = lastContentAt ? Date.now() - lastContentAt : 0;
  if (tail > worstTail) worstTail = tail;
  console.log(`#${i} HTTP ${r.status} 正文 ${chars} 字 · 总耗时 ${total}ms · 末字节后等待 ${tail}ms`);
}
console.log(`\n最大尾延迟 = ${worstTail}ms`);
process.exit(worstTail > 1500 ? 1 : 0);
