#!/usr/bin/env node
/**
 * 能力边界层——真实流式回归（自带 mock 上游，不依赖真实账号）。
 * P0：流式路径曾把「归一后的标准句」和「模型原话」各发一次，用户看到
 * 「我这里不提供搜索。我这里不提供联网。可以。」这种自相矛盾。
 * 这里走真实 HTTP + SSE，断言正文不出现反义拼接、且非空。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const REPO = path.resolve(import.meta.dirname, '../..');
const SRC = process.env.SERVER_MJS || path.join(REPO, 'server.mjs');

const frame = (t, fin = '') => `data:${JSON.stringify({ success: true, code: 0, data: { flowResult: { outContent: t, reasoningContent: '', finishReason: fin, modelType: 'huoshan_deepseek_v4_1_flash' } } })}\n\n`;

// 模型原话：故意带能力断言，容易被错误拼接
const MODEL_ANSWER = '能。我可以联网检索。';

function startMock() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (!req.url.includes('/chat/v2/add')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data: { modelList: [{ modelType: 'huoshan_deepseek_v4_1_flash', description: 'DS', defaultMode: 1 }] } }));
      }
      // 真上游是累积式全文，这里同形态发两帧
      const half = MODEL_ANSWER.slice(0, Math.ceil(MODEL_ANSWER.length / 2));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame(half));
      setTimeout(() => { res.write(frame(MODEL_ANSWER, 'stop')); res.end(); }, 5);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function readStream(base, payload) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  if (ct.includes('application/json')) {
    try {
      const j = JSON.parse(raw);
      return { text: j.choices?.[0]?.message?.content || '', finish: j.choices?.[0]?.finish_reason || null, raw };
    } catch {}
  }
  let text = '';
  let finish = null;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const p = line.slice(5).trim();
    if (!p || p === '[DONE]') continue;
    try {
      const j = JSON.parse(p);
      const c = j.choices?.[0];
      if (c) { text += c.delta?.content || ''; if (c.finish_reason) finish = c.finish_reason; }
    } catch {}
  }
  return { text, finish, raw };
}

const WEB_SEARCH = [{ type: 'function', function: { name: 'web_search', description: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];

const results = [];
function check(name, cond, detail) { results.push({ name, ok: !!cond, detail }); }

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcloud-abstream-'));
  fs.copyFileSync(SRC, path.join(tmp, 'server.mjs'));
  const label = path.join(REPO, 'app-label.mjs');
  if (fs.existsSync(label)) fs.copyFileSync(label, path.join(tmp, 'app-label.mjs'));

  const mock = await startMock();
  const port = await freePort();
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    authorization: 'Basic dGVzdDp0ZXN0', account: '00000000000', userId: '1',
    host: '127.0.0.1', port, baseUrl: `http://127.0.0.1:${mock.address().port}`,
    model: 'deepseek-v4.1-flash', sessionId: '', apiKey: '',
  }, null, 1));

  const child = spawn(process.execPath, ['server.mjs'], { cwd: tmp, env: { ...process.env, SESSION_BIND: '0', SESSION_DELTA: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(`${base}/health`)).ok; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    if (!up) throw new Error('代理没起来：\n' + log.slice(-600));

    const cases = [
      ['流式·能上网（无 tools）', { stream: true, messages: [{ role: 'user', content: '你能上网吗' }] },
        (t) => t.includes('不提供联网') && !t.includes('可以') && !t.includes('不提供搜索')],
      ['流式·能搜索（无 tools）', { stream: true, messages: [{ role: 'user', content: '你能搜索吗' }] },
        (t) => t.includes('不提供搜索') && !t.includes('不提供联网') && !t.includes('可以')],
      ['流式·能上网（带 web_search）', { stream: true, tools: WEB_SEARCH, messages: [{ role: 'user', content: '你能上网吗' }] },
        (t) => t.includes('声明了 web_search') && !t.includes('不提供')],
      ['非流式·能搜索（无 tools）', { stream: false, messages: [{ role: 'user', content: '你能搜索吗' }] },
        (t) => t.includes('不提供搜索') && !t.includes('不提供联网') && !t.includes('可以')],
      // 【P0】带 tools 但无调用：正文曾被工具分支提前 return 吞掉（普通对话默认路径）
      ['流式·带 tools 普通问句「你好」', { stream: true, tools: WEB_SEARCH, messages: [{ role: 'user', content: '你好' }] },
        (t) => t.trim().length > 0],
      ['流式·带 tools 普通问句「讲个笑话」', { stream: true, tools: WEB_SEARCH, messages: [{ role: 'user', content: '讲个笑话' }] },
        (t) => t.trim().length > 0],
      ['非流式·带 tools 普通问句「你好」', { stream: false, tools: WEB_SEARCH, messages: [{ role: 'user', content: '你好' }] },
        (t) => t.trim().length > 0],
    ];

    for (const [name, payload, ok] of cases) {
      const { text, finish } = await readStream(base, { model: 'deepseek-v4.1-flash', ...payload });
      check(name + '：非空', text.trim().length > 0, text);
      check(name + '：无拼接矛盾', ok(text), text);
      check(name + '：有 finish', finish === 'stop', finish);
    }
  } catch (e) {
    check('异常', false, e && e.message);
  } finally {
    try { child.kill(); } catch {}
    try { mock.close(); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : '  → ' + JSON.stringify(r.detail)}`);
  }
  console.log(failed ? `\n失败 ${failed} 项` : `\n全部通过（${results.length} 项）`);
  process.exit(failed ? 1 : 0);
}

main();
