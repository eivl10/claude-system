// deleg-gate.js: счётчик соло-вызовов основной сессии на один ход владельца.
// UserPromptSubmit: сброс счётчика и короткое напоминание. Слово /solo в промпте выключает подсказки на этот ход.
// PostToolUse: счёт вызовов без agy и Agent, подсказки на 4, 12 и 30 вызове с конкретным следующим шагом.
// PreToolUse: только при DELEG_MODE=deny. Один отказ на пороге 12 и один на 30, повторный вызов проходит.
// Порог 4, не 3: однострочная правка = Read + Edit + проверка = 3 вызова, на ней хук молчит.
// Режим оркестратора (orc): включается словом /orc, /super-orc или «скилл super-orc» в промпте либо загрузкой скилла orc или super-orc,
//   выключается «/orc off». Состояние живёт всю сессию. В нём: пороги 3, 6, 10 и дальше каждые 8 вызовов (после 30 тишины нет),
//   напоминание без «важный код — сама». Один отказ на крупную запись кода (Write/Edit свыше BIG_WRITE символов, не документ,
//   повтор по тому же пути проходит) включается DELEG_BIGWRITE=on, по умолчанию выключен: блокировку Edit владелец отклонял 14.10.
// Делегирование: тул Agent или Task, либо Bash или PowerShell с вызовом agy и ключом --print или -p, либо со сторожем agy-run.js (--name или --resume). Сбрасывает счётчик.
// Вызовы субагентов (поле agent_id в событии) пропускаются. Журнал: <state>/deleg-log.jsonl.
// Переменные для тестов: DELEG_STATE_DIR, DELEG_TMP_DIR. Режим по умолчанию nudge: работу не блокирует.
// 15.11.2026 (экономия токенов): вызовы из NOCOUNT (запись .md/.txt, чтение .md/.txt/.json/.jsonl/.log или Read с limit до 60, служебные тулы,
//   git status/diff/log/show, Test-Path/Get-Item/Get-ChildItem без -Recurse/Get-FileHash) не считаются и не сбрасывают счётчик; в журнал идёт {ev:'skip',counted:false,why}.
//   Запуск исполнителя (сброс) расширен только тулами mcp__ccd_session__start_session и mcp__opencode__delegate (они должны быть в matcher PostToolUse в settings.json);
//   для Bash и PowerShell остаётся старое узкое правило: agy-run.js с --name или --resume, agy с --print или -p.
//   Служебное сообщение на UserPromptSubmit (isServiceMessage из ctx-lib: уведомление фоновой задачи, тик таймера): счётчик сбрасывается как раньше, но напоминание не выводится.
// 09.12.2026: блок в режиме оркестратора (PreToolUse): после ORC_FREE своих рабочих вызовов подряд без помощника следующий отклоняется.
//   Рабочие: Read, Grep, Glob, Edit/Write не .md/.txt, NotebookEdit, Bash, PowerShell, jcodemunch, jdocmunch. Исключения старого skipReason здесь не действуют.
//   Счёт — файл claude-deleg-run-<sid>.txt, строка на вызов (дозапись, чтобы параллельные вызовы не проскакивали).
//   Обнуляют: запуск помощника, SubagentStop, новое сообщение владельца, уведомление фоновой задачи. Блок снимают «сам», /solo, /orc off.
//   Ошибка внутри блока пропускает вызов и пишет {ev:'error'} в журнал. Нужны записи PreToolUse и SubagentStop в settings.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
let isServiceMessage = () => false;
try { ({ isServiceMessage } = require('./ctx-lib')); } catch {}

