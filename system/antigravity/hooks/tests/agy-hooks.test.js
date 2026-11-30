'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const HOOK_PATH = path.resolve(__dirname, '..', 'agy-hooks.js');
const HOOKS_JSON_PATH = path.resolve(__dirname, '..', '..', 'hooks.json');
const { preTool, preInvocation, postTool, stop, classify, parseJevGrants } = require(HOOK_PATH);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-test-'));
let seqId = 0;
const cid = (prefix = 'c') => `${prefix}_${++seqId}`;

function makeTmpDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeSizedFile(dir, relName, sizeBytes, fill = 'a') {
  const full = path.join(dir, relName);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const fd = fs.openSync(full, 'w');
  if (sizeBytes > 0) {
    const buf = Buffer.alloc(Math.min(sizeBytes, 65536), fill);
    let rem = sizeBytes;
    while (rem > 0) {
      const chunk = Math.min(rem, buf.length);
      fs.writeSync(fd, buf, 0, chunk);
      rem -= chunk;
    }
  }
  fs.closeSync(fd);
  return full;
}

function writeTranscript(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8');
}

function eventsOf(tmpDir, conversationId) {
  const f = path.join(tmpDir, `agy-hooks-events-${conversationId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function stateOf(tmpDir, conversationId) {
  const f = path.join(tmpDir, `agy-hooks-${conversationId}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. Синтаксис и hooks.json
test('node --check and hooks.json PreToolUse validation', () => {
  execFileSync(process.execPath, ['--check', HOOK_PATH], { stdio: 'pipe' });
  const cfg = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
  assert(cfg['agy-reminders'], 'agy-reminders section exists');
  const pre = cfg['agy-reminders'].PreToolUse;
  assert(Array.isArray(pre) && pre.length === 1, 'PreToolUse array configured');
  assert.strictEqual(pre[0].matcher, 'manage_task|manage_subagents|invoke_subagent|read_file|view_file|call_mcp_tool|run_command');
  assert.strictEqual(pre[0].hooks[0].command, 'node hooks/agy-hooks.js pre-tool');
  assert.strictEqual(pre[0].hooks[0].timeout, 5);
});

// 2. А1 (опрос) + postTool сброс pollStreak (порог 2: 3-й подряд -> deny)
test('A1: poll limit denies 3rd consecutive poll and postTool resets streak', () => {
  const tmp = makeTmpDir('a1');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000000000';
  const id = cid('poll');

  // 2 подряд: status, list
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_subagents', args: { Action: 'list' } } }).decision, 'allow');

  // postTool на опрос НЕ сбрасывает серию
  postTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } });

  // 3-й опрос должен получить отказ
  const third = preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } });
  assert.strictEqual(third.decision, 'deny');
  assert(/NotificationTimeoutSeconds/i.test(third.reason), 'mentions NotificationTimeoutSeconds');
  assert(/Start-Sleep/i.test(third.reason), 'mentions Start-Sleep ban');

  // manage_task kill не является опросом
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: 't1' } } }).decision, 'allow');

  // postTool на не-опрос (например read_file) сбрасывает серию poll_reset
  postTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: 'a.txt' } } });
  const evs = eventsOf(tmp, id);
  assert(evs.some((e) => e.ev === 'poll_reset'), 'poll_reset recorded');

  // После сброса снова можно опрашивать
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } }).decision, 'allow');
});

// 3. А2: картинки и PDF всегда разрешены
test('A2: images and PDFs are always allowed regardless of size', () => {
  const tmp = makeTmpDir('a2_img');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  const id = cid('img');
  const work = makeTmpDir('work_img');

  for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.tiff', '.pdf']) {
    const fp = makeSizedFile(work, `big${ext}`, 2_000_000);
    const res = preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: fp } } });
    assert.strictEqual(res.decision, 'allow', `image/pdf ${ext} should be allowed`);
  }
});

