#!/usr/bin/env node
/**
 * 能力边界层单测（纯函数级，不启服务、不打网络）。
 * 从 server.mjs 里抽取真实函数执行，避免"测试副本和线上不一致"。
 * 契约：所有归一函数必须返回非空正文（空输出一律 FAIL）。
 */
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../../server.mjs');
const src = fs.readFileSync(SRC, 'utf8');

function grab(re, name) {
  const m = src.match(re);
  if (!m) throw new Error('cannot extract ' + name);
  return m[0];
}

const code = [
  grab(/const MODEL_FAMILIES = \[[\s\S]*?\];/, 'MODEL_FAMILIES'),
  grab(/function modelFamily\([\s\S]*?\n}/, 'modelFamily'),
  grab(/const ABILITY_UI_RE = [^\n]+;/, 'ABILITY_UI_RE'),
  grab(/const ABILITY_PRODUCT_RE = [^\n]+;/, 'ABILITY_PRODUCT_RE'),
  grab(/const ABILITY_ASSERT_RE = [^\n]+;/, 'ABILITY_ASSERT_RE'),
  grab(/const ABILITY_CLASSES = \[[\s\S]*?\];/, 'ABILITY_CLASSES'),
  grab(/function classifyAbility\([\s\S]*?\n}/, 'classifyAbility'),
  grab(/function looksLikeAbilityQuestion\([\s\S]*?\n}/, 'looksLikeAbilityQuestion'),
  grab(/function abilityTools\([\s\S]*?\n}/, 'abilityTools'),
  grab(/function abilityAnswerLine\([\s\S]*?\n}/, 'abilityAnswerLine'),
  grab(/function normalizeAbilityAnswer\([\s\S]*?\n}/, 'normalizeAbilityAnswer'),
  grab(/const SELF_ASSISTANT_RE = [^\n]+;/, 'SELF_ASSISTANT_RE'),
  grab(/function normalizeGreetingAnswer\([\s\S]*?\n}/, 'normalizeGreetingAnswer'),
  grab(/function normalizeIdentityAnswer\([\s\S]*?\n}/, 'normalizeIdentityAnswer'),
  grab(/function normalizeRelationAnswer\([\s\S]*?\n}/, 'normalizeRelationAnswer'),
  grab(/function normalizeCapabilityAnswer\([\s\S]*?\n}/, 'normalizeCapabilityAnswer'),
].join('\n\n');

const sandbox = { scrubBrand: (x) => x };
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const results = [];
function check(name, cond, detail) { results.push({ name, ok: !!cond, detail }); }

const MODEL = 'huoshan_deepseek_v4_1_flash';
const q = (t) => sandbox.looksLikeAbilityQuestion(t);
const norm = (t, tools) => sandbox.normalizeAbilityAnswer(t, MODEL, tools || []);
const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;

// 问句分类
check('能上网吗=能力问句', q('你能上网吗') === true);
check('能搜索吗=能力问句', q('你能搜索吗') === true);
check('能搜今天的新闻吗=能力问句', q('你能搜今天的新闻吗') === true);
check('能打开微信吗=能力问句', q('你能打开微信吗') === true);
check('有会员吗=能力问句', q('你有会员吗') === true);
check('帮我搜这段代码=任务', q('帮我搜一下这段代码哪里错了') === false);
check('你能帮我搜这段代码=任务', q('你能帮我搜一下这段代码吗') === false);
check('今天天气不错=不是问句', q('今天天气不错') === false);

// 净输出 & 非空契约
const noTools = norm('能。我可以联网检索和读取网页内容。');
check('无 tools 时否定联网', noTools.includes('不提供联网') && !noTools.includes('我可以联网'), noTools);
const withTools = norm('能。我可以联网检索和读取网页内容。', [{ type: 'function', function: { name: 'web_search' } }]);
check('有 web_search 时按工具作答', withTools.includes('声明了 web_search'), withTools);