const MODE = process.env.DELEG_MODE === 'deny' ? 'deny' : 'nudge';
const BIGWRITE = process.env.DELEG_BIGWRITE === 'on';
const BIG_WRITE = Number(process.env.DELEG_BIG_WRITE) || 1500;
const STATE_DIR = process.env.DELEG_STATE_DIR || path.join(os.homedir(), '.claude', 'state');
const TMP_DIR = process.env.DELEG_TMP_DIR || os.tmpdir();
const LEVELS = [4, 12, 30];
const LEVELS_ORC = [3, 6, 10];
const ORC_STEP = 8;
const COUNTED = /^(Bash|PowerShell|Read|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|mcp__jcodemunch__.+|mcp__jdocmunch__.+)$/;
const CODE_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|py|php|css|html?|sh|ps1|sql|go|rs|c|cpp|cs|java)$/i;
const ORC_SKILL = /^(super-)?orc$/i;

const REMINDER =
  'ДЕЛЕГИРОВАНИЕ (deleg-gate). Простое (разведка, чтение, логи, прогоны, сборка, тесты, правки по спеке) идёт в agy Гидроген через agy-run. ' +
  'Сама: однострочная правка, HANDOFF/FIXES/README, приёмка; логику и дизайн сериями до 3 вызовов, остаток agy Гидроген. ' +
  'Больше 3 вызовов подряд без agy: причину назови в ближайшем отчёте, отдельным сообщением не пиши; причины только такие: agy отказал (429 или два сбоя), однострочная правка, HANDOFF/FIXES/README, приёмка. «Нужен контекст», «правки небольшие» не причины. ' +
  'Jev вместо долгой работы: выбор исполнителя и приёмка — jev_classify и jev_verify, отбор из больше чем 5 — jev_rerank, 2–6 вариантов — jev_decide, длинный лог — jev_extract. Ответ с выводом (причина, что сказано в правилах, коде или журнале, предложение правки) — до отправки jev_verify по дословным цитатам.';

const REMINDER_ORC =
  'РЕЖИМ ОРКЕСТРАТОРА (deleg-gate). Ты раздаёшь, не делаешь: каждый твой вызов читает весь контекст по ставке твоей модели. ' +
  'Поиск, чтение, прогоны, цикл правка-прогон, код и правки по готовой спеке — agy Гидроген через agy-run. ' +
  'Тест спеки: задание записывается как «файл, что поменять, как проверить» без слов «придумай, выбери, спроектируй» — Гидроген, даже если код важный. ' +
  'Sonnet-субагент только для новая-логика, дизайн, Гидроген-сбой или слова владельца: сперва jev_classify по карточке и спеке, в промпте строка «Почему не Гидроген: <код>», иначе хук jev-gate откажет. ' +
  '«Важный код» причиной делать самой НЕ является. Сама: правка до 10 строк, приёмка (jev, git diff --stat), брифы, спеки, HANDOFF. ' +
  'Четвёртый свой рабочий вызов подряд без запуска исполнителя хук отклонит. ' +
  'Jev вместо долгой работы: выбор исполнителя и приёмка — jev_classify и jev_verify, отбор из больше чем 5 — jev_rerank, 2–6 вариантов — jev_decide, длинный лог — jev_extract. Ответ с выводом (причина, что сказано в правилах, коде или журнале, предложение правки) — до отправки jev_verify по дословным цитатам.';

const MSG = [
  (n) => `Соло-вызовов в этом ходе: ${n}, agy и Agent не было. Если это не однострочная правка, не HANDOFF, FIXES, README и не приёмка, отдай остаток agy Гидроген: ` +
    'бриф в файл docs/tmp-agy/prompt-<имя>.md, agy-run.js в фоне (скилл agy §2), куски параллельно, свой кусок делай, пока он идёт. ' +
    'Остаёшься соло: причину назови в ближайшем отчёте, отдельным сообщением не пиши; список причин: agy отказал (429 или два сбоя), однострочная правка, HANDOFF/FIXES/README, приёмка. «Нужен контекст», «правки небольшие» не причины.',
  (n) => `Соло-вызовов: ${n}, агентов 0. Раздай остаток по файлам. ` +
    'Остаток раздать нельзя — продолжай, причину назови в ближайшем отчёте, отдельным сообщением не пиши.',
  (n) => `Соло-вызовов: ${n}. Проверь, что осталось сделать; в чат об этом не пиши. ` +
    'Остаток, который делится по файлам, отдай agy параллельно.',
];

