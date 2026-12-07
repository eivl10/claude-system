// Размер текущего контекста сессии в токенах: usage последнего ответа главной цепочки (input + cache_read + cache_creation).
// Читает только хвост транскрипта. Возвращает null, если не удалось определить.
const fs = require('fs');

const TAIL_BYTES = 400 * 1024;

function lastMain(transcriptPath) {
  try {
    if (!transcriptPath) return null;
    const fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l || l.indexOf('"usage"') < 0) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o.isSidechain || o.type !== 'assistant') continue;
      const u = o.message && o.message.usage;
      if (!u) continue;
      return {
        tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        ts: o.timestamp ? Date.parse(o.timestamp) : null,
      };
    }
  } catch {}
  return null;
}

function contextTokens(transcriptPath) {
  const m = lastMain(transcriptPath);
  return m ? m.tokens : null;
}

// Порог автокомпакта в k, держать равным settings.autoCompactWindow.
const AUTOCOMPACT_K = 700;

// Ступени сигнала: каждая один раз за сессию, чем выше, тем жёстче.
// 25.11.2026: передача это последнее действие сессии. Отчёт фоновой задачи приходит только в запустившую сессию,
// поэтому блок для новой сессии нельзя давать, пока что-то идёт. Полный порядок: скилл handoff, «Когда передавать».
const UNTIL_END = 'Исключение, режим super-orc «до конца»: до 550k всё сказанное выше о передаче и запрете нового не действует. Работай дальше, после принятой волны только обнови карточку, блок для новой сессии не давай (super-orc §2.1).';
const LEVELS = [
  { at: 150000, msg: (k) => `Контекст ${k}k токенов. Справка: скоро пора думать о handoff, закончи текущий шаг.` },
  { at: 250000, msg: (k) => `⚠️ Контекст ${k}k токенов, порог 250k пройден. Пора передавать, новое из очереди не начинай. Есть идущие или не принятые фоновые задачи (субагенты, agy, команды в фоне): карточку для передачи пока не пиши и в новую сессию не зови, дождись всех и доведи начатое. Всё принято: ЗАПУСТИ скилл handoff САМА в этом ходе (Skill handoff), без вопроса владельцу, порядок в разделе «Когда передавать». ${UNTIL_END}` },
  { at: 350000, msg: (k) => `🟡 Контекст ${k}k токенов. Handoff ещё не записан и всё запущенное принято: запусти скилл handoff сейчас, без вопроса. Что-то ещё идёт: нового не запускай, кроме доведения начатого, дождись, прими, потом handoff. ${UNTIL_END}` },
  { at: 450000, msg: (k) => `🟠 ВНИМАНИЕ: контекст ${k}k токенов. Автокомпакт на ${AUTOCOMPACT_K}k. Новое не разворачивай, сворачивай начатое к передаче: сначала приёмка идущего, потом handoff. ${UNTIL_END}` },
  { at: 550000, msg: (k) => `🔴 КРИТИЧНО: контекст ${k}k токенов, до автокомпакта ~${AUTOCOMPACT_K - k}k. Нового не запускай ни в каком режиме. ЗАПИШИ карточку СЕЙЧАС (скилл handoff). Что-то ещё идёт: перечисли это в карточке с путём отчёта, блок для новой сессии дай только после приёмки. Всё принято: дай блок и скажи владельцу перейти в новую сессию.` },
  { at: 650000, msg: (k) => `🔴🔴 ПОСЛЕДНИЙ СИГНАЛ: контекст ${k}k токенов, до автокомпакта ~${AUTOCOMPACT_K - k}k. Если карточка ещё не записана, пиши её сейчас, с перечнем всего, что ещё идёт, и остановись: следующий ход может запустить автокомпакт. Идущие задачи после автокомпакта прими здесь, блок для новой сессии только после этого.` },
];

// Служебное сообщение на входе UserPromptSubmit (не владелец): уведомление фоновой задачи, тик таймера, событие боковых сессий и т.п.
// Хуки-напоминалки на нём молчат. Список признаков правится ТОЛЬКО здесь (js-хуки); caveman-reminder.ps1 держит копию списка у себя.
// Форма входа сверена по журналу сессии 15.11.2026: в transcript такое сообщение идёт текстом, начинающимся с <task-notification>.
// 16.11.2026: ответ субагента (peer) тоже служебный. Признак: ОБЕ метки сразу (одна метка в сообщении владельца, например в цитате, служебным не считается),
//   запасной: текст начинается с «Another Claude session sent a message:». Тик /cache-warm: начало «/cache-warm тик» (форма из скилла cache-warm).
//   ВАЖНО: в caveman-reminder.ps1 метки ответа субагента умышленно НЕ продублированы: на ходе после ответа субагента оркестратор пишет отчёт владельцу, стиль там нужен.
const SERVICE_CONTAINS = ['<task-notification>', '[SYSTEM NOTIFICATION - NOT USER INPUT]'];
const SERVICE_ALL = [['<agent-message from=', '[Subagent hand-back]']];
// 30.11.2026: письмо соседней сессии приходит и одним тегом без этой приставки (журнал 26.11), добавлено начало тега.
const SERVICE_STARTS = ['/idle-handoff тик', '/cache-warm тик', '<side-sessions-event>', '<ci-monitor-event>', '<<autonomous-loop', 'Another Claude session sent a message:', '<cross-session-message'];

function isServiceMessage(prompt) {
  const p = String(prompt == null ? '' : prompt).trim();
  if (!p) return false;
  return SERVICE_CONTAINS.some((s) => p.includes(s))
    || SERVICE_ALL.some((all) => all.every((s) => p.includes(s)))
    || SERVICE_STARTS.some((s) => p.startsWith(s));
}

module.exports = { contextTokens, lastMain, isServiceMessage, COLD_MS: 60 * 60 * 1000, COLD_TOKENS: 100000, LEVELS };
