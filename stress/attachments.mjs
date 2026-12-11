// 附件行为验证：
//   轮1 带图 → 应该上传并发送
//   轮2 纯文本（历史里有图）→ 不该重传历史图；且**应该恢复裁剪**（以前有附件就整轮不裁）
//   轮3 追问"这张图" → 应该补最近一张
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const imgPath = path.join(ROOT, '..', 'rev-capes', 'unpacked', 'assets', 'capes', 'icon.png');
const b64 = fs.readFileSync(imgPath).toString('base64');
const imgPart = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } };

async function chat(messages, label) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: false, messages }),
    signal: AbortSignal.timeout(150000),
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
    try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 200); }
  }
  console.log(`\n[${label}] HTTP ${r.status} ${Date.now() - t0}ms → ${JSON.stringify(content.slice(0, 120))}`);
  return content;
}

const u1 = [{ role: 'user', content: [{ type: 'text', text: '这张图大概是什么？用一句话说。' }, imgPart] }];
const a1 = await chat(u1, '轮1 带图');

const u2 = '请简述 Minecraft 里披风（cape）的渲染流程，从 mixin 注入的角度讲，第三人称和第一人称有什么差别。';
const a2 = await chat([...u1, { role: 'assistant', content: a1 || '一张图标' }, { role: 'user', content: u2 }], '轮2 纯文本（历史有图）');

await chat([
  ...u1, { role: 'assistant', content: a1 || '一张图标' },
  { role: 'user', content: u2 }, { role: 'assistant', content: a2 || '略' },
  { role: 'user', content: '这张图里到底画了什么？' },
], '轮3 追问历史图');