const MSG_ORC = [
  (n) => `Своих вызовов подряд: ${n}, исполнителей не было. Если это не мелочь (до 10 строк) и не приёмка, следующий вызов — запуск исполнителя: ` +
    'бриф в файл (цель, файлы, команда приёмки, «прочитай HANDOFF.md»), затем agy-run в фоне; Agent с model: sonnet только по коду причины после jev_classify. Цикл «правка → прогон» отдают целиком.',
  (n) => `Своих вызовов подряд: ${n}, исполнителей 0. Запусти исполнителя на остаток ` +
    'или продолжай по причине из §4 super-orc: мелочь, приёмка, слово владельца, отказ исполнителей; причину назови в ближайшем отчёте, отдельным сообщением не пиши. «Важный код», «нужен контекст», «правки небольшие» в списке нет.',
  (n) => `Своих вызовов подряд: ${n}. Остановись: что из сделанного было работой исполнителя? Остаток раздай: Гидроген — по готовой спеке и циклы прогонов, ` +
    'Sonnet — только новая-логика и дизайн по коду причины. В чат об этом не пиши.',
];

const DENY_REASON = (n) =>
  `ОТКАЗ deleg-gate: ${n} соло-вызовов в этом ходе без agy и Agent. Отдай следующий кусок агенту ` +
  'либо повтори вызов, повтор пройдёт; причину назови в ближайшем отчёте, отдельным сообщением не пиши.';

const DENY_BIG = (n) =>
  `ОТКАЗ deleg-gate (режим оркестратора): запись кода на ${n} символов. Крупный код пишет исполнитель: спека в файл (что, файлы, интерфейсы, команда приёмки) ` +
  'и agy Гидроген; Agent с model: sonnet только по коду причины после jev_classify. Повтор вызова по этому же пути пройдёт, если причина из списка «Сама» ' +
  '(мелочь, отказ исполнителей, слово владельца): причину назови в ближайшем отчёте, отдельным сообщением не пиши.';

// Переключатель запрета agy (владелец, 06.12.2026): всё сообщение целиком «аги выкл» или «аги вкл».
// Метку читают nav-guard.js (отказ на запуск) и AGY-sub/agy-run.js.
const AGY_BAN_FILE = path.join(STATE_DIR, 'agy-ban');
const AGY_TOGGLE = /^\s*\/?\s*аги\s+(выкл|вкл)\s*[.!]?\s*$/i;
const REMINDER_BAN =
  'ЗАПРЕТ АГИ (deleg-gate): владелец выключил agy. Не запускай agy и не предлагай его, все указания «отдай Гидрогену» из правил, скиллов, памяти и хуков не действуют. ' +
  'Простую работу делай сама. Claude-субагенты только в прежних случаях: новая-логика и дизайн по jev_classify, в промпте строка «Почему не Гидроген: <код>». ' +
  'Включает только владелец сообщением «аги вкл», метку запрета сама не трогай.';

// Кому отдавать работу: в блоке и в напоминании режима оркестратора.
const WHO_BAN =
  'разведка, чтение, поиск — Agent subagent_type «Explore» (Haiku); логи, прогоны, сборка, git, заливка — Agent subagent_type «general-purpose», model: haiku; ' +
  'код, дизайн, новая логика — Agent subagent_type «worker», model: sonnet, в промпте отдельной строкой «Почему не Гидроген: аги-выключен»';
const WHO_AGY =
  'поиск, чтение, прогоны, код по готовой спеке — agy Гидроген через agy-run; новая логика и дизайн — Agent «worker», model: sonnet, ' +
  'по коду причины после jev_classify';
