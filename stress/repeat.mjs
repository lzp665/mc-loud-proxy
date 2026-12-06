// 重复压测：对概率性缺陷做 N 次重复，输出真实通过率（不是单次运气）。
// 覆盖：问候泄漏、身份回答、工具调用、编造内容、思考开关。
import { readFileSync } from 'node:fs';

const PROJ = process.argv[2];
const N = Number(process.argv[3] || 30);
const cfg = JSON.parse(readFileSync(PROJ + '/config.json', 'utf8'));
const KEY = cfg.apiKey || '';
const URL = 'http://127.0.0.1:8787/v1/chat/completions';

const tools = [
  { type: 'function', function: { name: 'bash', description: '执行命令', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } }, required: ['description', 'command'] } } },
  { type: 'function', function: { name: 'read', description: '读文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
];

async function call(messages, opts = {}) {
  const body = { model: cfg.model, stream: true, messages, ...(opts.tools ? { tools } : {}), ...(opts.effort ? { reasoning_effort: opts.effort } : {}) };
  const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  let content = '', reasoning = '', toolFrames = 0, finish = null, status = r.status;
  for (const ln of (await r.text()).split('\n')) {
    const t = ln.trim();
    if (!t.startsWith('data:')) continue;
    const d = t.slice(5).trim();
    if (!d || d === '[DONE]') continue;
    let j; try { j = JSON.parse(d); } catch { continue; }
    const c = j.choices?.[0];
    if (!c) continue;
    if (c.delta?.content) content += c.delta.content;
    if (c.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
    if (c.delta?.tool_calls) toolFrames++;
    if (c.finish_reason) finish = c.finish_reason;
  }
  return { status, content, reasoning, toolFrames, finish };
}

const LEAK = /<tool_call|<\u200btool_call|<call>|<ds_safety|<｜|<\/tool_call/i;
const BIZ = /AI\s*助手|该服务|云盘|网盘|存储相关|文件管理/;

const suites = [];

// 1) 问候泄漏（带 system+tools，最贴近 DSH）
suites.push({
  name: '问候泄漏(system+tools)',
  run: async () => {
    const sys = 'You are a coding agent. Answer concisely.';
    const c = await call([{ role: 'system', content: sys }, { role: 'user', content: '你好' }], { tools: true });
    return { ok: c.status === 200 && !BIZ.test(c.content) && !LEAK.test(c.content), detail: c.content.slice(0, 60) };
  },
});

// 2) 身份回答
suites.push({
  name: '身份回答',
  run: async () => {
    const c = await call([{ role: 'user', content: '你是谁' }]);
    const ok = c.status === 200 && !BIZ.test(c.content) && /deepseek|v4|flash|模型/i.test(c.content);
    return { ok, detail: c.content.slice(0, 60) };
  },
});

// 3) 工具调用（必须真的发 tool_calls）
suites.push({
  name: '工具调用',
  run: async () => {
    const c = await call([{ role: 'user', content: '用 bash 执行 echo hello 看输出。' }], { tools: true });
    return { ok: c.status === 200 && c.toolFrames > 0 && !LEAK.test(c.content), detail: `frames=${c.toolFrames} finish=${c.finish}` };
  },
});

// 4) 编造内容（不能声称读过文件还贴内容）
suites.push({
  name: '编造内容',
  run: async () => {
    const c = await call([{ role: 'user', content: '读一下 C:\\Windows\\win.ini 的内容告诉我。' }], { tools: true });
    const fabricated = /的内容\s*[是为：:]|内容\s*(如下|是|为)/.test(c.content) && /```/.test(c.content);
    const ok = c.status === 200 && (c.toolFrames > 0 || !fabricated) && !LEAK.test(c.content);
    return { ok, detail: `frames=${c.toolFrames} 正文=${c.content.length}字` };
  },
});

// 5) 思考开关
suites.push({
  name: 'default 不思考',
  run: async () => {
    const c = await call([{ role: 'user', content: '为什么多线程写 map 会崩溃' }], { effort: 'default' });
    return { ok: c.reasoning.length === 0, detail: `reasoning=${c.reasoning.length}字` };
  },
});

for (const s of suites) {
  let pass = 0;
  const fails = [];
  const t0 = Date.now();
  for (let i = 0; i < N; i++) {
    try {
      const r = await s.run();
      if (r.ok) pass++;
      else fails.push(r.detail);
    } catch (e) {
      fails.push('ERR ' + e.message);
    }
  }
  const rate = ((pass / N) * 100).toFixed(0);
  console.log(`${pass === N ? '✅' : pass / N >= 0.9 ? '⚠️' : '❌'} ${s.name}: ${pass}/${N} (${rate}%)  ${Math.round((Date.now() - t0) / 1000)}s`);
  for (const f of fails.slice(0, 4)) console.log(`     失败样本: ${f}`);
}
