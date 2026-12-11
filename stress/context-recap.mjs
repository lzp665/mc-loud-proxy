// 验证裁剪 + 前情提要：第三轮用一条"看起来自包含"的长问句，
// 代理仍会裁剪（>16 字、不以指示词开头），此时只能靠 sessionRecap 保上下文。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';

async function chat(messages, label) {
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: false, messages }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await r.text();
  let content = '';
  if (text.trim().startsWith('data:')) {
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try { const j = JSON.parse(p); content += j?.choices?.[0]?.delta?.content || ''; } catch {}
    }
  } else {
    try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 300); }
  }
  console.log(`\n[${label}] HTTP ${r.status} → ${content.slice(0, 400)}`);
  return content;
}

const q1 = '记住：我们正在聊一个包名 me.cael.capes 的 Fabric 披风模组，它有 CapeConfig 和 PlayerHandler。只回"好"。';
const a1 = await chat([{ role: 'user', content: q1 }], '轮1');

const q2 = '请把刚才那个模组里负责拉取玩家披风数据的类名和它大概做什么说清楚一些';
const a2 = await chat([
  { role: 'user', content: q1 },
  { role: 'assistant', content: a1 || '好' },
  { role: 'user', content: q2 },
], '轮2 长追问（应裁剪+附前情提要）');

const ok = /capes|披风|PlayerHandler|Cosmetica|MCM/i.test(a2);
console.log('\n判定：' + (ok ? '✅ 长追问仍保住上下文（前情提要生效）' : '❌ 前情提要没起作用'));
process.exit(ok ? 0 : 1);