// 4. А2: аудио/видео > 1.5 МБ отказ, основной чат 1/ход и 2/контекст, субагент 4/контекст, компакция сбрасывает
test('A2: media >1.5MB denied, main chat 1/turn & 2/ctx, subagent 5th denied, compact_reset resets', () => {
  const tmp = makeTmpDir('a2_media');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000100000';
  const work = makeTmpDir('work_media');

  const tooBigMp3 = makeSizedFile(work, 'huge.mp3', 1_500_001);
  const bigRes = preTool({ conversationId: cid('media_big'), toolCall: { name: 'read_file', args: { Path: tooBigMp3 } } });
  assert.strictEqual(bigRes.decision, 'deny');
  assert(/ffmpeg/i.test(bigRes.reason), 'media >1.5MB mentions ffmpeg');

  // Основной чат: 1 аудио за ход -> ok, 2-е в том же ходе -> deny
  const idMain = cid('media_main');
  preInvocation({ conversationId: idMain, lastUserInput: 'послушай' });
  const m1 = makeSizedFile(work, 'm1.mp3', 500_000);
  const m2 = makeSizedFile(work, 'm2.mp3', 500_000);
  const m3 = makeSizedFile(work, 'm3.mp3', 500_000);
  assert.strictEqual(preTool({ conversationId: idMain, toolCall: { name: 'read_file', args: { Path: m1 } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: idMain, toolCall: { name: 'read_file', args: { Path: m2 } } }).decision, 'deny');
  preInvocation({ conversationId: idMain, lastUserInput: 'ещё одно' });
  assert.strictEqual(preTool({ conversationId: idMain, toolCall: { name: 'read_file', args: { Path: m2 } } }).decision, 'allow');
  preInvocation({ conversationId: idMain, lastUserInput: 'и третье' });
  assert.strictEqual(preTool({ conversationId: idMain, toolCall: { name: 'read_file', args: { Path: m3 } } }).decision, 'deny');

  // Субагент: 4 аудио <= 1.5MB проходят, 5-е -> отказ
  const id = cid('media_sub');
  preInvocation({ conversationId: id, lastUserInput: '' });
  for (let i = 1; i <= 4; i++) {
    const f = makeSizedFile(work, `clip${i}.mp3`, 500_000);
    assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'view_file', args: { Path: f } } }).decision, 'allow');
  }

  // 5-е аудио -> отказ
  const clip5 = makeSizedFile(work, 'clip5.wav', 500_000);
  const deny5 = preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: clip5 } } });
  assert.strictEqual(deny5.decision, 'deny');
  assert(/4/.test(deny5.reason), 'audio count deny mentions limit 4');

  // Компакция в transcript.jsonl (cache_read_tokens > 100k -> 0) через preInvocation
  const tp = path.join(work, 'transcript.jsonl');
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 150000 },
  ]);
  preInvocation({ conversationId: id, transcriptPath: tp });

  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 150000 },
    { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 0 },
  ]);
  preInvocation({ conversationId: id, transcriptPath: tp });

  // После compact_reset 5-е аудио снова разрешено
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: clip5 } } }).decision, 'allow');
});

