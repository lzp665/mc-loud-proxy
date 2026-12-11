// 并发混合模型探测：验证 3.1 的模型锁收敛后，不同模型并发不会互相把对方切走。
// 用法：node stress/concurrent-models.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const key = CFG.apiKey;

const models = (process.env.MODELS || 'huoshan_deepseek_v4_1_flash,moma_glm_5_2').split(',').filter(Boolean);
const N = Math.max(2, Number(process.env.N || 4));

async function one(model, i) {
  const t0 = Date.now();
  try {
    const r = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model, stream: false,
        messages: [{ role: 'user', content: '只回两个字：收到' + i }],
      }),
      signal: AbortSignal.timeout(Number(process.env.TIMEOUT_MS || 120000)),
    });
    const j = await r.json().catch(() => ({}));
    const txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    return { i, model, status: r.status, ms: Date.now() - t0, real: j.model || '-', len: txt.length, ok: r.ok };
  } catch (e) {
    return { i, model, status: 0, ms: Date.now() - t0, real: '-', len: 0, ok: false, err: e.message };
  }
}

const jobs = Array.from({ length: N }, (_, k) => one(models[k % models.length], k + 1));
const rs = await Promise.all(jobs);
for (const r of rs) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} #${r.i} 要=${r.model} 实=${r.real} status=${r.status} ${r.ms}ms len=${r.len}${r.err ? ' err=' + r.err : ''}`);
}
const bad = rs.filter((r) => !r.ok).length;
console.log(`\n==== ${rs.length - bad}/${rs.length} ok ====`);
process.exit(bad ? 1 : 0);
