#!/usr/bin/env node
/**
 * Windows 启动脚本的编码/结构回归测试。
 *
 * 为什么必须有：这套脚本踩过两次同一个坑——
 *   ① start.cmd 里写中文 → cmd.exe 按码页解码成乱码，字节里的 & | > 直接触发重定向，
 *      报错 "'用）' is not recognized as an internal or external command"；
 *   ② start.ps1 里写中文但没 BOM → PS 5.1 按 ANSI 解码，中文把后面的花括号吞掉，
 *      报错 "Missing closing }"。
 * 这两个都不是"风格问题"，是整个启动器直接不可用，所以钉成测试。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`✅ ${name}`); pass++; }
  catch (e) { console.log(`❌ ${name}\n     ${e.message}`); fail++; }
};

const read = (f) => fs.readFileSync(path.join(ROOT, f));
const hasBom = (b) => b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
const nonAsciiCount = (b) => b.reduce((n, x) => n + (x > 127 ? 1 : 0), 0);

t('start.cmd 纯 ASCII 且无 BOM', () => {
  const b = read('start.cmd');
  if (hasBom(b)) throw new Error('start.cmd 带了 BOM，cmd.exe 会把 @echo off 当成命令');
  const n = nonAsciiCount(b);
  if (n) throw new Error(`start.cmd 含 ${n} 个非 ASCII 字节（cmd.exe 按码页解码会炸）`);
});

t('start-hidden.vbs 纯 ASCII 且无 BOM', () => {
  const b = read('start-hidden.vbs');
  if (hasBom(b)) throw new Error('start-hidden.vbs 带了 BOM，VBS 宿主会报错');
  const n = nonAsciiCount(b);
  if (n) throw new Error(`start-hidden.vbs 含 ${n} 个非 ASCII 字节`);
});

t('start.ps1 必须是 UTF-8 with BOM（否则 PS 5.1 按 ANSI 解码中文会语法错）', () => {
  const b = read('start.ps1');
  if (!hasBom(b)) throw new Error('start.ps1 缺少 UTF-8 BOM：PS 5.1 会用 ANSI 解码，中文吞花括号');
});

t('start.ps1 能被 PowerShell 解析（真正的语法门）', () => {
  const p = path.join(ROOT, 'start.ps1').replace(/'/g, "''");
  const script = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${p}',[ref]$null,[ref]$e); ` +
    `if($e.Count){ $e[0].Message; exit 1 } else { 'parse ok' }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  if (r.error) throw new Error('无法调用 powershell.exe: ' + r.error.message);
  if (r.status !== 0) throw new Error('解析失败: ' + String(r.stdout || r.stderr).trim().slice(0, 300));
});

t('start.cmd 暴露的动作用齐（info/start/hidden/console/stop/restart/status/doctor/version/logs/open）', () => {
  const s = read('start.cmd').toString('ascii');
  for (const a of ['info', 'start', 'hidden', 'console', 'stop', 'restart', 'status', 'doctor', 'version', 'logs', 'open']) {
    if (!new RegExp(`"${a}"`, 'i').test(s)) throw new Error(`start.cmd 缺少动作 ${a}`);
  }
  if (!/:info\b/.test(s)) throw new Error('start.cmd 缺少 :info 标签（双击默认动作）');
});

t('start.ps1 的 info 会显示地址/apiKey/局域网，并过滤 Clash 的 198.18/198.19', () => {
  const s = read('start.ps1').toString('utf8');
  for (const k of ['本机 API', '局域网 API', 'API Key', '管理令牌', '设置页面']) {
    if (!s.includes(k)) throw new Error(`info 缺少「${k}」`);
  }
  if (!/198\.18\.\*/.test(s) || !/198\.19\.\*/.test(s)) throw new Error('未过滤 198.18/198.19 虚拟网段');
  if (!/Get-NetIPAddress/.test(s)) throw new Error('未取网卡地址');
});

t('start.ps1 的 stop 会校验 pid 归属（防误杀）', () => {
  const s = read('start.ps1').toString('utf8');
  if (!/not our server\) - skipped/.test(s)) throw new Error('缺少 pid 归属校验提示');
  if (!/CommandLine -like "\*server\.mjs\*"/.test(s)) throw new Error('没有校验命令行包含 server.mjs');
});

t('run-server.cmd 纯 ASCII 且无 BOM（真正的 server 进程）', () => {
  const b = read('run-server.cmd');
  if (hasBom(b)) throw new Error('run-server.cmd 带了 BOM');
  const n = nonAsciiCount(b);
  if (n) throw new Error(`run-server.cmd 含 ${n} 个非 ASCII 字节`);
  if (!/node "%~dp0server\.mjs"/.test(b.toString('ascii'))) throw new Error('没有真正的 node 启动行');
});

t('双击 = 把真实进程挂在本控制台（关窗口即停），并区别于后台模式', () => {
  const s = read('start.cmd').toString('ascii');
  // attached launch must go through run-server.cmd without detaching
  if (!/start "" \/b "%DIR%run-server\.cmd"/.test(s)) throw new Error('没有用 start /b 挂到当前控制台');
  if (!/ATTACHED=1/.test(s)) throw new Error('没有记录"本窗口启动"标记');
  if (!/This window OWNS the server: closing it stops the service\./.test(s))
    throw new Error('缺少"关窗口即停"的提示');
  if (!/already running - not started by this window -/.test(s))
    throw new Error('已在运行时应说明关窗口不影响');
  if (!/:hidden\b/.test(s)) throw new Error('缺少后台（detached）模式入口');
});

console.log(`\n==== ${pass}/${pass + fail} passed ====`);
if (fail) process.exit(1);