// 5. А2: >80KB без обхода со 2-й попытки (85KB через VALVE=3, >100KB жёстко без клапана), StartLine разрешён
test('A2: >80KB no 2nd-try bypass, >100KB hard denied, StartLine allowed, file:/// + Cyrillic + cwd normalized', () => {
  const tmp = makeTmpDir('a2_text');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000200000';
  const id = cid('text');
  const work = makeTmpDir('work_text');

  // Кириллический путь, переданный через file:/// и URL-кодирование + кавычки (85KB)
  const cyrFile = makeSizedFile(work, 'папка с пробелом/большой отчёт.txt', 85_000);
  const fileUrl = '"file:///' + cyrFile.replace(/\\/g, '/').split('/').map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg))).join('/') + '"';

  // 1-й, 2-й, 3-й раз без диапазона -> deny (никакого пропуска со 2-й попытки!)
  const d1 = preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: fileUrl } } });
  assert.strictEqual(d1.decision, 'deny');
  assert(/StartLine/i.test(d1.reason));
  const rel = path.relative(work, cyrFile);
  assert.strictEqual(preTool({ conversationId: id, cwd: work, toolCall: { name: 'read_file', args: { Path: rel } } }).decision, 'deny');
  assert.strictEqual(preTool({ conversationId: id, cwd: work, toolCall: { name: 'read_file', args: { Path: rel } } }).decision, 'deny');
  // 4-я попытка срабатывает общий VALVE = 3 для 80-100KB
  assert.strictEqual(preTool({ conversationId: id, cwd: work, toolCall: { name: 'read_file', args: { Path: rel } } }).decision, 'allow');

  // Сверхбольшой файл > 100KB: не пропускается даже после 4+ попыток без StartLine/EndLine
  const hugeJson = makeSizedFile(work, 'proposed_edits.json', 120_000);
  for (let i = 1; i <= 5; i++) {
    assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: hugeJson } } }).decision, 'deny');
  }
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: hugeJson, StartLine: 1, EndLine: 50 } } }).decision, 'allow');

  // Новый файл >80KB, но с StartLine -> allow сразу
  const rangedFile = makeSizedFile(work, 'ranged.log', 90_000);
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'view_file', args: { AbsolutePath: rangedFile, StartLine: 1, EndLine: 100 } } }).decision, 'allow');

  // Несуществующий файл -> allow
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'read_file', args: { Path: path.join(work, 'missing.txt') } } }).decision, 'allow');

  // agyRun: >80KB разрешается сразу, но ставит pendingBigFileWarn
  const idAgy = cid('agyrun');
  const agyBig = makeSizedFile(work, 'agy_big.txt', 85_000);
  assert.strictEqual(preTool({
    conversationId: idAgy,
    lastUserInput: 'ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ЭТОГО ЗАПУСКА',
    toolCall: { name: 'read_file', args: { Path: agyBig } },
  }).decision, 'allow');
  const agyInv = preInvocation({ conversationId: idAgy, lastUserInput: 'ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ЭТОГО ЗАПУСКА' });
  assert(agyInv && agyInv.injectSteps && agyInv.injectSteps.length >= 1, 'agyRun receives pendingBigFileWarn');

  // Кросс-сессионное повторное чтение >20KB (3+ за 2 часа) -> pendingDupWarn в новой сессии
  const dupFile = makeSizedFile(work, 'medium.txt', 25_000);
  // Старые чтения (> 2 часов назад) не должны считаться
  process.env.AGY_HOOKS_NOW = String(1700000200000 - 3 * 60 * 60 * 1000);
  for (let s = 1; s <= 3; s++) {
    assert.strictEqual(preTool({ conversationId: cid('dup_old'), toolCall: { name: 'read_file', args: { Path: dupFile } } }).decision, 'allow');
  }
  process.env.AGY_HOOKS_NOW = '1700000200000';
  const idDupFresh = cid('dup_fresh');
  assert.strictEqual(preTool({ conversationId: idDupFresh, toolCall: { name: 'read_file', args: { Path: dupFile } } }).decision, 'allow');
  assert.strictEqual(preInvocation({ conversationId: idDupFresh, lastUserInput: 'свежая' }).injectSteps.length, 1, 'only STYLE, no dupWarn from >2h reads');

  for (let s = 1; s <= 2; s++) {
    assert.strictEqual(preTool({ conversationId: cid('dup'), toolCall: { name: 'read_file', args: { Path: dupFile } } }).decision, 'allow');
  }
  const idDup4 = cid('dup4');
  assert.strictEqual(preTool({ conversationId: idDup4, toolCall: { name: 'read_file', args: { Path: dupFile } } }).decision, 'allow');
  const dupInv = preInvocation({ conversationId: idDup4, lastUserInput: 'проверка дублей' });
  assert(dupInv && dupInv.injectSteps.some((step) => step.systemMessage.systemMessage.includes('medium.txt')), 'pendingDupWarn injected');

  // preTool срабатывает и для субагентов (st.subagent === true)
  const idSubPre = cid('sub_pre');
  preInvocation({ conversationId: idSubPre, lastUserInput: '' });
  assert.strictEqual(stateOf(tmp, idSubPre).subagent, true);
  assert.strictEqual(preTool({ conversationId: idSubPre, toolCall: { name: 'read_file', args: { Path: rangedFile } } }).decision, 'deny');
});

