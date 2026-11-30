// Antigravity: напоминания, превентивные барьеры PreToolUse, самопроверка. Режимы: pre-tool | pre-invocation | post-tool | stop.
// Протокол Antigravity: JSON в stdin, ответ JSON в stdout. Тихий провал (fail-open): любая ошибка = безопасный пропуск.
// Проверка руками: echo {"conversationId":"t1","lastUserInput":"привет"} | node agy-hooks.js pre-invocation
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const getTmp = () => process.env.AGY_HOOKS_TMP_DIR || os.tmpdir();
const getNow = () => {
  const raw = process.env.AGY_HOOKS_NOW;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return Date.now();
};
const isPreToolOff = () => process.env.AGY_PRETOOL === 'off';

// Имена тулов: в списке init они view_file / write_to_file / replace_file_content, а в потоке событий выполненных шагов write_file / read_file / edit_file. Берём оба набора.
const EDIT_TOOLS = /^(write_to_file|write_file|replace_file_content|multi_replace_file_content|edit_file|sed_file|notebook_edit)$/;
const SKIP_PATH = /[\\/](tmp-agy|scratchpad|Temp|brain|scratch|artifacts)[\\/]/i;
const WRITE_CMD = /\b(Set-Content|Add-Content|Copy-Item|Move-Item|Remove-Item|scp|rsync|sftp|git\s+(push|apply)|sed\s+-i)\b|(^|[;&|]\s*)(cp|mv)\s|curl[^\n]*\s-T\s/;
const HASH = /\b(Get-FileHash|sha256sum|md5sum|certutil\s+-hashfile)\b/i;
const TRIVIAL = /^\s*(echo|Write-(Host|Output)|ls|dir|cd|pwd|Get-Location|true|:)\b[^;&|]*$/i;
const READONLY_SEG = /^\s*(cd|chdir|Set-Location|grep|egrep|fgrep|rg|cat|head|tail|wc|ls|dir|type|find|stat|pwd|es(\.exe)?|Get-Content|gc|Select-String|Get-ChildItem|Test-Path|sed\s+-n|awk)\b/i;
const readOnly = (c) => c.split(/&&|\|\||;|\||\n/).filter((s) => s.trim()).every((s) => READONLY_SEG.test(s));

const VALVE = 3;
const POLL_LIMIT = 2;
const GRANT_MS = 30 * 60 * 1000;
const DUP_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 1_500_000;
const MAX_AUDIO_PER_CTX = 4;
const MAX_AUDIO_MAIN_TURN = 1;
const MAX_AUDIO_MAIN_CTX = 2;
const BIG_FILE_BYTES = 80_000;
const VERY_BIG_FILE_BYTES = 100_000;
const DUP_FILE_BYTES = 20_000;
const CTX_WARN_150 = 150_000;
const CTX_WARN_200 = 200_000;
const CTX_WARN_TOKENS = 250_000;
const COMPACT_MIN_CACHE = 100_000;
const SUBAGENT_WAVE_LIMIT = 12;
const STYLE_EVERY_N_TURNS = 5;

let _isSubagentFn = null;
function detectSubagent(inp, st) {
  if (st && st.subagent) return true;
  if (!_isSubagentFn) {
    try { ({ isSubagent: _isSubagentFn } = require('./handoff-start-agy.js')); } catch { _isSubagentFn = () => false; }
  }
  try { return Boolean(_isSubagentFn(inp)); } catch { return false; }
}

