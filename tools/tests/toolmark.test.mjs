#!/usr/bin/env node
/**
 * 工具标记流式判定 —— 回归测试（自带 mock 上游，不依赖真实账号）
 *
 * 为什么要有这个文件：
 *   2026-12-04 我把"见标记就停"改成"只认整条消息以标记开头"，修好了正文被截断，
 *   却把「正文 + 真调用」这种最常见的写法整块当正文吐给了客户端（用户连撞四个会话）。
 *   根因不是模型变坏，是改动只验了"标记在开头"和"反引号引用"两类，漏了主线场景。
 *   所以这里把八种真实形态固化成断言：以后动这段逻辑，先跑它。
 *
 * 用法：node tools/tests/toolmark.test.mjs
 *   - 自建临时目录（复制 server.mjs + 最小 config.json），随机端口起实例
 *   - 自建 mock 上游（累积式流式，模拟上游逐帧发全文）
 *   - 退出码：0 全绿 / 1 有失败
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const REPO = path.resolve(import.meta.dirname, '../..');
// SERVER_MJS 可指定被测单文件（做版本对照时用：SERVER_MJS=/path/to/old/server.mjs）
const SRC = process.env.SERVER_MJS || path.join(REPO, 'server.mjs');

const CALL = '<tool_call>{"name":"bash","arguments":{"description":"d","command":"pwd"}}</tool_call>';
const CASES = {
  // 正文 + 真调用：正文必须保留，标记必须消失，调用必须发出
  PROSE_CALL: { chunks: ['先看看环境：JDK 17 可用。\n\n下面正式开始：\n\n', '<tool_', 'call>{"name":"bash","arguments":{"description":"d","command":"pwd"}}', '</tool_call>'], expect: { calls: 1, keeps: '下面正式开始', noMarkup: true } },
  // 【2026-12-07 压测】模型不输出任何标签，直接把调用写成裸 JSON
  // （DSH 自己的 tool-call 序列化格式：id/name/arguments，arguments 是字符串）。
  // 这类文本客户端不认识 → 不会执行 → agent 以为调了其实没调，长任务就此卡住。
  // 正文里绝不能出现 {"id":"call_…；前言属于正文可以保留。
  BARE_JSON: { chunks: ['解压已完成。现在读元数据。\n\n',
    '{"id":"call_meta1","name":"read","arguments":"{\\"file_path\\":\\"a.json\\"}"}\n',
    '{"id":"call_meta2","name":"read","arguments":"{\\"file_path\\":\\"b.json\\"}"}\n'],
    expect: { noMarkup: true, keeps: '解压已完成', noBareJson: true } },
  // 跨帧切断的裸 JSON：前缀在上一块末尾，必须靠暂存拼齐才认得出
  // 跨帧切断的裸 JSON：前缀落在上一块末尾。前言要够 60 字符——带 tools 时
  // 正文先攒够 60 才发（防编造内容的前置拦截），太短会被一直扣住直到收尾。
  BARE_JSON_SPLIT: { chunks: ['我先确认一下工作区和目标文件的情况，然后再读配置文件与元数据。\n\n{"id":"call_', 'x1","name":"read","arguments":"{}"}\n'],
    expect: { noMarkup: true, keeps: '我先确认一下工作区', noBareJson: true } },
  // 标记被切成三块（跨帧）
  SPLIT3: { chunks: ['分段测试：\n\n', '<tool_', 'call>{"name":"bash","arguments":{"description":"d","command":"pwd"}}', '</tool_', 'call>', '\n\n完毕。'], expect: { calls: 1, keeps: '完毕', noMarkup: true } },
  // 调用后面还有正文
  CALL_THEN_TEXT: { chunks: ['开始执行。\n\n', CALL, '\n\n执行完我会汇报。'], expect: { calls: 1, keeps: '执行完我会汇报', noMarkup: true } },
  // 开头就是调用：正文里不应出现任何东西
  LEADING: { chunks: [CALL], expect: { calls: 1, noMarkup: true, empty: true } },
  // 方言混写：开标签是 JSON 形式，收尾写成 DSML 的 parameter（线上踩过）
  MIXED_CLOSE: { chunks: ['先写源码。\n\n', '<tool_call>{"name":"bash","arguments":{"description":"d","command":"pwd"}}</｜｜DSML｜｜ parameter>'], expect: { calls: 1, keeps: '先写源码', noMarkup: true } },
  // 反引号里引用协议 = 示例，必须按文本显示，绝不当调用执行
  QUOTED: { chunks: ['协议的写法是 `', '<tool_call>{"name":"bash","arguments":{}}</tool_call>', '` 这样。\n\n就这样。'], expect: { calls: 0, shownAsText: true } },
  // 工具名不在声明里：显示成文本，不能执行
  BAD_NAME: { chunks: ['先说结论。\n\n', '<tool_call>{"name":"not_a_tool","arguments":{}}</tool_call>'], expect: { calls: 0, shownAsText: true } },
  // 带属性写法（解析器不认）：显示成文本
  ATTR: { chunks: ['先说明。\n\n', '<tool_call name="bash">{"name":"bash","arguments":{}}</tool_call>'], expect: { calls: 0, shownAsText: true } },
  // 【2026-12-05】引用态下的**超长**工具块：绝不显示。
  // 实测把一个 6KB 的 write 调用误判成"引用示例"，整份源码糊进聊天
  // （会话「Tactical Strike」：math.js 全文出现在正文里，且标记被转义成 <\u200btool_call）。
  // 语义上"引用示例"都很短，超过 QUOTED_CALL_MAX 的一律按真实调用处理或丢弃。
  QUOTED_BIG: {
    chunks: ['代码长这样：`', '<tool_call>{"name":"bash","arguments":{"description":"d","command":"' + 'echo hi; '.repeat(80) + '"}}</tool_call>', '` 完毕。'],
    expect: { noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06】一次响应里连写多个调用 + 方言混写（复现会话「test v4.1flash」）：
  //   · 第 1 块正常 `<tool_call>…</tool_call>`
  //   · 第 2 块裸 `<tool_call>` 开头（无转义）后接大段内容
  //   · 第 3 块以 `</｜｜DSML｜｜ parameter>` 收尾，后面还跟 DSML 的 invoke/calls 收尾标签
  // 期望：三个调用全部解析出来，正文里绝不出现任何标记原文。
  // 【2026-12-06】模型自创的 `<call>…</call>` 方言（实测在 DSH Next 会话里出现，
  // 整段几 KB 的源码被当正文透传）。解析器与标记表都要认它。
  CALL_DIALECT: {
    chunks: [
      '我先在工作区建目录并确认环境，然后写模块与测试。\n\n',
      // 注意：JSON 字符串里的换行必须是 \\n 转义，不能用真实换行（否则是非法 JSON，
      // 用例会掉进「解析失败」分支，测的就不是方言本身了）。
      '<call>{"name":"bash","arguments":{"description":"写模块","command":"' + 'echo const_a_arr\\n'.repeat(40) + '"}}</call>',
    ],
    expect: { calls: 1, keeps: '我先在工作区建目录', noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06 压测 p09】正文 + 内联 write 调用，但 arguments 里是未转义的真实换行，
  // 整段 JSON 非法：解析器认不出调用，旧逻辑会把标记当文本吐回正文（用户看到 <tool_call> 原文）。
  PROSE_BADJSON: {
    chunks: [
      '现在把三种筛法的实现写进 p09/primes.mjs。\n\n',
      '<tool_call>{"name":"write","arguments":{"file_path":"p09/primes.mjs","content":"a\nb"}}</tool_call>',
    ],
    expect: { keeps: '三种筛法', noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06 压测 p07】正文 + DSML parameter 开头，整段没有 invoke/calls 收尾（流结束时仍未闭合）。
  PROSE_DSML_PARAM: {
    chunks: [
      '工作目录已确认。接下来先创建 p11 目录。\n\n',
      '<｜｜DSML｜｜ parameter name="description" value="create dir">',
    ],
    expect: { keeps: '工作目录已确认', noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06 压测 p15】整条消息只有 DSML 残渣，没有任何正文。
  RESIDUE_ONLY: {
    chunks: [
      '</｜｜DSML｜｜ invoke>',
      '</｜｜DSML｜｜ invoke name="write">',
    ],
    expect: { empty: true, noMarkup: true },
  },
  // 【2026-12-06 压测 p07 变体】DSML invoke 写了参数并闭合，但参数不是 JSON：
  // 解析器提取不到调用，旧逻辑走"解析失败 + 小段按文本显示"分支，把标记转义后漏进正文。
  DSML_INVOKE: {
    chunks: [
      '先写文件。\n\n',
      '<｜｜DSML｜｜ invoke name="bash">',
      '<｜｜DSML｜｜ parameter name="description" value="d">',
      '</｜｜DSML｜｜ invoke>',
    ],
    expect: { keeps: '先写文件', noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06 压测 p15 变体】正文 + 孤立的 DSML 残渣：残渣在正文之后，
  // 旧的收尾补发（visible !== emitted 时补 rest）会把它们再送一遍。
  PROSE_RESIDUE: {
    chunks: [
      '已写入 p09/primes.mjs。\n\n',
      '</｜｜DSML｜｜ invoke>',
      '</｜｜DSML｜｜ invoke name="write">',
    ],
    expect: { keeps: '已写入', noMarkup: true, notShownAsText: true },
  },
  // 【2026-12-06 T3】大块 + 未闭合 + 坏 JSON：复现压测 p09 的真实结构（~6.8K 字符）。
  // 要点：① 标记后没有 </tool_call>；② arguments 里是真实换行（非法 JSON）；③ 标记前有正文。
  // 这条走的是「未闭合 → 收尾」路径，而不是 ≤400 的小段分支。
  LONG_UNCLOSED: {
    chunks: [
      '目录已建好，Node v24.21.0 可用。现在把三种筛法的实现写进 p09/primes.mjs。\n\n',
      '<tool_call>{"name":"write","arguments":{"file_path":"p09/primes.mjs","content":"' + 'const a = 1;\nconst b = 2;\n'.repeat(160) + '"}}',
    ],
    expect: { keeps: '三种筛法的实现', noMarkup: true, notShownAsText: true, calls: 0 },
  },
  // 【2026-12-06 T3】超过 BODY_HOLD_MAX(12000) 的未闭合调用：唯一能区分新旧版本的形态。
  // 旧版会在 12KB 处把整段转义 emit（正文 13.8K 全泄露），并让剩余部分按正文继续发；
  // 新版丢弃并停止转发正文，收尾只发 tool_calls。
  LONG_UNCLOSED_12K: {
    chunks: [
      '目录已建好。现在把实现写进 p09/primes.mjs。\n\n',
      '<tool_call>{"name":"write","arguments":{"file_path":"p09/primes.mjs","content":"' + 'const row = 1;\\n'.repeat(900) + '"}}',
    ],
    expect: { keeps: '目录已建好', noMarkup: true, notShownAsText: true, calls: 1 },
  },
  MULTI_MIXED: {
    chunks: [
      '我先并行取接口信息。\n\n',
      '<tool_call>{"name":"bash","arguments":{"description":"a","command":"echo a"}}</tool_call>\n',
      '<tool_call>{"name":"bash","arguments":{"description":"b","command":"' + 'echo b; '.repeat(60) + '"}}</tool_call>\n',
      '<tool_call>{"name":"bash","arguments":{"description":"c","command":"echo c"}}</｜｜DSML｜｜ parameter>',
      '</｜｜DSML｜｜ invoke>',
      '</｜｜DSML｜｜ calls>',
    ],
    expect: { calls: 3, keeps: '我先并行取接口信息', noMarkup: true, notShownAsText: true },
  },
};

const TOOLS = [
  { type: 'function', function: { name: 'bash', description: 'run shell', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } }, required: ['description', 'command'] } } },
  // 【2026-12-06】压测里 write 也是已声明的工具；PROSE_BADJSON 用它复现「非法 JSON 的内联调用」。
  { type: 'function', function: { name: 'write', description: 'write file', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
];

const frame = (t, fin = '') => `data:${JSON.stringify({ success: true, code: 0, data: { flowResult: { outContent: t, reasoningContent: '', finishReason: fin, modelType: 'huoshan_deepseek_v4_1_flash' } } })}\n\n`;

function startMock() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (!req.url.includes('/chat/v2/add')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data: { modelList: [{ modelType: 'huoshan_deepseek_v4_1_flash', description: 'DS', defaultMode: 1 }] } }));
      }
      const m = /用例=([A-Z0-9_]+)/.exec(body);
      const c = CASES[m?.[1]] || CASES.PROSE_CALL;
      // 真实上游是"每帧发到目前为止的全文"，这里照同形态发，避免增量跟踪器失真
      const frames = [];
      let acc = '';
      for (const piece of c.chunks) { acc += piece; frames.push(acc); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let i = 0;
      const tick = () => {
        if (i >= frames.length) { res.write(frame(frames[frames.length - 1], 'stop')); return res.end(); }
        res.write(frame(frames[i++]));
        setTimeout(tick, 3);
      };
      tick();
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

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcloud-toolmark-'));
  fs.copyFileSync(SRC, path.join(tmp, 'server.mjs'));
  const label = path.join(REPO, 'app-label.mjs');
  if (fs.existsSync(label)) fs.copyFileSync(label, path.join(tmp, 'app-label.mjs'));

  const mock = await startMock();
  const mockPort = mock.address().port;
  const port = await freePort();
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    authorization: 'Basic dGVzdDp0ZXN0', account: '00000000000', userId: '1',
    host: '127.0.0.1', port, baseUrl: `http://127.0.0.1:${mockPort}`,
    model: 'deepseek-v4.1-flash', sessionId: '', apiKey: '',
  }, null, 1));

  const child = spawn(process.execPath, ['server.mjs'], { cwd: tmp, env: { ...process.env, SESSION_BIND: '0', SESSION_DELTA: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  const ready = async () => {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${base}/health`); if (r.ok) return true; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  const failures = [];
  try {
    if (!await ready()) throw new Error('代理没起来：\n' + log.slice(-800));

    for (const [name, c] of Object.entries(CASES)) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, session_id: '', tools: TOOLS,
          messages: [{ role: 'user', content: `用例=${name} 构建一个 jar` }] }),
      });
      const raw = await res.text();
      let text = '', calls = 0;
      for (const ln of raw.split('\n')) {
        if (!ln.startsWith('data:')) continue;
        const p = ln.slice(5).trim();
        if (!p || p === '[DONE]') continue;
        let j; try { j = JSON.parse(p); } catch { continue; }
        const d = j.choices?.[0]?.delta || {};
        if (d.content) text += d.content;
        for (const t of d.tool_calls || []) if (t.function?.name) calls++;
      }
      const plain = text.replace(/\u200b/g, '');
      const hasRaw = /<tool_call|<｜|<｜DSML｜/.test(plain);
      const shown = /<\u200btool_call/.test(text);
      const problems = [];
      if (c.expect.calls !== undefined && calls !== c.expect.calls) problems.push(`调用数 ${calls} ≠ ${c.expect.calls}`);
      if (c.expect.noBareJson && /\{"id"\s*:\s*"call_/.test(text)) problems.push('正文里残留了裸 JSON 调用');
      if (c.expect.noMarkup && hasRaw) problems.push('正文里出现了裸工具标记');
      if (c.expect.keeps && !text.includes(c.expect.keeps)) problems.push(`正文缺少「${c.expect.keeps}」`);
      if (c.expect.shownAsText && !shown) problems.push('该按文本显示的标记被吞了');
      if (c.expect.notShownAsText && shown) problems.push('超长工具块被显示成了文本（会泄漏调用原文）');
      if (c.expect.empty && text.trim()) problems.push(`正文应为空，实际 ${text.length} 字`);
      const mark = problems.length ? '❌' : '✅';
      console.log(`${mark} ${name.padEnd(15)} 正文=${String(text.length).padStart(4)}字 调用=${calls}${problems.length ? '  ← ' + problems.join('；') : ''}`);
      if (problems.length) failures.push(`${name}: ${problems.join('；')}`);
    }
  } finally {
    try { child.kill(); } catch {}
    try { mock.close(); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  console.log(failures.length ? `\n失败 ${failures.length} 项` : '\n全部通过');
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error('测试自身异常:', e.message); process.exit(1); });