// 6. Б: inherit/пусто отказ, pro без причины отказ, pro с новая-логика без гранта отказ, Flash-сбой без jev проходит
test('B: invoke_subagent model/reason/bypass gates', () => {
  const tmp = makeTmpDir('b_basic');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000300000';
  const id = cid('sub');

  // inherit и пустой Model -> deny
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'inherit', Prompt: 'test' } } }).decision, 'deny');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Prompt: 'test' } } }).decision, 'deny');

  // flash и flash_lite -> allow
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'flash', Prompt: 'test' } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'flash_lite', Prompt: 'test' } } }).decision, 'allow');

  // pro без причины -> deny
  const noCode = preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'сделай всё' } } });
  assert.strictEqual(noCode.decision, 'deny');
  assert(/Причина:/i.test(noCode.reason));

  // pro с новая-логика без гранта -> deny
  const noGrant = preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика\n\nЗадача' } } });
  assert.strictEqual(noGrant.decision, 'deny');
  assert(/jev_classify/i.test(noGrant.reason));

  // Flash-сбой и слово-владельца проходят без jev
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: Flash-сбой\n\nПочини' } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Почему тяжёлый: слово-владельца\n\nПочини' } } }).decision, 'allow');
});

// 7. Б: парсинг jev_classify из transcript.jsonl (ровно N грантов, agy_лёгкий=0, fallback=1, ошибки/PLANNER_RESPONSE=0, TTL 30 мин)
test('B: parseJevGrants grants exact N for heavy classes, 0 for light, 1 fallback, integrates with postTool/preInvocation', () => {
  const tmp = makeTmpDir('b_jev');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  const baseNow = 1700000400000;
  process.env.AGY_HOOKS_NOW = String(baseNow);
  const id = cid('jev');
  const work = makeTmpDir('work_jev');
  const tp = path.join(work, 'transcript.jsonl');

  // transcript с шумом (PLANNER_RESPONSE, read_file, agy_лёгкий) и двумя тяжёлыми из одного вызова jev_classify
  writeTranscript(tp, [
    { step_index: 1, type: 'USER_INPUT', content: 'start' },
    { step_index: 2, type: 'PLANNER_RESPONSE', thinking: 'нужно вызвать jev_classify', tool_calls: [{ name: 'call_mcp_tool', args: { ToolName: '"jev_classify"' } }] },
    { step_index: 3, type: 'GENERIC', content: 'Created At: t\nCompleted At: t\nShowing lines 1-10 of 10\n1: упоминание jev_classify в файле' },
    {
      step_index: 4,
      type: 'GENERIC',
      content: 'Created At: t\nCompleted At: t\n' + JSON.stringify({
        tool: 'jev_classify',
        results: [
          { id: 't1', classification: 'agy_тяжёлый' },
          { id: 't2', classification: 'agy_стандарт' },
          { id: 't3', classification: 'worker' },
        ],
      }),
    },
    {
      step_index: 5,
      type: 'GENERIC',
      content: 'Created At: t\nCompleted At: t\n' + JSON.stringify({
        tool: 'jev_classify',
        results: [{ id: 't4', classification: 'agy_лёгкий' }],
      }),
    },
  ]);

  const direct = parseJevGrants(tp, -1);
  assert.strictEqual(direct.grants, 2, 'exactly 2 heavy grants');
  assert.strictEqual(direct.maxStep, 5);

  // postTool + preInvocation подтягивает те же 2 гранта
  postTool({ conversationId: id, toolCall: { name: 'call_mcp_tool', args: { ServerName: '"jev"', ToolName: '"jev_classify"' } } });
  assert.strictEqual(stateOf(tmp, id).pendingJev, true);
  preInvocation({ conversationId: id, lastUserInput: 'start', transcriptPath: tp });
  assert.strictEqual(stateOf(tmp, id).grants, 2);
  assert.strictEqual(stateOf(tmp, id).pendingJev, false);

  // 2 запуска pro с новая-логика/дизайн проходят, 3-й получает отказ
  assert.strictEqual(preTool({ conversationId: id, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика\n1' } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: id, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Почему не Flash: дизайн\n2' } } }).decision, 'allow');
  assert.strictEqual(preTool({ conversationId: id, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика\n3' } } }).decision, 'deny');

  // agy_лёгкий отдельно даёт 0 грантов
  const tpLight = path.join(work, 'transcript_light.jsonl');
  writeTranscript(tpLight, [
    { step_index: 1, type: 'USER_INPUT', content: 'go' },
    { step_index: 2, type: 'GENERIC', content: JSON.stringify({ tool: 'jev_classify', results: [{ id: 'a', classification: 'agy_лёгкий' }] }) },
  ]);
  const idLight = cid('light');
  assert.strictEqual(preTool({ conversationId: idLight, transcriptPath: tpLight, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика' } } }).decision, 'deny');

  // Резервный грант (classes.length === 0 и непустой не-ошибочный ответ) и ошибка (0)
  const tpFallback = path.join(work, 'transcript_fb.jsonl');
  writeTranscript(tpFallback, [
    { step_index: 1, type: 'GENERIC', content: 'Created At: t\nCompleted At: t\n{"tool":"jev_classify","verdict":"heavy"}' },
    { step_index: 2, type: 'GENERIC', status: 'ERROR', tool: 'jev_classify', content: 'Encountered error: timeout' },
  ]);
  const fb = parseJevGrants(tpFallback, -1);
  assert.strictEqual(fb.grants, 1, 'non-error unparsed jev_classify gives 1 fallback grant, error gives 0');

  // Проверка истечения TTL (30 минут)
  const idExp = cid('exp');
  preTool({ conversationId: idExp, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'flash', Prompt: 'warmup' } } });
  // Симулируем грант на baseNow через вызов с tp
  process.env.AGY_HOOKS_NOW = String(baseNow + 31 * 60 * 1000);
  const idExp2 = cid('exp2');
  preInvocation({ conversationId: idExp2, lastUserInput: 'start', transcriptPath: tp });
  // Получаем грант в baseNow, затем перематываем на +31 мин
  process.env.AGY_HOOKS_NOW = String(baseNow);
  const idTtl = cid('ttl');
  postTool({ conversationId: idTtl, toolCall: { name: 'call_mcp_tool', args: { ToolName: 'jev_classify' } } });
  preInvocation({ conversationId: idTtl, lastUserInput: 'start', transcriptPath: tp });
  assert.strictEqual(stateOf(tmp, idTtl).grants, 2);
  process.env.AGY_HOOKS_NOW = String(baseNow + 31 * 60 * 1000);
  assert.strictEqual(preTool({ conversationId: idTtl, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика' } } }).decision, 'deny');
});

// 8. Б4: мягкий потолок 12 субагентов за ход (и сохранение гранта при sub_wave) + 64KB tail transcript
test('B4: soft wave limit at 12 subagents preserves jev grant + >64KB transcript tail', () => {
  const tmp = makeTmpDir('b4');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000500000';
  const id = cid('wave');
  const work = makeTmpDir('work_b4');
  const tp = path.join(work, 'big_transcript.jsonl');

  // Файл > 64 КБ: старый шаг до 64 КБ окна и свежий шаг в хвосте
  const filler = 'x'.repeat(2000);
  const bigLines = [
    { step_index: 1, type: 'GENERIC', content: JSON.stringify({ tool: 'jev_classify', results: [{ classification: 'agy_тяжёлый' }] }) },
  ];
  for (let i = 2; i <= 40; i++) {
    bigLines.push({ step_index: i, type: 'GENERIC', content: filler });
  }
  bigLines.push({ step_index: 41, type: 'GENERIC', content: JSON.stringify({ tool: 'jev_classify', results: [{ classification: 'opus' }] }) });
  writeTranscript(tp, bigLines);
  const tailGrants = parseJevGrants(tp, -1);
  assert.strictEqual(tailGrants.grants, 1, 'reads only last 64KB tail');
  assert.strictEqual(tailGrants.maxStep, 41);

  for (let i = 1; i <= 12; i++) {
    assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'flash', Prompt: `task ${i}` } } }).decision, 'allow');
  }
  // 13-й запуск с pro + новая-логика получает отказ sub_wave, но НЕ сжигает грант!
  const d13 = preTool({ conversationId: id, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика\ntask 13' } } });
  assert.strictEqual(d13.decision, 'deny');
  assert(/12/.test(d13.reason));
  assert.strictEqual(stateOf(tmp, id).grants, 1, 'grant preserved on sub_wave deny');

  // Повторный 13-й (тратит грант) и 14-й (flash) проходят
  assert.strictEqual(preTool({ conversationId: id, transcriptPath: tp, toolCall: { name: 'invoke_subagent', args: { Model: 'pro', Prompt: 'Причина: новая-логика\ntask 13 retry' } } }).decision, 'allow');
  assert.strictEqual(stateOf(tmp, id).grants, 0);
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'flash', Prompt: 'task 14' } } }).decision, 'allow');
});

