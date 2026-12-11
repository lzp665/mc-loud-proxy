// 设置面板 API 自测：状态 / 掩码 / 参数校验 / 自检
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BASE = process.env.BASE || 'http://127.0.0.1:8787';

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// 1) 页面能打开且包含新卡片
const page = await fetch(BASE + '/setup');
const html = await page.text();
check('GET /setup 200', page.status === 200, `status=${page.status}`);
check('页面含访问密钥/管理令牌/运行参数/自检', /访问密钥/.test(html) && /管理令牌/.test(html) && /运行参数/.test(html) && /自检/.test(html));

// 2) 状态接口
const st = await (await fetch(BASE + '/setup/state')).json();
check('GET /setup/state ok', st.ok === true, JSON.stringify({ version: st.version, port: st.port, model: st.model, loopback: st.loopback }));
check('状态含模型列表', Array.isArray(st.models) && st.models.length > 0, `models=${(st.models || []).length}`);
check('apiKey 只返回掩码', st.apiKeySet ? (/…/.test(st.apiKeyMasked) && !html.includes(st.apiKeyMasked)) : true, `masked=${st.apiKeyMasked}`);
check('不返回完整 authorization', !JSON.stringify(st).includes('Basic '), '');

// 3) 参数校验：非法端口 / 非法 identityMode 必须 400
const badPort = await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ port: 99999 }),
});
check('非法端口 → 400', badPort.status === 400, `status=${badPort.status}`);
const badId = await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ identityMode: 'nope' }),
});
check('非法 identityMode → 400', badId.status === 400, `status=${badId.status}`);

// 4) 幂等保存：写入当前值，不应改变任何东西
const same = await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: st.model, port: st.port, identityMode: st.identityMode, forceLlm: st.forceLlm }),
});
const sameJson = await same.json();
check('保存当前值成功且无需重启', same.status === 200 && sameJson.ok === true && (sameJson.restartRequired || []).length === 0,
  `changed=${JSON.stringify(sameJson.changed)} restart=${JSON.stringify(sameJson.restartRequired)}`);

// 5) 自检接口
const test = await (await fetch(BASE + '/setup/test')).json();
check('GET /setup/test 上游可用', test.ok === true && test.count > 0, `count=${test.count} ms=${test.ms} err=${test.error || ''}`);

console.log(`\n==== ${pass}/${pass + fail} passed ====`);
process.exit(fail ? 1 : 0);
