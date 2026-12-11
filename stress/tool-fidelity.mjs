// 压缩工具清单后，调用能力是否还在：带 65 个真实工具，要求读一个文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'dsh-tools.json'), 'utf8'));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';
const TARGET = path.join(ROOT, 'package.json');

const r = await fetch(BASE + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
  body: JSON.stringify({
    model: MODEL, stream: false, tools: TOOLS,
    messages: [{ role: 'user', content: `读一下 ${TARGET} 这个文件，告诉我 version 字段是多少` }],
  }),
  signal: AbortSignal.timeout(150000),
});
const j = await r.json();
const calls = j?.choices?.[0]?.message?.tool_calls || [];
const names = calls.map((c) => c.function?.name);
let args = '';
try { args = calls[0]?.function?.arguments || ''; } catch {}
console.log(`HTTP ${r.status} tool_calls=${calls.length} names=${JSON.stringify(names)}`);
console.log(`args=${String(args).slice(0, 200)}`);
const okCall = names.includes('read') && /package\.json/.test(String(args));
const text = j?.choices?.[0]?.message?.content || '';
if (!okCall) console.log(`正文=${JSON.stringify(String(text).slice(0, 200))}`);
console.log(okCall ? '✅ 压缩后仍能正确发起工具调用' : '❌ 调用能力受影响');
process.exit(okCall ? 0 : 1);