// 9. Мера Д: 250k предупреждение для субагента и сброс только при компакции
test('Measure D: 250k context warning triggers for subagent and resets only on compaction', () => {
  const tmp = makeTmpDir('measure_d');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000600000';
  const id = cid('sub250');
  const work = makeTmpDir('work_d');
  const tp = path.join(work, 'sub_transcript.jsonl');

  // Формат субагента ([Message] timestamp=... sender=..., без USER_INPUT)
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent content=do work' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 245000 },
  ]);

  const r1 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert(r1 && Array.isArray(r1.injectSteps) && r1.injectSteps.length === 1, 'subagent receives 250k warning');
  assert(/250K|255K/i.test(r1.injectSteps[0].systemMessage.systemMessage));

  // Повторный вызов без компакции не дублирует предупреждение
  const r2 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert.strictEqual(r2, null);

  // Компакция сбрасывает ctxWarned250
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent content=do work' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 245000 },
    { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 0 },
  ]);
  const r3 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert.strictEqual(r3, null);
  assert.strictEqual(stateOf(tmp, id).ctxWarned250, false);

  // Повторный рост >= 250k снова предупреждает
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent content=do work' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 245000 },
    { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 0 },
    { step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 246000 },
  ]);
  const r4 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert(r4 && r4.injectSteps && r4.injectSteps.length === 1, 'warns again after compaction');
});

