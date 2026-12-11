// 上下文连续性测试：验证「增量模式」下上游是否真的保留了历史。
// 轮1：让它记一个数字；轮2：只发「我刚才让你记的数字是多少？」（代理会裁成 1 条）
// 期望：如果上游有历史 → 答 7391；如果没有 → 会说不知道 / 看不到上文。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';

async function chat(messages, label) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: false, messages }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await r.text();
  let content = '';
  if (text.trim().startsWith('data:')) {
    // SSE：拼所有 delta.content
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try {
        const j = JSON.parse(p);
        content += j?.choices?.[0]?.delta?.content || '';
      } catch {}
    }
  } else {
    try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 200); }
  }
  console.log(`[${label}] HTTP ${r.status} ${Date.now() - t0}ms → ${JSON.stringify(content.slice(0, 160))}`);
  return content;
}

const q1 = '记住这个数字：7391，只回“好”';
const a1 = await chat([{ role: 'user', content: q1 }], '轮1');
const a2 = await chat([
  { role: 'user', content: q1 },
  { role: 'assistant', content: a1 || '好' },
  { role: 'user', content: '我刚才让你记的数字是多少？' },
], '轮2');
console.log('\n结论：' + (/7391/.test(a2) ? '上游有历史，增量模式可用' : '上游没有历史 → 增量模式丢上下文（就是「看不到上文」的原因）'));
