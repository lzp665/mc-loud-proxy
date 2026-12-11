// 量化"跳过思考"的收益：同一问题，thinking=on vs off，比较首字节（TTFT）与总耗时。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const Q = '用一句话说明：为什么 TCP 需要三次握手？';

async function once(effort) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({
      model: MODEL, stream: true,
      ...(effort === 'off' ? { thinking: false } : { reasoning_effort: effort }),
      messages: [{ role: 'user', content: Q }],
    }),
    signal: AbortSignal.timeout(120000),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let first = 0, chars = 0, buf = '';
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
        if (!first && (d.content || d.reasoning_content)) first = Date.now() - t0;
        if (d.content) chars += d.content.length;
      } catch {}
    }
  }
  return { first, total: Date.now() - t0, chars };
}

for (const effort of ['high', 'off', 'high', 'off']) {
  const r = await once(effort);
  console.log(`effort=${effort.padEnd(4)} 首帧 ${String(r.first).padStart(5)}ms · 总 ${String(r.total).padStart(6)}ms · 正文 ${r.chars} 字`);
}