const REMINDER_BAN_ORC =
  'ЗАПРЕТ АГИ, режим оркестратора (deleg-gate): agy не запускай и не предлагай. «Простую работу делай сама» здесь касается только мелочи. ' +
  'Работу раздавай Claude-помощникам: ' + WHO_BAN + '. Сама: мелочь (до 10 строк), решения, задания, приёмка. ' +
  'Четвёртый свой рабочий вызов подряд без запуска помощника хук отклонит. Включает Аги только владелец сообщением «аги вкл», метку запрета сама не трогай.';

const ORC_FREE = 3;
const ORC_WORK = /^(Read|Grep|Glob|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|mcp__jcodemunch__.+|mcp__jdocmunch__.+)$/;
// «сам» как указание владельца, а не любое слово «сам» в тексте («бот сам перезапустится» блок не снимает).
const SAM_VERB = '(?:сделай|делай|напиши|пиши|поправь|правь|исправь|почини|чини|работай|прочитай|проверь|разберись)';
const SAM_RE = new RegExp(
  '^\\s*сама?\\s*(?:[.!,:]|$)' +
  `|(?<![\\p{L}-])(?<!не )${SAM_VERB}\\s+(?:(?:это|всё|все)\\s+)?сама?(?![\\p{L}-])` +
  `|(?<![\\p{L}-])(?<!не )сама?\\s+(?:(?:это|всё|все)\\s+)?${SAM_VERB}(?![\\p{L}-])`, 'iu');

const DENY_ORC = (ban) =>
  `ОТКАЗ deleg-gate (режим оркестратора): уже ${ORC_FREE} своих рабочих вызова подряд без запуска помощника. Отдай работу: ${ban ? WHO_BAN : WHO_AGY}. ` +
  'Задание помощнику пиши в .md — эта запись не считается. Помощника запустить нельзя (лимит, ошибка запуска): остановись и скажи владельцу, ' +
  'блок снимают только его слова «сам», /solo или /orc off. Владелец задал вопрос и помощников запускать нельзя: отвечай по уже прочитанному.';

function isOrcWork(tool, ti) {
  if (!ORC_WORK.test(tool) || isDelegation(tool, ti)) return false;
  if (/^(Write|Edit|MultiEdit)$/.test(tool) && DOC_WRITE_EXT.test(String((ti && ti.file_path) || ''))) return false;
  // ожидание пачки помощников — не своя работа
  if ((tool === 'Bash' || tool === 'PowerShell') && /agy-wait\.js/.test(String((ti && ti.command) || ''))) return false;
  return true;
}

// Номер вызова в текущей серии: дозаписать свою метку и найти её место.
function takeSlot(file) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(file, token + '\n');
  return fs.readFileSync(file, 'utf8').split('\n').indexOf(token) + 1;
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

