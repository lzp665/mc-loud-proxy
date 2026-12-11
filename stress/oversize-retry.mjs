// 复现「37k 字 → 413」：应该先降级重试，而不是直接把正在进行的任务打断。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const N = Number(process.env.CHARS || 37039);

const filler = (n) => {
  const unit = '这是一段用于占用上下文的填充文本，用来模拟 agent 会话里累积的工具输出。';
  return unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
};

const t0 = Date.now();
const r = await fetch(BASE + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
  body: JSON.stringify({
    model: MODEL, stream: false,
    messages: [
      { role: 'user', content: filler(N) + '\n\n以上是历史。请只回答两个字：收到' },
    ],
  }),
  signal: AbortSignal.timeout(180000),
});
const text = await r.text();
let content = '';
try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 300); }
console.log(`HTTP ${r.status} ${Date.now() - t0}ms · 正文 ${N} 字 → ${JSON.stringify(content.slice(0, 120))}`);
const ok = r.status === 200 && content.length > 0;
console.log(ok ? '✅ 降级重试后成功' : (r.status === 413 ? '⚠️ 仍 413（压缩两次后依旧超长）' : '❌ 其它失败'));
process.exit(ok ? 0 : 1);
