#!/usr/bin/env node
/**
 * 能力边界层单测（纯函数级，不启服务、不打网络）。
 * 从 server.mjs 里抽取真实函数执行，避免"测试副本和线上不一致"。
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
  grab(/const ABILITY_UI_RE = [^\n]+;/, 'ABILITY_UI_RE'),
  grab(/const ABILITY_PRODUCT_RE = [^\n]+;/, 'ABILITY_PRODUCT_RE'),
  grab(/const ABILITY_ASSERT_RE = [^\n]+;/, 'ABILITY_ASSERT_RE'),
  grab(/const ABILITY_CLASSES = \[[\s\S]*?\];/, 'ABILITY_CLASSES'),
  grab(/function classifyAbility\([\s\S]*?\n}/, 'classifyAbility'),
  grab(/function looksLikeAbilityQuestion\([\s\S]*?\n}/, 'looksLikeAbilityQuestion'),
  grab(/function abilityTools\([\s\S]*?\n}/, 'abilityTools'),
  grab(/function abilityAnswerLine\([\s\S]*?\n}/, 'abilityAnswerLine'),
  grab(/function normalizeAbilityAnswer\([\s\S]*?\n}/, 'normalizeAbilityAnswer'),
].join('\n\n');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const results = [];
function check(name, cond, detail) { results.push({ name, ok: !!cond, detail }); }

const q = (t) => sandbox.looksLikeAbilityQuestion(t);
const norm = (t, tools) => sandbox.normalizeAbilityAnswer(t, 'huoshan_deepseek_v4_1_flash', tools || []);

// 问句分类
check('能上网吗=能力问句', q('你能上网吗') === true);
check('能搜索吗=能力问句', q('你能搜索吗') === true);
check('能搜今天的新闻吗=能力问句', q('你能搜今天的新闻吗') === true);
check('能打开微信吗=能力问句', q('你能打开微信吗') === true);
check('有会员吗=能力问句', q('你有会员吗') === true);
check('帮我搜这段代码=任务', q('帮我搜一下这段代码哪里错了') === false);
check('你能帮我搜这段代码=任务', q('你能帮我搜一下这段代码吗') === false);
check('今天天气不错=不是问句', q('今天天气不错') === false);

// 联网：无 tools vs 有 web_search
const noTools = norm('能。我可以联网检索和读取网页内容。');
check('无 tools 时否定联网', noTools.includes('不提供联网') && !noTools.includes('我可以联网'), noTools);
const withTools = norm('能。我可以联网检索和读取网页内容。', [{ type: 'function', function: { name: 'web_search' } }]);
check('有 web_search 时按工具作答', withTools.includes('声明了 web_search') && !withTools.includes('不提供联网'), withTools);

// 会员：产品词与 UI 都要消失
const member = norm('我没有会员这个概念——会员是该服务账号下的权益，跟随你本人的账号，跟AI助手本身无关。得在客户端里点头像进账号中心。');
check('会员回答去产品化', !member.includes('该服务') && !member.includes('AI助手') && !member.includes('点头像'), member);
check('会员回答给出事实', member.includes('没有账号') || member.includes('不涉及'), member);

// 打开 App：有 shell 就保留诚实过程；没有 shell 才否定
const appWithShell = norm('能，我用 bash 试了 Start-Process，打不开，这台机器没装微信。', [{ type: 'function', function: { name: 'bash' } }]);
check('有 shell 时保留诚实报告', appWithShell.includes('bash') && appWithShell.includes('没装'), appWithShell);
const appNoShell = norm('能，我可以打开微信。');
check('无 shell 时否定 App 操作', appNoShell.includes('没有操作本机应用的权限'), appNoShell);

// UI 段落整句丢弃
const ui = norm('可以。移动端模型选择弹窗左上方有联网按钮，打开后即可搜索。');
check('UI 描述被整句丢弃', !ui.includes('弹窗') && !ui.includes('移动端') && ui.includes('不提供'), ui);

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : '  → ' + JSON.stringify(r.detail)}`);
}
console.log(failed ? `\n失败 ${failed} 项` : `\n全部通过（${results.length} 项）`);
process.exit(failed ? 1 : 0);