// Не считаются и не сбрасывают счётчик (см. шапку). Проверяются ПОСЛЕ isDelegation: запуск исполнителя всегда сбрасывает.
const NOCOUNT_TOOLS = /^(ToolSearch|Skill|AskUserQuestion|SendUserFile|ScheduleWakeup|ReadNotifications)$/;
const NOCOUNT_PREFIX = /^mcp__(jev__|ccd_|scheduled-tasks__|claude-artifacts__|visualize__|terminal__)/;
const NOCOUNT_MCP = /^mcp__(jdocmunch__(doc_resolve_repo|index_local)|jcodemunch__(resolve_repo|index_folder))$/;
const LAUNCH_TOOLS = /^(mcp__ccd_session__start_session|mcp__opencode__delegate)$/;
const DOC_WRITE_EXT = /\.(md|txt)$/i;
const DOC_READ_EXT = /\.(md|txt|json|jsonl|log)$/i;
const READ_SMALL = 60;
const GIT_RO = /^\s*git(\s+(status|diff|log|show)|\s+-C\s+("[^"]*"|'[^']*'|\S+)\s+(status|diff|log|show|fetch|rev-list))(?![\w-])/i;
const PS_RO_CMDLET = /^(Test-Path|Get-Item|Get-ChildItem|Get-FileHash)(?![\w-])/i;
// форматирующие стадии конвейера допускаются: они ничего не делают с файлами
const PS_RO_STAGE = /^(Select-Object|Format-Table|Format-List|Out-String|Sort-Object|Measure-Object|Where-Object)(?![\w-])/i;
const PS_RECURSE = /\s-r(e(c(u(r(s(e)?)?)?)?)?)?(?=[\s:]|$)/i;

// Команда оболочки только читает: git status|diff|log|show... либо целиком Test-Path/Get-Item/Get-ChildItem (без -Recurse)/Get-FileHash.
function isReadOnlyCmd(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return false;
  if (GIT_RO.test(c)) return true;
  if (/>|`/.test(c) || PS_RECURSE.test(c)) return false;
  const segs = c.split(/\|\||&&|[;|\r\n]+/).map((s) => s.trim()).filter(Boolean);
  return segs.length > 0 && segs.every((s) => PS_RO_CMDLET.test(s) || PS_RO_STAGE.test(s)) && segs.some((s) => PS_RO_CMDLET.test(s));
}

// Причина, по которой вызов не считается, либо null.
function skipReason(tool, ti) {
  const fp = String((ti && ti.file_path) || '');
  if (NOCOUNT_TOOLS.test(tool)) return 'service-tool';
  if (NOCOUNT_PREFIX.test(tool) || NOCOUNT_MCP.test(tool)) return 'service-mcp';
  if (/^(Write|Edit|MultiEdit)$/.test(tool) && DOC_WRITE_EXT.test(fp)) return 'doc-write';
  if (tool === 'Read') {
    if (DOC_READ_EXT.test(fp)) return 'doc-read';
    if (ti && ti.limit != null && ti.limit !== '' && Number(ti.limit) <= READ_SMALL) return 'read-small';
  }
  if ((tool === 'Bash' || tool === 'PowerShell') && isReadOnlyCmd(ti && ti.command)) return 'readonly-cmd';
  return null;
}

function isDelegation(tool, ti) {
  if (tool === 'Agent' || tool === 'Task') return true;
  if (LAUNCH_TOOLS.test(tool)) return true;
  if (tool !== 'Bash' && tool !== 'PowerShell') return false;
  const cmd = String((ti && ti.command) || '');
  if (/agy-quota-gate|cred-switch/.test(cmd)) return false;
  if (/agy-run\.js["']?\s[\s\S]*--(name|resume)\b/.test(cmd)) return true;
  // 16.11.2026: широкое правило «любое упоминание agy» убрано (сбрасывало счётчик на echo/git commit/ls со словом agy); узкое старое правило выше ловит настоящие запуски.
  return /(^|[\s;&|"'`(\\/])agy(\.exe)?\s/.test(cmd) && /(--print|(^|\s)-p[= ])/.test(cmd);
}

function levelOf(calls, orc) {
  if (!orc) return LEVELS.filter((n) => calls >= n).length;
  const base = LEVELS_ORC.filter((n) => calls >= n).length;
  const last = LEVELS_ORC[LEVELS_ORC.length - 1];
  return calls >= last ? base + Math.floor((calls - last) / ORC_STEP) : base;
}

function writeSize(tool, ti) {
  if (tool === 'Write') return String(ti.content || '').length;
  if (tool === 'Edit') return String(ti.new_string || '').length;
  return (Array.isArray(ti.edits) ? ti.edits : []).reduce((a, e) => a + String((e && e.new_string) || '').length, 0);
}

function out(event, extra) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...extra } }));
}