// 10. Предохранитель VALVE = 3 и сброс через new_turn
test('Valve allows 4th attempt after 3 denials per key, new_turn resets denials', () => {
  const tmp = makeTmpDir('valve');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000700000';
  const id = cid('valve');

  preInvocation({ conversationId: id, lastUserInput: 'ход 1' });
  for (let i = 1; i <= 3; i++) {
    assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'inherit', Prompt: 'x' } } }).decision, 'deny');
  }
  // 4-я попытка срабатывает valve -> allow
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'inherit', Prompt: 'x' } } }).decision, 'allow');
  assert(eventsOf(tmp, id).some((e) => e.ev === 'valve' && e.key === 'sub_inherit'), 'valve event recorded');

  // Новый ход владельца -> новый отсчёт предохранителя
  preInvocation({ conversationId: id, lastUserInput: 'ход 2' });
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'inherit', Prompt: 'x' } } }).decision, 'deny');
});

// 11. AGY_PRETOOL=off
test('AGY_PRETOOL=off disables preTool blocks and new warnings in preInvocation', () => {
  const tmp = makeTmpDir('off');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_PRETOOL = 'off';
  const id = cid('off');
  const work = makeTmpDir('work_off');
  const tp = path.join(work, 't.jsonl');
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-24T22:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 260000 },
  ]);

  try {
    assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'invoke_subagent', args: { Model: 'inherit' } } }).decision, 'allow');
    for (let i = 0; i < 6; i++) {
      assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } }).decision, 'allow');
    }
    assert.strictEqual(preInvocation({ conversationId: id, transcriptPath: tp }), null, 'no Measure D warning when AGY_PRETOOL=off');
  } finally {
    delete process.env.AGY_PRETOOL;
  }
});