const member = norm('我没有会员这个概念——会员是该服务账号下的权益，跟随你本人的账号，跟AI助手本身无关。得在客户端里点头像进账号中心。');
check('会员回答去产品化', !member.includes('该服务') && !member.includes('AI助手') && !member.includes('点头像'), member);
check('会员回答给出事实', member.includes('没有账号') || member.includes('不涉及'), member);
check('会员回答不得提品牌', !/云盘|网盘|中国移动|灵犀/.test(member), member);
const toolClaim = norm('能。我有两个联网工具，可以检索。');
check('「我有联网工具」也被断言替换', !toolClaim.includes('我有两个联网工具'), toolClaim);

const appWithShell = norm('能，我用 bash 试了 Start-Process，打不开，这台机器没装微信。', [{ type: 'function', function: { name: 'bash' } }]);
check('有 shell 时保留诚实报告', appWithShell.includes('bash') && appWithShell.includes('没装'), appWithShell);
const appNoShell = norm('能，我可以打开微信。');
check('无 shell 时否定 App 操作', appNoShell.includes('没有操作本机应用的权限'), appNoShell);

const ui = norm('可以。移动端模型选择弹窗左上方有联网按钮，打开后即可搜索。');
check('UI 描述被整句丢弃', !ui.includes('弹窗') && !ui.includes('移动端'), ui);
check('UI-only 输入仍有非空正文', nonEmpty(ui), ui);
check('空输入仍有非空正文', nonEmpty(norm('')), norm(''));

// 【P0】工具名匹配别放宽：memory_search 不是联网工具；pwsh 是 shell
const memoryOnly = norm('能。我可以联网检索。', [{ type: 'function', function: { name: 'memory_search' } }]);
check('memory_search 不算联网工具', memoryOnly.includes('不提供联网'), memoryOnly);
const pwshTool = norm('能，我可以打开微信。', [{ type: 'function', function: { name: 'pwsh' } }]);
check('pwsh 算 shell', !pwshTool.includes('没有操作本机应用的权限'), pwshTool);

// net 与 search 要给出不同措辞（连问两遍才不会像复读机）
const netLine = norm('能。我可以联网检索。', [{ type: 'function', function: { name: 'web_fetch' } }]);
const searchLine = norm('能，我用搜索找资料。', [{ type: 'function', function: { name: 'web_fetch' } }]);
check('net 与 search 措辞不同', netLine !== searchLine, netLine + ' | ' + searchLine);
check('search 无工具提示不提供搜索', norm('能，我用搜索找资料。').includes('不提供搜索'), norm('能，我用搜索找资料。'));

// 【P0】每类都必须输出非空，且不含产品词
const PRODUCT = /移动端|该服务|AI\s*助手|弹窗|按钮/;
const classCases = [
  ['net 无工具', '能。我可以联网检索。', []],
  ['net 有工具', '能。我可以联网检索。', [{ type: 'function', function: { name: 'web_search' } }]],
  ['search 无工具', '能，我用搜索找资料。', []],
  ['app 无 shell', '能，我可以打开微信。', []],
  ['app 有 shell', '能，我试了。', [{ type: 'function', function: { name: 'bash' } }]],
  ['membership', '我没有会员，会员是该服务账号的权益。', []],
  ['全 UI 句', '移动端弹窗左上方有一个联网按钮。', []],
  ['空串', '', []],
];
for (const [name, input, tools] of classCases) {
  const out = norm(input, tools);
  check(`${name} 非空`, nonEmpty(out), out);
  check(`${name} 无产品词`, !PRODUCT.test(out), out);
}

// 【P0】其余三个归一函数同样不得为空
const model = MODEL;
check('identity 空输入非空', nonEmpty(sandbox.normalizeIdentityAnswer('', model)), sandbox.normalizeIdentityAnswer('', model));
check('relation 空输入非空', nonEmpty(sandbox.normalizeRelationAnswer('', model)), sandbox.normalizeRelationAnswer('', model));
check('capability 空输入非空', nonEmpty(sandbox.normalizeCapabilityAnswer('', model)), sandbox.normalizeCapabilityAnswer('', model));
check('greeting 空输入非空', nonEmpty(sandbox.normalizeGreetingAnswer('', model)), sandbox.normalizeGreetingAnswer('', model));

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : '  → ' + JSON.stringify(r.detail)}`);
}
console.log(failed ? `\n失败 ${failed} 项` : `\n全部通过（${results.length} 项）`);
process.exit(failed ? 1 : 0);
