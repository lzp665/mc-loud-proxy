// 用 DSH 真实的 65 个工具定义量提示词体积（配合代理日志的 [prompt] 行）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const TOOLS_FILE = path.join(__dirname, 'dsh-tools.json');
// dsh-tools.json 是从真实会话里导出的 65 个工具定义（体积大、含第三方描述，不入库）。
// 没有该文件时用合成工具兜底，保证脚本能跑、口径一致（65 个、含嵌套 schema）。
const TOOLS = fs.existsSync(TOOLS_FILE)
  ? JSON.parse(fs.readFileSync(TOOLS_FILE, 'utf8'))
  : Array.from({ length: 65 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `合成工具 ${i}：用于测量提示词体积，参数说明占位，实际不调用。`.repeat(2).slice(0, 120),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目标路径，绝对路径优先' },
          recursive: { type: 'boolean', description: '是否递归' },
          limit: { type: 'number', description: '数量上限' },
        },
        required: ['path'],
      },
    },
  }));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const MODEL = process.env.MODEL || 'huoshan_deepseek_v4_1_flash';

const t0 = Date.now();
const r = await fetch(BASE + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + CFG.apiKey },
  body: JSON.stringify({
    model: MODEL, stream: false,
    tools: TOOLS.slice(0, Number(process.env.NT || TOOLS.length)),
    messages: [{ role: 'user', content: '只回两个字：收到' }],
  }),
  signal: AbortSignal.timeout(180000),
});
const text = await r.text();
let content = '';
try { content = JSON.parse(text)?.choices?.[0]?.message?.content || ''; } catch { content = text.slice(0, 160); }
console.log(`tools=${TOOLS.length} HTTP ${r.status} ${Date.now() - t0}ms → ${JSON.stringify(content.slice(0, 60))}`);