// 12. Fail-open и CLI режим
test('Fail-open on corrupt files/inputs and CLI pre-tool mode', () => {
  const tmp = makeTmpDir('failopen');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  const id = cid('corrupt');

  fs.writeFileSync(path.join(tmp, `agy-hooks-${id}.json`), '{broken json', 'utf8');
  fs.writeFileSync(path.join(tmp, `agy-hooks-events-${id}.jsonl`), 'not json\n{"ev":"poll"}\n', 'utf8');

  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'manage_task', args: { Action: 'status' } } }).decision, 'allow');
  assert.strictEqual(preTool(null).decision, 'allow');
  assert.strictEqual(preInvocation(null), null);
  assert.deepStrictEqual(postTool(null), {});
  assert.strictEqual(stop(null), null);

  // CLI smoke: pre-tool через stdin -> stdout
  const res = spawnSync(process.execPath, [HOOK_PATH, 'pre-tool'], {
    input: JSON.stringify({ conversationId: cid('cli'), toolCall: { name: 'invoke_subagent', args: { Model: 'inherit' } } }),
    env: { ...process.env, AGY_HOOKS_TMP_DIR: tmp },
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.strictEqual(out.decision, 'deny');

  // CLI битый stdin для pre-tool -> fail-open allow
  const bad = spawnSync(process.execPath, [HOOK_PATH, 'pre-tool'], {
    input: '{bad',
    env: { ...process.env, AGY_HOOKS_TMP_DIR: tmp },
    encoding: 'utf8',
  });
  assert.strictEqual(bad.status, 0);
  assert.strictEqual(JSON.parse(bad.stdout).decision, 'allow');

  // Существующая логика postTool + stop + classify + CLI режимы pre-invocation/post-tool/stop
  const idMain = cid('main_cli');
  const invOut = spawnSync(process.execPath, [HOOK_PATH, 'pre-invocation'], {
    input: JSON.stringify({ conversationId: idMain, lastUserInput: 'привет' }),
    env: { ...process.env, AGY_HOOKS_TMP_DIR: tmp },
    encoding: 'utf8',
  });
  assert.strictEqual(invOut.status, 0);
  assert(JSON.parse(invOut.stdout).injectSteps.length >= 1, 'STYLE injected via CLI pre-invocation');

  const postOut = spawnSync(process.execPath, [HOOK_PATH, 'post-tool'], {
    input: JSON.stringify({ conversationId: idMain, toolCall: { name: 'edit_file', args: { TargetFile: 'src/app.js' } } }),
    env: { ...process.env, AGY_HOOKS_TMP_DIR: tmp },
    encoding: 'utf8',
  });
  assert.strictEqual(postOut.status, 0);
  assert.deepStrictEqual(JSON.parse(postOut.stdout), {});

  const stopOut = spawnSync(process.execPath, [HOOK_PATH, 'stop'], {
    input: JSON.stringify({ conversationId: idMain, terminationReason: 'NO_TOOL_CALL' }),
    env: { ...process.env, AGY_HOOKS_TMP_DIR: tmp },
    encoding: 'utf8',
  });
  assert.strictEqual(stopOut.status, 0);
  assert.strictEqual(JSON.parse(stopOut.stdout).decision, 'continue');
  assert.strictEqual(classify('run_command', { CommandLine: 'npm test' }).evidence, true);
});

