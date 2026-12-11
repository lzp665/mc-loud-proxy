// 工具步思考策略验证：连续三个"工具续轮"请求（最后一条消息是 role=tool）。
// 期望（默认 TOOL_THINK_POLICY=alternate, TOOL_THINK_EVERY=2）：
//   第1步 思考 → 第2步 跳过 → 第3步 思考
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';

const tools = [{
  type: 'function',
  function: { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
}];

const base = [
  { role: 'user', content: '把 config.json 里的端口告诉我' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"config.json"}' } }] },
];

async function step(n, toolContent) {
  const messages = [
    ...base,
    { role: 'tool', tool_call_id: 'c1', content: toolContent },
    ...(n > 1 ? [{ role: 'assistant', content: `第${n - 1}步结论：端口是 8787` }] : []),
    ...(n > 2 ? [{ role: 'user', content: '继续' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{"path":"config.json"}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: toolContent }] : []),
  ];
  const t0 = Date.now();
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
    body: JSON.stringify({ model: MODEL, stream: false, tools, reasoning_effort: 'high', messages }),
    signal: AbortSignal.timeout(150000),
  });
  const text = await r.text();
  let content = '';
  try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch {}
  console.log(`[工具步${n}] HTTP ${r.status} ${Date.now() - t0}ms → ${JSON.stringify(content.slice(0, 60))}`);
  return r.status;
}

const toolContent = '{"port": 8787, "apiKey": "xxx"}';
for (let n = 1; n <= 3; n++) await step(n, toolContent);