const MEDIA_EXT = /\.(mp3|wav|m4a|ogg|flac|aac|mp4|mov|webm|mkv)$/i;
const IMG_PDF_EXT = /\.(png|jpe?g|webp|gif|bmp|ico|tiff?|pdf)$/i;
const REASON_RE = /^[ \t]*(?:Почему тяжёлый|Почему не Flash|Причина)[ \t]*:[ \t]*(новая-логика|дизайн|Flash-сбой|слово-владельца)(?![\p{L}\p{N}_-])/imu;
const CLASSIFY_CLASS_RE = /classification\\*"\s*:\s*\\*"([^"\\]+)/g;
const GRANT_CLASSES_RE = /^(agy_тяжёлый|agy_heavy|claude_субагенты|opus|worker)$/i;

const STYLE = 'Стиль ответа владельцу (он не программист): первая строка — итог или прямой ответ простыми словами, без кода, имён файлов и терминов. ' +
  'Просьба к владельцу только если она есть: жирный заголовок **Жду от тебя:** и нумерованный список, каждый пункт — действие и «чтобы <цель>». Варианты маркерами и «мой выбор» пиши только при реальном выборе из решений, но не расписывай очевидные «да/нет» на простые вопросы о фактах. Если ничего не нужно, об этом не пиши. ' +
  'Сокращай только финальный текст ответа, не урезая анализ и проверки: на простой вопрос без просьбы о разборе отвечай в 1–3 строки без списка и без блока «Детали»; итог 1–2 строки, на пункт не больше 1–2 коротких фраз, не склеивай несколько фактов в один длинный абзац через запятую — дроби на короткие подпункты без сплошных полотен. ' +
  'Целевые файлы, с которыми владелец работает напрямую или которые нужно открыть и проверить, показывай кликабельной ссылкой [имя](file:///C:/путь) сразу в основном ответе. Технические имена файлов кода, скриптов, конфигов, команды, номера строк, вся информация, которая напрямую не относится к теме и не нужна владельцу — только в конце под сворачиваемым катом <details><summary>Детали</summary> и пустой строкой после </summary>; без технических деталей блок не выводи. ' +
  'Незнакомый термин расшифруй один раз. Без скобок в тексте ответа. Отчёт одним сообщением в конце, не по шагам. ' +
  'Файлы и пути в ответе — кликабельными ссылками [имя](file:///C:/путь), не в обратных кавычках. ' +
  'Код ищи через jcodemunch, доки через jdocmunch (вызов через call_mcp_tool), не view_file и grep_search по проиндексированному проекту. ' +
  'Необратимое (удаление, перезапись без копии, боевая БД, push --force, отправка наружу) — сначала предупреди и жди «да».';
const NOREG = 'no-regressions: это уже третья правка файлов за разговор. Прочитай скилл no-regressions: если файл есть в FIXES.md — сверь, не вернул ли ты старый баг; подтверждённый фикс запиши в FIXES.md.';
const VERIFY = (why) => `Самопроверка (раз на ход). ${why} Если запрос владельца был вопросом, просто скажи и остановись. Иначе по скиллу self-check запусти проверку командой, исправь только расхождение с запросом и дай строку «Проверено: <команда> → <итог>» или «Не проверено: <что, почему>». Зелёная проверка: стоп.`;

// Запуск из сторожа agy-run (Claude Code раздаёт работу Flash): сторож дописывает к брифу этот хвост. Таким запускам карточка проекта,
// напоминание стиля и возврат на самопроверку не нужны: узкий бриф, отчёт в файл, вопросов задать некому. Запуск с --no-footer так не узнать.
const AGY_RUN_MARK = 'ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ЭТОГО ЗАПУСКА';

const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const getCid = (inp) => String((inp && inp.conversationId) || 'nosession').replace(/[^\w-]/g, '') || 'nosession';
const stateFile = (inp) => path.join(getTmp(), `agy-hooks-${getCid(inp)}.json`);
const eventsFile = (inp) => path.join(getTmp(), `agy-hooks-events-${getCid(inp)}.jsonl`);
const sys = (text) => ({ systemMessage: { systemMessage: text } });

const load = (inp) => ({
  seq: 0,
  change: -1,
  evidence: -1,
  kind: '',
  blocked: false,
  edits: 0,
  noregSent: false,
  lastHash: '',
  turns: 0,
  grants: 0,
  grantUntil: 0,
  lastJevStep: -1,
  pendingJev: false,
  maxCacheSeen: 0,
  ctxWarned150: false,
  ctxWarned200: false,
  ctxWarned250: false,
  pendingDupWarn: '',
  pendingBigFileWarn: '',
  ...(rd(stateFile(inp)) || {}),
});

// Атомарная запись основного состояния через временный файл + renameSync с fallback на writeFileSync.
function save(inp, st) {
  const f = stateFile(inp);
  const data = JSON.stringify(st);
  const tmp = `${f}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(tmp, data, 'utf8');
    try {
      fs.renameSync(tmp, f);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      fs.writeFileSync(f, data, 'utf8');
    }
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.writeFileSync(f, data, 'utf8'); } catch {}
  }
}

function appendEvent(inp, obj) {
  try {
    const f = eventsFile(inp);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify({ ts: getNow(), ...obj }) + '\n', 'utf8');
  } catch {}
}

function readEvents(inp) {
  try {
    const f = eventsFile(inp);
    if (!fs.existsSync(f)) return [];
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object') out.push(o);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function eventsAfterLast(events, markerEv) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].ev === markerEv) return events.slice(i + 1);
  }
  return events;
}

function unwrapStr(v) {
  if (v === undefined || v === null) return '';
  let s = String(v);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return s;
}

function hasRangeArg(v) {
  if (v === undefined || v === null) return false;
  return unwrapStr(v).trim() !== '';
}

function normalizeCode(raw) {
  const l = String(raw || '').toLowerCase();
  if (l === 'flash-сбой') return 'Flash-сбой';
  if (l === 'слово-владельца') return 'слово-владельца';
  if (l === 'новая-логика') return 'новая-логика';
  if (l === 'дизайн') return 'дизайн';
  return raw;
}

function isPollTool(tool, args) {
  if (tool !== 'manage_task' && tool !== 'manage_subagents') return false;
  const act = unwrapStr((args && (args.Action ?? args.action)) || '').trim().toLowerCase();
  if (tool === 'manage_task') return act === '' || act === 'status' || act === 'list';
  return act === '' || act === 'list';
}

function resolveReadPath(inp, args) {
  const raw = args.Path ?? args.path ?? args.AbsolutePath ?? args.absolutePath ?? args.file_path;
  let s = unwrapStr(raw).trim().replace(/^["']+|["']+$/g, '');
  if (!s) return null;

  const isFileUrl = /^file:/i.test(s);
  let decoded = s;
  if (isFileUrl) {
    decoded = s.replace(/^file:\/\/(?:localhost)?/i, '');
    try { decoded = decodeURIComponent(decoded); } catch {}
    if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
    s = decoded;
  } else {
    try {
      if (/%[0-9A-Fa-f]{2}/.test(s)) decoded = decodeURIComponent(s);
    } catch {
      decoded = s;
    }
  }

  const toFull = (p) => (!path.isAbsolute(p) && inp && inp.cwd ? path.resolve(String(inp.cwd), p) : path.resolve(p));
  let fullPath = toFull(s);
  if (!isFileUrl && decoded !== s && !fs.existsSync(fullPath)) {
    const alt = toFull(decoded);
    if (fs.existsSync(alt)) fullPath = alt;
  }

  let normPath = path.normalize(fullPath);
  if (process.platform === 'win32' || /^[A-Za-z]:/.test(normPath)) {
    normPath = normPath.toLowerCase();
  }
  return { fullPath, normPath };
}

function readTailLines(filePath, maxBytes) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const len = Math.min(st.size, maxBytes);
    const offset = st.size - len;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, len, offset);
    } finally {
      fs.closeSync(fd);
    }
    let text = buf.slice(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl < 0) return [];
      text = text.slice(nl + 1);
    }
    return text.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function isJevClassifyStep(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.type === 'PLANNER_RESPONSE' || o.type === 'USER_INPUT' || o.type === 'SYSTEM_MESSAGE') return false;
  const explicitTool = unwrapStr(o.tool || o.tool_name || o.toolName || o.name || '');
  if (/jev_classify/i.test(explicitTool)) return true;
  const content = typeof o.content === 'string' ? o.content : JSON.stringify(o.content ?? '');
  if (!content.includes('jev_classify')) return false;
  if (/(?:^|\n)Showing lines \d+-\d+/.test(content)) return false;
  if (/(?:^|\n)Command exited with code \d+/.test(content)) return false;
  if (/"name"\s*:\s*"jev_classify"/.test(content) && !/"tool"\s*:\s*"jev_classify"/.test(content)) return false;
  return true;
}

// Читает хвост transcript.jsonl (64 КБ) и извлекает новые гранты jev_classify после lastStep.
function parseJevGrants(transcriptPath, lastStep = -1) {
  const result = { grants: 0, maxStep: lastStep, classes: [], found: 0 };
  try {
    const lines = readTailLines(transcriptPath, 65536);
    for (const line of lines) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      const step = typeof o.step_index === 'number' ? o.step_index : (typeof o.stepIdx === 'number' ? o.stepIdx : null);
      if (step === null || step <= lastStep) continue;
      if (!isJevClassifyStep(o)) continue;

      result.found += 1;
      if (step > result.maxStep) result.maxStep = step;

      const content = o.content === undefined || o.content === null
        ? ''
        : (typeof o.content === 'string' ? o.content : JSON.stringify(o.content));
      const scanText = content || JSON.stringify(o);
      const stepClasses = [];
      const re = new RegExp(CLASSIFY_CLASS_RE.source, 'g');
      let m;
      while ((m = re.exec(scanText)) !== null) {
        stepClasses.push(m[1]);
        result.classes.push(m[1]);
      }

      if (stepClasses.length > 0) {
        result.grants += stepClasses.filter((c) => GRANT_CLASSES_RE.test(c)).length;
      } else {
        const body = content.replace(/^(?:Created At|Completed At):[^\r\n]*(?:\r?\n|$)+/gm, '').trim();
        const isErr = o.status === 'ERROR' || Boolean(o.error) || /^Encountered error/i.test(body) || /"error"\s*:\s*(?!"?(?:null|false)\b|""\s*[,}])/i.test(body);
        if (body.length > 0 && !isErr) {
          result.grants += 1;
        }
      }
    }
  } catch {}
  return result;
}

function syncJevGrants(inp, st, now) {
  const tp = inp && inp.transcriptPath;
  if (!tp) return false;
  const lastStep = typeof st.lastJevStep === 'number' ? st.lastJevStep : -1;
  const parsed = parseJevGrants(tp, lastStep);
  if (parsed.found === 0) return false;
  if (now >= (st.grantUntil || 0)) st.grants = 0;
  st.grants = (st.grants || 0) + parsed.grants;
  if (parsed.grants > 0) st.grantUntil = now + GRANT_MS;
  st.lastJevStep = parsed.maxStep;
  return true;
}

function deny(inp, key, reason, events, maxDenies = VALVE) {
  const evs = events || readEvents(inp);
  const turnEvs = eventsAfterLast(evs, 'new_turn');
  const count = turnEvs.filter((e) => e.ev === 'deny' && e.key === key).length;
  if (Number.isFinite(maxDenies) && count >= maxDenies) {
    appendEvent(inp, { ev: 'valve', key });
    return { decision: 'allow' };
  }
  appendEvent(inp, { ev: 'deny', key });
  return { decision: 'deny', reason };
}

function parseToolArgs(tc) {
  if (!tc || !tc.args) return {};
  if (typeof tc.args === 'string') {
    try { return JSON.parse(tc.args) || {}; } catch { return {}; }
  }
  return typeof tc.args === 'object' ? tc.args : {};
}

function preTool(inp) {
  try {
    if (isPreToolOff()) return { decision: 'allow' };
    if (!inp || typeof inp !== 'object') return { decision: 'allow' };

    const now = getNow();
    const tc = inp.toolCall || {};
    const tool = String(tc.name || '');
    const args = parseToolArgs(tc);
    const st = load(inp);
    const isAgyRun = Boolean(st.agyRun || String(inp.lastUserInput || '').includes(AGY_RUN_MARK));
    if (isAgyRun && !st.agyRun) {
      st.agyRun = true;
      save(inp, st);
    }

    // А1 (опрос): manage_task (status/list/пусто) и manage_subagents (list/пусто)
    if (isPollTool(tool, args)) {
      const events = readEvents(inp);
      const streakEvs = eventsAfterLast(events, 'poll_reset');
      const pollCount = streakEvs.filter((e) => e.ev === 'poll').length;
      if (pollCount >= POLL_LIMIT) {
        return deny(
          inp,
          'poll:' + tool,
          `ОТКАЗ pre-tool: ${pollCount + 1}-й подряд опрос ${tool}. Не опрашивай в цикле: используй реактивное ожидание (закончи ход без вызова тулов — система разбудит сама при событии) или NotificationTimeoutSeconds в run_command. Start-Sleep запрещён.`,
          events
        );
      }
      appendEvent(inp, { ev: 'poll', name: tool });
      return { decision: 'allow' };
    }

    // А2 (файлы read_file / view_file)
    if (tool === 'read_file' || tool === 'view_file') {
      const resolved = resolveReadPath(inp, args);
      if (!resolved) return { decision: 'allow' };
      const { fullPath, normPath } = resolved;
      let stat;
      try {
        if (!fs.existsSync(fullPath)) return { decision: 'allow' };
        stat = fs.statSync(fullPath);
        if (!stat.isFile()) return { decision: 'allow' };
      } catch {
        return { decision: 'allow' };
      }

      const ext = path.extname(fullPath).toLowerCase();
      if (MEDIA_EXT.test(ext)) {
        if (stat.size > MAX_MEDIA_BYTES) {
          return deny(
            inp,
            'media_size:' + normPath,
            `ОТКАЗ pre-tool: файл ${path.basename(fullPath)} размером ${Math.round(stat.size / 1024)} КБ (> 1.5 МБ). Не грузи аудио/видео > 1.5 МБ целиком, нарежь фрагменты <= 60-90 сек в scratch/ через ffmpeg.`
          );
        }
        const isSub = detectSubagent(inp, st);
        const events = readEvents(inp);
        const afterCompact = eventsAfterLast(events, 'compact_reset');
        const audioCount = afterCompact.filter((e) => e.ev === 'audio').length;
        if (!isSub && !isAgyRun) {
          const turnEvs = eventsAfterLast(events, 'new_turn');
          const mainTurnAudio = turnEvs.filter((e) => e.ev === 'audio').length;
          if (mainTurnAudio >= MAX_AUDIO_MAIN_TURN) {
            return deny(
              inp,
              'audio_main_turn',
              `ОТКАЗ pre-tool: в основном чате разрешён максимум ${MAX_AUDIO_MAIN_TURN} аудио/видеофайл за ход. Для прослушки пакета делегируй лёгкому субагенту (invoke_subagent с Model: "flash").`,
              events
            );
          }
          if (audioCount >= MAX_AUDIO_MAIN_CTX) {
            return deny(
              inp,
              'audio_main_ctx',
              `ОТКАЗ pre-tool: в основном чате уже загружено ${MAX_AUDIO_MAIN_CTX} аудиофайла. Делегируй прослушку лёгкому субагенту (Model: "flash").`,
              events
            );
          }
        } else if (audioCount >= MAX_AUDIO_PER_CTX) {
          return deny(
            inp,
            'audio_count',
            `ОТКАЗ pre-tool: достигнут лимит аудио на контекст (макс ${MAX_AUDIO_PER_CTX} файла). Запиши результат в файл и запусти нового слушателя.`,
            events
          );
        }
        appendEvent(inp, { ev: 'audio', path: normPath });
        return { decision: 'allow' };
      }

      if (IMG_PDF_EXT.test(ext)) {
        return { decision: 'allow' };
      }

      const hasRange =
        hasRangeArg(args.StartLine ?? args.startLine) ||
        hasRangeArg(args.EndLine ?? args.endLine) ||
        hasRangeArg(args.ByteOffset ?? args.byteOffset);

      if (!hasRange) {
        const logDupRead = () => {
          if (stat.size <= DUP_FILE_BYTES) return;
          const sha1 = crypto.createHash('sha1').update(normPath).digest('hex');
          const logPath = path.join(getTmp(), `agy-hooks-reads-${sha1}.log`);
          let recent = 0;
          try {
            if (fs.existsSync(logPath)) {
              const cutoff = now - DUP_WINDOW_MS;
              const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
              for (const l of lines) {
                const t = Number(l.trim());
                if (Number.isFinite(t) && t >= cutoff && t <= now + 60_000) recent += 1;
              }
            }
          } catch {}
          if (recent >= 3) {
            st.pendingDupWarn = path.basename(fullPath);
            save(inp, st);
          }
          try {
            fs.mkdirSync(path.dirname(logPath), { recursive: true });
            fs.appendFileSync(logPath, String(now) + '\n', 'utf8');
          } catch {}
        };

        if (stat.size > BIG_FILE_BYTES) {
          const isVeryBig = stat.size > VERY_BIG_FILE_BYTES;
          if (isAgyRun && !isVeryBig) {
            st.pendingBigFileWarn = `${path.basename(fullPath)} (${Math.round(stat.size / 1024)} КБ)`;
            save(inp, st);
            logDupRead();
            return { decision: 'allow' };
          }
          const events = readEvents(inp);
          const res = deny(
            inp,
            'big:' + normPath,
            `ОТКАЗ pre-tool: файл ${path.basename(fullPath)} размером ${Math.round(stat.size / 1024)} КБ (> ${isVeryBig ? '100' : '80'} КБ) запрашивается целиком без StartLine, EndLine и ByteOffset. Укажи диапазон строк, используй jcodemunch/jdocmunch/rg или короткий Python-скрипт по ключам.`,
            events,
            isVeryBig ? Infinity : VALVE
          );
          if (res.decision === 'allow') {
            logDupRead();
          }
          return res;
        }

        logDupRead();
      }
      return { decision: 'allow' };
    }

    // В (call_mcp_tool: запрет массовой выгрузки списков репозиториев)
    if (tool === 'call_mcp_tool') {
      const target = unwrapStr(args.ToolName ?? args.toolName ?? args.name ?? '').trim();
      if (target === 'doc_list_repos') {
        return deny(
          inp,
          'mcp:doc_list_repos',
          'ОТКАЗ pre-tool: doc_list_repos выгружает список 50+ репозиториев (~34 КБ). Используй call_mcp_tool jdocmunch / doc_resolve_repo с путём проекта.'
        );
      }
      if (target === 'list_repos') {
        return deny(
          inp,
          'mcp:list_repos',
          'ОТКАЗ pre-tool: list_repos выгружает все репозитории. Используй call_mcp_tool jcodemunch / resolve_repo с путём проекта.'
        );
      }
      return { decision: 'allow' };
    }

    // Г (run_command: запрет Start-Sleep и чтения логов целиком через Get-Content)
    if (tool === 'run_command') {
      const cmd = unwrapStr(args.CommandLine ?? args.command ?? '');
      if (/(?:^|[;&|\n])\s*(?:Start-Sleep\b|sleep\s+\d+|timeout\s+\/t\s+\d+)/i.test(cmd)) {
        return deny(
          inp,
          'cmd:sleep',
          'ОТКАЗ pre-tool: Start-Sleep / sleep запрещён для ожидания задач. Используй schedule или реактивное ожидание.'
        );
      }
      if (
        /\b(?:Get-Content|gc|cat|type)\b/i.test(cmd) &&
        /(?:steps[\\/]\d+[\\/]output\.txt|\.log\b)/i.test(cmd) &&
        !/-(?:Tail|TotalCount|First|Last|Head)\b|\b(?:Select-String|head|tail)\b/i.test(cmd)
      ) {
        return deny(
          inp,
          'cmd:biglog',
          'ОТКАЗ pre-tool: не читай лог или output.txt целиком через Get-Content. Используй Select-String, -Tail N или jev_extract.'
        );
      }
      return { decision: 'allow' };
    }

    // Б (субагенты invoke_subagent)
    if (tool === 'invoke_subagent') {
      if (syncJevGrants(inp, st, now)) {
        save(inp, st);
      }

      const model = unwrapStr(args.Model ?? args.model ?? '').trim();
      const modelLower = model.toLowerCase();
      if (!model || modelLower === 'inherit') {
        return deny(
          inp,
          'sub_inherit',
          'ОТКАЗ pre-tool: укажи Model явно в invoke_subagent (flash_lite, flash или pro). inherit запрещён.'
        );
      }

      let usedGrant = false;
      if (modelLower === 'pro') {
        const promptText = unwrapStr(args.Prompt ?? args.prompt ?? '');
        const match = promptText.match(REASON_RE);
        if (!match) {
          return deny(
            inp,
            'sub_no_code',
            'ОТКАЗ pre-tool: запуск Model: "pro" без строки причины. Добавь в Prompt строку «Причина: <код>» (новая-логика, дизайн, Flash-сбой, слово-владельца). Для новая-логика и дизайн сначала вызови jev_classify; простые задачи по спеке отдай flash.'
          );
        }
        const code = normalizeCode(match[1]);
        if (code === 'новая-логика' || code === 'дизайн') {
          const hasGrant = (st.grants || 0) > 0 && now < (st.grantUntil || 0);
          if (!hasGrant) {
            return deny(
              inp,
              'sub_no_grant',
              `ОТКАЗ pre-tool: нет активного гранта jev_classify для «${code}». Сначала вызови call_mcp_tool jev / jev_classify: грант дают классы agy_тяжёлый, agy_heavy, claude_субагенты, opus или worker. Для Flash-сбой и слово-владельца грант не нужен.`
            );
          }
          usedGrant = true;
        }
      }

      // Б4 (мягкий потолок 12 субагентов за ход)
      const events = readEvents(inp);
      const turnEvs = eventsAfterLast(events, 'new_turn');
      const subCount = turnEvs.filter((e) => e.ev === 'subagent').length;
      if (subCount === SUBAGENT_WAVE_LIMIT && !turnEvs.some((e) => e.ev === 'deny' && e.key === 'sub_wave')) {
        return deny(
          inp,
          'sub_wave',
          `ОТКАЗ pre-tool: уже запущено ${SUBAGENT_WAVE_LIMIT} субагентов за ход (13-й запуск). Проверь, нельзя ли объединить задачи или дождаться результатов. Повторный запуск пройдёт.`,
          events
        );
      }

      if (usedGrant) {
        st.grants = Math.max(0, (st.grants || 0) - 1);
        save(inp, st);
      }
      appendEvent(inp, { ev: 'subagent', model });
      return { decision: 'allow' };
    }

    return { decision: 'allow' };
  } catch {
    return { decision: 'allow' };
  }
}

function inspectContextMeasureD(inp, st, steps) {
  if (isPreToolOff() || !inp.transcriptPath) return;
  const lines = readTailLines(inp.transcriptPath, 32768);
  let lastPr = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o && o.type === 'PLANNER_RESPONSE' && (typeof o.input_tokens === 'number' || typeof o.cache_read_tokens === 'number')) {
      lastPr = o;
      break;
    }
  }
  if (!lastPr) return;

  const inputTok = Number(lastPr.input_tokens || 0);
  const cacheRead = Number(lastPr.cache_read_tokens || 0);
  if (cacheRead === 0 && (st.maxCacheSeen || 0) > COMPACT_MIN_CACHE) {
    appendEvent(inp, { ev: 'compact_reset' });
    st.ctxWarned150 = false;
    st.ctxWarned200 = false;
    st.ctxWarned250 = false;
    st.maxCacheSeen = 0;
  }
  if (cacheRead > (st.maxCacheSeen || 0)) {
    st.maxCacheSeen = cacheRead;
  }

  const total = inputTok + cacheRead;
  const k = Math.round(total / 1000);
  if (total >= CTX_WARN_TOKENS && !st.ctxWarned250) {
    st.ctxWarned150 = true;
    st.ctxWarned200 = true;
    st.ctxWarned250 = true;
    steps.push(sys(
      `Критично: контекст перегрет (${k}K токенов >= 250K). ` +
      'Останови чтение новых файлов, зафиксируй итог в HANDOFF.md и открой свежую сессию или сделай /compact.'
    ));
  } else if (total >= CTX_WARN_200 && !st.ctxWarned200) {
    st.ctxWarned150 = true;
    st.ctxWarned200 = true;
    steps.push(sys(
      `Предупреждение: контекст достиг ${k}K токенов (>= 200K). ` +
      'Завершай текущий шаг, обнови HANDOFF.md и готовь переход в свежую сессию или /compact.'
    ));
  } else if (total >= CTX_WARN_150 && !st.ctxWarned150) {
    st.ctxWarned150 = true;
    steps.push(sys(
      `Внимание: контекст достиг ${k}K токенов (>= 150K). ` +
      'Выноси тяжёлые задачи, длинные логи и аудио в субагентов (flash/flash_lite) и не читай крупные файлы целиком.'
    ));
  }
}

function preInvocation(inp) {
  try {
    if (!inp || typeof inp !== 'object') return null;
    const now = getNow();
    const steps = [];
    const st = load(inp);
    const text = String(inp.lastUserInput || '').trim();

    let build = () => null;
    let isSubagent = (x) => Boolean(x && 'lastUserInput' in x && !String(x.lastUserInput || '').trim());
    try {
      ({ build, isSubagent } = require('./handoff-start-agy.js'));
    } catch {}

    if (text.includes(AGY_RUN_MARK)) st.agyRun = true;
    if (isSubagent(inp)) st.subagent = true;

    if (st.pendingJev) {
      syncJevGrants(inp, st, now);
      st.pendingJev = false;
    }

    // Мера Д и предупреждения о чтениях (до выхода для субагентов/agy-run)
    inspectContextMeasureD(inp, st, steps);
    if (!isPreToolOff()) {
      if (st.pendingDupWarn) {
        steps.push(sys(`Повторное чтение: файл ${st.pendingDupWarn} открывался целиком 3+ раза за последние 2 часа. Используй уже прочитанный контекст, jcodemunch/jdocmunch или диапазон строк.`));
      }
      if (st.pendingBigFileWarn) {
        steps.push(sys(`Крупный файл: ${st.pendingBigFileWarn} прочитан целиком. В дальнейших шагах указывай StartLine/EndLine или используй jcodemunch/jdocmunch.`));
      }
    }
    st.pendingDupWarn = '';
    st.pendingBigFileWarn = '';

    if (st.agyRun || st.subagent) {
      save(inp, st);
      return steps.length ? { injectSteps: steps } : null;
    }

    if (text) {
      const h = crypto.createHash('sha1').update(text).digest('hex');
      if (h !== st.lastHash) {
        st.lastHash = h;
        st.turns = (st.turns || 0) + 1;
        // новое сообщение владельца: сброс учёта самопроверки, стиль подаётся раз в 5 сообщений; ctxWarned250 сбрасывается только при компакции
        Object.assign(st, { seq: 0, change: -1, evidence: -1, kind: '', blocked: false });
        appendEvent(inp, { ev: 'new_turn' });
        if ((st.turns - 1) % STYLE_EVERY_N_TURNS === 0) {
          steps.push(sys(STYLE));
        }
      }
    }
    if (!st.cardSent) {
      // карточка проекта на первом вызове модели в разговоре (канал PreInvocation проверен вживую 19.11.2026)
      st.cardSent = true;
      try {
        const card = build(inp);
        if (card && card.ctx) steps.push(sys(card.ctx));
      } catch {}
    }
    if (st.edits >= 3 && !st.noregSent) { st.noregSent = true; steps.push(sys(NOREG)); }
    save(inp, st);
    return steps.length ? { injectSteps: steps } : null;
  } catch {
    return null;
  }
}

function classify(name, args) {
  const a = JSON.stringify(args || {});
  if (EDIT_TOOLS.test(name)) return SKIP_PATH.test(a) ? null : { change: 'edit', edit: true };
  if (name === 'run_command') {
    const c = String((args || {}).CommandLine || (args || {}).command || '');
    if (WRITE_CMD.test(c) && !SKIP_PATH.test(c)) return { change: 'cmd', evidence: HASH.test(c) };
    if (TRIVIAL.test(c) || readOnly(c)) return null;
    return { evidence: true };
  }
  if (name === 'call_mcp_tool' && /jev_(verify|compare|review|gate)/.test(a)) return { evidence: true };
  return null;
}

function postTool(inp) {
  try {
    if (!inp || typeof inp !== 'object') return {};
    const st = load(inp);
    const tc = inp.toolCall || {};
    const tool = String(tc.name || '');
    const args = parseToolArgs(tc);

    let stDirty = false;
    if (tool === 'call_mcp_tool') {
      const target = unwrapStr(args.ToolName ?? args.toolName ?? args.name ?? '');
      if (/jev_classify/i.test(target)) {
        st.pendingJev = true;
        stDirty = true;
      }
    }
    if (tool && !isPollTool(tool, args)) {
      appendEvent(inp, { ev: 'poll_reset', name: tool });
    }
    if (stDirty) save(inp, st);

    if (st.agyRun || st.subagent) return {};
    const c = classify(tool, args);
    if (!c) return {};
    st.seq += 1;
    if (c.edit) st.edits += 1;
    if (c.change) { st.change = st.seq; st.kind = c.change; }
    if (c.evidence) st.evidence = st.seq;
    save(inp, st);
    return {};
  } catch {
    return {};
  }
}

function stop(inp) {
  try {
    if (!inp || typeof inp !== 'object') return null;
    if (inp.continuationActive) return null;
    if (inp.terminationReason && inp.terminationReason !== 'NO_TOOL_CALL') return null;
    const st = load(inp);
    if (st.agyRun || st.subagent || st.change < 0 || st.blocked || st.evidence >= st.change) return null;
    st.blocked = true; save(inp, st);
    return { decision: 'continue', reason: VERIFY(`После изменения (${st.kind === 'edit' ? 'правка файла' : 'команда записи'}) не было запуска проверки.`) };
  } catch {
    return null;
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  let raw = '';
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    try {
      let inp = {};
      try { inp = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch {
        if (mode === 'pre-tool') process.stdout.write('{"decision":"allow"}');
        return;
      }
      const r = mode === 'pre-tool'
        ? preTool(inp)
        : mode === 'pre-invocation'
          ? preInvocation(inp)
          : mode === 'post-tool'
            ? postTool(inp)
            : mode === 'stop'
              ? stop(inp)
              : null;
      if (r) process.stdout.write(JSON.stringify(r));
    } catch {
      if (mode === 'pre-tool') process.stdout.write('{"decision":"allow"}');
    }
  });
} else {
  module.exports = { preTool, preInvocation, postTool, stop, classify, parseJevGrants };
}