// 13. Запрет doc_list_repos / list_repos, Start-Sleep, чтения логов целиком и пороги 150K/200K/250K
test('Strict barriers: call_mcp_tool list_repos, run_command sleep/log, 150K/200K/250K tiers', () => {
  const tmp = makeTmpDir('strict_barriers');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  process.env.AGY_HOOKS_NOW = '1700000800000';
  const id = cid('strict');
  const work = makeTmpDir('work_strict');
  const tp = path.join(work, 't_tiers.jsonl');

  // MCP bans
  const dDoc = preTool({ conversationId: id, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'jdocmunch', ToolName: '"doc_list_repos"' } } });
  assert.strictEqual(dDoc.decision, 'deny');
  assert(/doc_resolve_repo/i.test(dDoc.reason));
  const dCode = preTool({ conversationId: id, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'jcodemunch', ToolName: 'list_repos' } } });
  assert.strictEqual(dCode.decision, 'deny');
  assert(/resolve_repo/i.test(dCode.reason));
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'jdocmunch', ToolName: 'doc_resolve_repo' } } }).decision, 'allow');

  // run_command bans
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'run_command', args: { CommandLine: 'Start-Sleep -Seconds 5' } } }).decision, 'deny');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'run_command', args: { CommandLine: 'Get-Content build.log' } } }).decision, 'deny');
  assert.strictEqual(preTool({ conversationId: id, toolCall: { name: 'run_command', args: { CommandLine: 'Get-Content build.log -Tail 30' } } }).decision, 'allow');

  // 150K -> 200K -> 250K escalation
  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-25T10:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 150000 },
  ]);
  const w150 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert(w150 && /150K/i.test(w150.injectSteps[0].systemMessage.systemMessage), '150K warning');
  assert.strictEqual(preInvocation({ conversationId: id, transcriptPath: tp }), null, '150K warns once');

  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-25T10:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 195000 },
  ]);
  const w200 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert(w200 && /200K/i.test(w200.injectSteps[0].systemMessage.systemMessage), '200K warning');

  writeTranscript(tp, [
    { step_index: 1, type: 'GENERIC', content: '[Message] timestamp=2026-11-25T10:00:00Z sender=parent' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 245000 },
  ]);
  const w250 = preInvocation({ conversationId: id, transcriptPath: tp });
  assert(w250 && /250K/i.test(w250.injectSteps[0].systemMessage.systemMessage), '250K warning');
});

// 14. STYLE подаётся раз в 5 сообщений владельца (1, 6, 11...)
test('STYLE is injected every 5th user turn (1, 6) and skipped on turns 2-5', () => {
  const tmp = makeTmpDir('style_freq');
  process.env.AGY_HOOKS_TMP_DIR = tmp;
  const id = cid('style_freq');

  const t1 = preInvocation({ conversationId: id, lastUserInput: 'сообщение 1' });
  assert(t1 && t1.injectSteps.some((s) => /Стиль ответа владельцу/.test(s.systemMessage.systemMessage)), 'turn 1 injects STYLE');

  // Повтор того же сообщения не считает новый ход и не подаёт STYLE
  const t1Same = preInvocation({ conversationId: id, lastUserInput: 'сообщение 1' });
  assert.strictEqual(t1Same, null, 'same message does not inject STYLE');

  // Сообщения 2-5: STYLE пропущен
  for (let n = 2; n <= 5; n++) {
    const tn = preInvocation({ conversationId: id, lastUserInput: `сообщение ${n}` });
    assert.strictEqual(tn, null, `turn ${n} skips STYLE`);
  }

  // 6-е сообщение: STYLE снова подан
  const t6 = preInvocation({ conversationId: id, lastUserInput: 'сообщение 6' });
  assert(t6 && t6.injectSteps.some((s) => /Стиль ответа владельцу/.test(s.systemMessage.systemMessage)), 'turn 6 injects STYLE');

  const newTurns = eventsOf(tmp, id).filter((e) => e.ev === 'new_turn');
  assert.strictEqual(newTurns.length, 6, 'new_turn recorded on all 6 distinct user messages');
});

try {
  for (const t of tests) {
    t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\nALL ${passed}/${tests.length} TESTS PASSED`);
} catch (err) {
  console.error('TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  delete process.env.AGY_HOOKS_TMP_DIR;
  delete process.env.AGY_HOOKS_NOW;
  delete process.env.AGY_PRETOOL;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}
