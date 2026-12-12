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

// 6) apiKey 默认 sk- 前缀（改完复原）
const origKey = String(CFG.apiKey || '');
check('apiKey 掩码带 sk- 前缀', !st.apiKeySet || /^sk-/.test(st.apiKeyMasked), `masked=${st.apiKeyMasked}`);
await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ apiKey: 'plain-test-key' }),
});
const st2 = await (await fetch(BASE + '/setup/state')).json();
check('保存裸 key 会自动补 sk-', /^sk-/.test(st2.apiKeyMasked), `masked=${st2.apiKeyMasked}`);
await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ apiKey: origKey }),
});

// 7) token 展示系数可调（改完复原）
check('state 暴露 usageScale', Number.isFinite(st.usageScale) && st.usageScale > 0, `usageScale=${st.usageScale}`);
const badScale = await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ usageScale: 99 }),
});
check('非法 usageScale → 400', badScale.status === 400, `status=${badScale.status}`);
const setScale = await (await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ usageScale: 3 }),
})).json();
const st3 = await (await fetch(BASE + '/setup/state')).json();
check('usageScale 可热改', setScale.ok === true && st3.usageScale === 3, `changed=${JSON.stringify(setScale.changed)} now=${st3.usageScale}`);
await fetch(BASE + '/setup/config', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ usageScale: st.usageScale }),
});


// 8) 账号可用模型：state 带当前标记，/setup/models 能强制刷新
{
  const stM = await (await fetch(BASE + '/setup/state')).json();
  const models = stM.models || [];
  const cur = models.filter((m) => m.current).map((m) => m.code);
  check('state 带账号模型列表 + 当前标记',
    models.length > 0 && cur.length === 1 && cur[0] === stM.model,
    `count=${models.length} current=${cur.join(",")} source=${stM.modelsSource}`);
  check('模型来源标注（account/catalog）',
    stM.modelsSource === 'account' || stM.modelsSource === 'catalog',
    `source=${stM.modelsSource} updated=${stM.modelsUpdatedAt}`);
}
{
  const fresh = await (await fetch(BASE + '/setup/models')).json();
  check('GET /setup/models 强制刷新可用',
    fresh.ok === true && fresh.count > 0 && Array.isArray(fresh.models),
    `count=${fresh.count} ms=${fresh.ms} source=${fresh.source} current=${fresh.current}`);
  check('刷新结果只有一个「当前」', (fresh.models || []).filter((m) => m.current).length === 1);
  // 这个接口不按倍率计费，倍率字段不应再出现在任何 payload 里
  const stM2 = await (await fetch(BASE + '/setup/state')).json();
  const models2 = stM2.models || [];
  check('不再暴露 ratio 倍率', !models2.some((m) => 'ratio' in m) && !(fresh.models || []).some((m) => 'ratio' in m));
}

console.log(`\n==== ${pass}/${pass + fail} passed ====`);
process.exit(fail ? 1 : 0);
