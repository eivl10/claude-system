// Antigravity SessionStart: подаёт карточку проекта HANDOFF.md и проверки по датам файлов.
// Обёртка над handoff-start-core.js (точная копия хука Claude Code handoff-start.js, логика та же: указатель, папка проектов, режим .handoff-mode).
// Протокол Antigravity: JSON в stdin (conversationId, workspacePaths, ...), ответ {"injectSteps":[...]} в stdout.
// Модель получает карточку как systemMessage; владелец одной строкой «Передача проекта: ...» через metadata.user_markdown.
// Тихий провал: любая ошибка = пустой вывод. Проверка руками: echo {"workspacePaths":["<папка>"]} | node handoff-start-agy.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

setTimeout(() => process.exit(0), 9000).unref();

const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '');
const isSameOrInside = (child, parent) => {
  const c = norm(child).toLowerCase();
  const p = norm(parent).toLowerCase();
  return Boolean(c && p && (c === p || c.startsWith(p + '\\')));
};

// Определяет внутренний субагент Antigravity и внешний прогон agy-run: им не нужны карточка и хуки диалога.
function isSubagent(inp) {
  if (!inp || typeof inp !== 'object') return false;
  const text = String(inp.lastUserInput || '').trim();
  if (text.includes('ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ЭТОГО ЗАПУСКА')) return true;
  const tp = String(inp.transcriptPath || '').trim();
  if (tp && fs.existsSync(tp)) {
    try {
      const fd = fs.openSync(tp, 'r');
      const buf = Buffer.alloc(65536);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.slice(0, bytes).toString('utf8');
      if (/"type"\s*:\s*"USER_INPUT"/.test(head)) return false;
      if (/\[Message\]\s+timestamp=/.test(head) && /\bsender=/.test(head)) return true;
    } catch {}
  }
  if ('lastUserInput' in inp && !text) return true;
  return false;
}

// Достаёт папки из путей, упомянутых в первом сообщении владельца, чтобы выбрать нужный подпроект.
function resolveExistingDir(candidate) {
  let s = String(candidate || '').trim().replace(/^["'`]+|["'`,.;:!?)]+$/g, '');
  if (!s) return '';
  if (fs.existsSync(s)) {
    try { return fs.statSync(s).isFile() ? path.dirname(s) : s; } catch {}
  }
  // Если после имени файла или папки в строке остался текст, укорачиваем по пробелам справа налево.
  const parts = s.split(/\s+/);
  for (let i = parts.length - 1; i >= 1; i--) {
    const prefix = parts.slice(0, i).join(' ').replace(/["'`,.;:!?)]+$/, '');
    if (prefix.length < 4) break;
    if (fs.existsSync(prefix)) {
      try { return fs.statSync(prefix).isFile() ? path.dirname(prefix) : prefix; } catch {}
    }
  }
  return '';
}

function extractPromptDirs(inp) {
  const text = String((inp && inp.lastUserInput) || '');
  if (!text.trim()) return [];
  const bases = [inp.cwd, ...(inp.workspacePaths || [])].map(norm).filter(Boolean);
  const candidates = [];
  for (const m of text.matchAll(/["']([A-Za-z]:[\\/][^"'\r\n]+)["']/g)) candidates.push(m[1]);
  for (const m of text.matchAll(/([A-Za-z]:[\\/][^\r\n<>|"*?]+)/g)) candidates.push(m[1]);
  for (const m of text.matchAll(/(?:^|\s)([\wа-яёА-ЯЁ.\-]+(?:[\\/][\wа-яёА-ЯЁ.\-]+)*[\\/]HANDOFF\.md)\b/gi)) {
    for (const b of bases) candidates.push(path.join(b, m[1]));
  }
  const out = [];
  const seen = new Set();
  for (const raw of candidates) {
    const dir = resolveExistingDir(raw);
    if (!dir) continue;
    const explicitCard = /HANDOFF\.md/i.test(raw) && /^<VIBECODING>(\\|$)/i.test(norm(dir));
    if (!explicitCard && bases.length && !bases.some((b) => isSameOrInside(dir, b))) continue;
    const key = norm(dir).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm(dir));
    }
  }
  return out;
}

function readCard(cwd) {
  const core = path.join(__dirname, 'handoff-start-core.js');
  const out = execFileSync(process.execPath, [core, '--cwd', cwd, '--plain'], { encoding: 'utf8', timeout: 7000, windowsHide: true });
  return String(out || '').trim();
}

// Собирает карточку: { ctx, msg, promptDirs } или null. ctx идёт модели, msg это строка для владельца.
function build(inp) {
  if (isSubagent(inp)) return null;
  const promptDirs = extractPromptDirs(inp);
  const rawDirs = [...promptDirs];
  if (inp.cwd) rawDirs.push(String(inp.cwd));
  for (const w of inp.workspacePaths || []) rawDirs.push(String(w));
  const dirs = [];
  const seen = new Set();
  for (const d of rawDirs) {
    const nd = norm(d);
    const k = nd.toLowerCase();
    if (nd && !seen.has(k)) { seen.add(k); dirs.push(nd); }
  }
  for (const d of dirs) {
    if (!d || !fs.existsSync(d)) continue;
    let ctx = '';
    try { ctx = readCard(d); } catch { continue; }
    if (!ctx) continue;
    // Строку «скажи владельцу, какая карточка подана» ядро пишет для Claude; здесь её показывает сам хук.
    const idx = ctx.lastIndexOf('В первом ответе сессии одной короткой строкой скажи владельцу');
    let msg = '';
    if (idx >= 0) {
      const m = /«(Передача проекта:[\s\S]*?)»\s*Потом сразу/.exec(ctx.slice(idx));
      msg = m ? m[1] : '';
      ctx = ctx.slice(0, idx).trim();
    }
    return { ctx, msg, promptDirs };
  }
  return null;
}

// SessionStart: владельцу строка «Передача проекта: ...». Саму карточку модели подаёт PreInvocation (agy-hooks.js) на первом вызове:
// проверка 19.11.2026 показала, что в режиме agy -p вставка из SessionStart до модели не доходит, а из PreInvocation доходит.
function main(inp) {
  if (isSubagent(inp)) return null;
  const r = build(inp);
  if (!r || !r.msg) return null;
  return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: r.msg } } }] };
}

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    try {
      let inp = {};
      try { inp = JSON.parse(raw.replace(/^﻿/, '')); } catch {}
      const r = main(inp);
      // след в журнале для диагностики: что пришло на вход и подали ли карточку
      try { fs.appendFileSync(path.join(require('os').tmpdir(), 'agy-handoff-start.log'), JSON.stringify({ ts: new Date().toISOString(), inputKeys: Object.keys(inp), cwd: inp.cwd || null, workspacePaths: inp.workspacePaths || null, subagent: isSubagent(inp), served: !!r }) + '\n'); } catch {}
      if (r) process.stdout.write(JSON.stringify(r));
    } catch {}
  });
} else {
  module.exports = { main, build, isSubagent, extractPromptDirs };
}
