// 量化「思考结束 → 首个正文」的空档（gap）。
// 带工具请求才会进入 fabricBuf 前置闸门，所以这里声明两个工具。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const N = Math.max(1, Number(process.env.N || 3));
const Q = process.env.Q || '用大约一百字说明：为什么海水是咸的？直接给正文。';

// 默认用真实的 65 个 DSH 工具（tools/… 里导出的快照），没有就退回两个合成工具。
const SNAP = path.join(__dirname, 'dsh-tools.json');
const tools = fs.existsSync(SNAP)
  ? JSON.parse(fs.readFileSync(SNAP, 'utf8'))
  : [
    { type: 'function', function: { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'bash', description: '执行命令', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  ];

async function once(i) {
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: true, tools, reasoning_effort: 'high', messages: [{ role: 'user', content: Q }] }),
    signal: AbortSignal.timeout(180000),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let rEnd = 0, c0 = 0, chars = 0;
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
        if (typeof d.reasoning_content === 'string' && d.reasoning_content) rEnd = Date.now() - t0;
        if (typeof d.content === 'string' && d.content) { if (!c0) c0 = Date.now() - t0; chars += d.content.length; }
      } catch {}
    }
  }
  const gap = c0 && rEnd ? c0 - rEnd : 0;
  console.log(`#${i} HTTP ${r.status} 思考末帧 ${rEnd}ms · 首个正文 ${c0}ms · gap ${gap}ms · 正文 ${chars} 字`);
  return gap;
}

const gaps = [];
for (let i = 1; i <= N; i++) gaps.push(await once(i));
const avg = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
console.log(`\ngap 平均 ${avg}ms（最小 ${Math.min(...gaps)} / 最大 ${Math.max(...gaps)}）`);
