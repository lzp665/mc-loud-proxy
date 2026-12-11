// 复现「这是个干什么的」丢上下文：两轮对话，第二轮极短且强依赖上文。
// 期望：修复后模型能接着上文回答（描述那个 jar/模组是干什么的），而不是说"看不到上文"。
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
  console.log(`\n[${label}] HTTP ${r.status} ${Date.now() - t0}ms\n${content.slice(0, 500)}`);
  return content;
}

const q1 = '我在逆向一个 Minecraft Fabric 模组 jar：包名 me.cael.capes，里面有 CapeConfig、PlayerHandler，' +
  '还有 MixinCapeFeatureRenderer 和 MixinPlayerListEntry 两个 mixin。只回一句"知道了"。';
const a1 = await chat([{ role: 'user', content: q1 }], '轮1 上下文铺垫');

const a2 = await chat([
  { role: 'user', content: q1 },
  { role: 'assistant', content: a1 || '知道了' },
  { role: 'user', content: '这是个干什么的' },
], '轮2 短追问');

const lost = /看不到上文|没有指向|看不到你指|请补充|没有图片|缺少上下文|看不到具体/.test(a2);
console.log('\n判定：' + (lost ? '❌ 仍然丢上下文' : '✅ 上下文接上了'));
process.exit(lost ? 1 : 0);