function main(inp) {
  const ev = inp.hook_event_name;
  // SubagentStop приходит с agent_id, поэтому разбирается здесь, а не отсекается как вызов субагента.
  if (ev !== 'SubagentStop' && (inp.agent_id || /[\\/]subagents[\\/]/.test(String(inp.transcript_path || '')))) return;
  const sid = String(inp.session_id || 'nosession').replace(/[^\w-]/g, '');
  const stFile = path.join(TMP_DIR, `claude-deleg-${sid}.json`);
  const fresh = () => ({ calls: 0, level: 0, solo: false, denied: 0, delegations: 0 });
  const st = { ...fresh(), orc: false, bigDenied: {}, ...(readJson(stFile) || {}) };
  const save = () => { try { fs.writeFileSync(stFile, JSON.stringify(st)); } catch {} };
  const log = (o) => {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.appendFileSync(path.join(STATE_DIR, 'deleg-log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), sid, ...o }) + '\n');
    } catch {}
  };
  const tool = String(inp.tool_name || '');
  const ti = inp.tool_input || {};
  const runFile = path.join(TMP_DIR, `claude-deleg-run-${sid}.txt`);
  const resetRun = () => { try { fs.rmSync(runFile, { force: true }); } catch (e) { log({ ev: 'error', where: 'reset-run', error: String(e.message) }); } };

  // Помощник отчитался: на приёмку снова ORC_FREE вызовов.
  if (ev === 'SubagentStop') {
    if (st.delegations > 0) { resetRun(); log({ ev: 'helper-done' }); }
    return;
  }

  if (ev === 'UserPromptSubmit') {
    const p = String(inp.prompt || '');
    // служебное событие: режимы /solo и /orc из его текста не читаем (в уведомлении они могут быть лишь цитатой)
    const svc = isServiceMessage(p);
    // «сам» и /solo действуют до следующего сообщения владельца; служебные события их не отменяют.
    const solo = svc ? !!st.solo : (/(^|\s)\/solo(\s|$)/.test(p) || SAM_RE.test(p));
    // таймерные тики серию не обнуляют, уведомление фоновой задачи (отчёт помощника) — обнуляет
    if (!svc || p.includes('<task-notification>')) resetRun();
    let orc = !!st.orc;
    if (svc) { /* режим оркестратора не меняем */ }
    else if (/(^|\s)\/orc\s+off\b/i.test(p)) orc = false;
    else if (/(^|[\s"'«(>])\/(super-)?orc(?![\w-])/i.test(p) || /(скилл|skill)\s+super-orc/i.test(p)) orc = true;
    if (orc !== !!st.orc) log({ ev: orc ? 'orc-on' : 'orc-off', via: 'prompt' });
    Object.assign(st, fresh(), { solo, delegations: st.delegations, orc, bigDenied: st.bigDenied });
    save();
    log(svc ? { ev: 'reset', solo, orc, service: true } : { ev: 'reset', solo, orc });
    if (svc) return;
    const toggle = p.match(AGY_TOGGLE);
    if (toggle) {
      const off = toggle[1].toLowerCase() === 'выкл';
      let done = true;
      try {
        if (off) {
          fs.mkdirSync(STATE_DIR, { recursive: true });
          fs.writeFileSync(AGY_BAN_FILE, `Запрет agy включён ${new Date().toISOString()} командой владельца «аги выкл».\n`);
        } else fs.rmSync(AGY_BAN_FILE, { force: true });
      } catch { done = false; }
      log({ ev: off ? 'agy-ban-on' : 'agy-ban-off', done });
      const state = !done ? 'ПЕРЕКЛЮЧИТЬ НЕ УДАЛОСЬ, скажи это владельцу.'
        : off ? 'Аги ВЫКЛЮЧЕН.' : 'Аги ВКЛЮЧЁН, запрет снят, прежние правила делегирования действуют.';
      out(ev, { additionalContext: `Команда владельца выполнена хуком deleg-gate: ${state} Ответь одной короткой строкой, ничего не запускай. ${off && done ? (orc ? REMINDER_BAN_ORC : REMINDER_BAN) : ''}` });
      return;
    }
    if (fs.existsSync(AGY_BAN_FILE)) { out(ev, { additionalContext: orc && !solo ? REMINDER_BAN_ORC : REMINDER_BAN }); return; }
    out(ev, { additionalContext: solo ? 'Режим /solo на этот ход: подсказки и блок deleg-gate выключены.' : (orc ? REMINDER_ORC : REMINDER) });
    return;
  }

  if (ev === 'PostToolUse') {
    if (tool === 'Skill' && ORC_SKILL.test(String(ti.skill || ''))) {
      if (!st.orc) {
        st.orc = true; save(); resetRun(); log({ ev: 'orc-on', via: 'skill' });
        if (!st.solo && fs.existsSync(AGY_BAN_FILE)) out(ev, { additionalContext: REMINDER_BAN_ORC });
      }
      return;
    }
    if (isDelegation(tool, ti)) {
      st.calls = 0; st.level = 0; st.denied = 0; st.delegations += 1;
      save();
      resetRun();
      log({ ev: 'delegation', tool });
      return;
    }
    const why = skipReason(tool, ti);
    if (why) { log({ ev: 'skip', counted: false, why, tool }); return; }
    if (!COUNTED.test(tool)) return;
    st.calls += 1;
    let msg = null;
    if (!st.solo && !fs.existsSync(AGY_BAN_FILE)) {
      const lv = levelOf(st.calls, st.orc);
      if (lv > st.level) { st.level = lv; msg = (st.orc ? MSG_ORC[Math.min(lv, 3) - 1] : MSG[lv - 1])(st.calls); }
    }
    save();
    if (msg) { log({ ev: 'nudge', level: st.level, calls: st.calls, orc: st.orc }); out(ev, { additionalContext: msg }); }
    return;
  }

  if (ev === 'PreToolUse') {
    if (st.solo) return;
    if (st.orc && isOrcWork(tool, ti)) {
      try {
        const n = takeSlot(runFile);
        if (n > ORC_FREE) {
          const ban = fs.existsSync(AGY_BAN_FILE);
          log({ ev: 'deny-orc', n, tool, ban });
          out(ev, { permissionDecision: 'deny', permissionDecisionReason: DENY_ORC(ban) });
          return;
        }
      } catch (e) {
        log({ ev: 'error', where: 'orc-block', tool, error: String(e.message) });
        return;
      }
    }
    if (st.orc && BIGWRITE && /^(Write|Edit|MultiEdit)$/.test(tool)) {
      const fp = String(ti.file_path || '');
      const n = writeSize(tool, ti);
      if (n > BIG_WRITE && CODE_EXT.test(fp) && !(st.bigDenied && st.bigDenied[fp])) {
        st.bigDenied = { ...(st.bigDenied || {}), [fp]: true };
        save();
        log({ ev: 'deny-big', path: fp, chars: n });
        out(ev, { permissionDecision: 'deny', permissionDecisionReason: DENY_BIG(n) });
        return;
      }
    }
    if (MODE === 'deny') {
      if (isDelegation(tool, ti) || !COUNTED.test(tool) || skipReason(tool, ti)) return;
      const need = st.calls >= LEVELS[2] - 1 ? 2 : st.calls >= LEVELS[1] - 1 ? 1 : 0;
      if (st.denied < need) {
        st.denied = need;
        save();
        log({ ev: 'deny', calls: st.calls + 1 });
        out(ev, { permissionDecision: 'deny', permissionDecisionReason: DENY_REASON(st.calls + 1) });
      }
    }
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  try { main(JSON.parse(raw)); } catch (e) {
    // вызов не блокируется (пустой вывод, код 0), но сбой виден в журнале
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.appendFileSync(path.join(STATE_DIR, 'deleg-log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ev: 'error', where: 'main', error: String((e && e.message) || e) }) + '\n');
    } catch {}
  }
});
