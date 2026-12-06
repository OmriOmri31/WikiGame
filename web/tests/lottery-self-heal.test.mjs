// Run with: npm test (from web/). The self-healing rules of the daily lottery job: a pair that loses
// an article, a route that stops working, Wikipedia outages, redraw exhaustion, a short queue, and
// the Netlify watchdog. Nothing here talks to Wikipedia or Firestore.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DRAWS,
  POOL_REDRAWS,
  drawWithFallback,
  livePairGone,
  pairProblem,
  pickFallbackPair,
  redateSlots,
  replaceInvalidPair,
  retryTransient,
  slotsNeedRedating,
  solveWithRedraws,
} from '../src/lotteryHeal.js';
import { recheckBfs } from '../src/lotteryBots.js';
import { appendPairs, fillBlankSlots, normalizeBoard, blankSlot, LOTTERY_DAYS } from '../src/lotteryModel.js';
import { configureWikiRetry, confirmedArticle } from '../src/wikiBot.js';
import {
  STALE_AFTER_MS,
  alertEmail,
  lotteryProblems,
  readDaily,
  runWatchdog,
} from '../netlify/functions/lottery-watchdog.js';

const coded = (code) => Object.assign(new Error(code), { code });
const slot = (start = 'א', goal = 'ב', extra = {}) => ({
  dateKey: '2026-12-08', startTitle: start, goalTitle: goal, bfs: null, reasoner: null, redrawn: null, ...extra,
});
// check(title) as confirmedArticle behaves: resolves, or throws a coded error.
const checker = (table) => async (title) => {
  const verdict = table[title] ?? title;
  if (verdict instanceof Error) throw verdict;
  return verdict;
};
const wait = async () => {};

// ---- (a)(b) deleted, disambiguation, redirected-to-the-same-article ----

test('pairProblem: missing, disambiguation, same article after a redirect, fine', async () => {
  const check = checker({ גמור: coded('missingtitle'), פירושון: coded('disambiguation'), כינוי: 'מקור' });
  assert.equal(await pairProblem('א', 'ב', check), '');
  assert.equal(await pairProblem('גמור', 'ב', check), 'missing');
  assert.equal(await pairProblem('א', 'גמור', check), 'missing');
  assert.equal(await pairProblem('א', 'פירושון', check), 'disambiguation');
  assert.equal(await pairProblem('כינוי', 'מקור', check), 'same');
});

test('pairProblem: a renamed article (redirect) is fine, it resolves to the new name', async () => {
  const check = checker({ 'שם ישן': 'שם חדש' });
  assert.equal(await pairProblem('שם ישן', 'ב', check), '');
});

test('pairProblem: a network or API error is thrown, never read as a problem with the pair', async () => {
  await assert.rejects(() => pairProblem('א', 'ב', checker({ ב: new Error('network down') })), /network down/);
  await assert.rejects(() => pairProblem('א', 'ב', checker({ א: new Error('wiki') })), /wiki/);
});

test('replaceInvalidPair keeps a good pair untouched (same object, nothing drawn)', async () => {
  const good = slot();
  const same = await replaceInvalidPair(good, {
    check: checker({}),
    draw: async () => { throw new Error('must not draw'); },
    fallback: () => { throw new Error('must not fall back'); },
  });
  assert.equal(same, good);
});

test('replaceInvalidPair redraws a deleted pair, marks it redrawn and clears the results', async () => {
  const dead = slot('עידן בורוליה', 'סטיבי וונדר', { bfs: { status: 'done' }, reasoner: { status: 'done' } });
  const draws = [{ start: 'גמור', goal: 'ב' }, { start: 'חתול', goal: 'כלב' }];
  const check = checker({ 'עידן בורוליה': coded('missingtitle'), גמור: coded('missingtitle') });
  const next = await replaceInvalidPair(dead, { check, draw: async () => draws.shift(), fallback: () => { throw new Error('no'); } });
  assert.equal(next.startTitle, 'חתול');
  assert.equal(next.dateKey, '2026-12-08');
  assert.equal(next.bfs, null);
  assert.equal(next.reasoner, null);
  assert.deepEqual(next.redrawn, { startTitle: 'עידן בורוליה', goalTitle: 'סטיבי וונדר', count: 2 });
});

test('a disambiguation page in the queue is replaced too', async () => {
  const check = checker({ פירושון: coded('disambiguation') });
  const next = await replaceInvalidPair(slot('פירושון', 'ב'), {
    check,
    draw: async () => ({ start: 'ג', goal: 'ד' }),
    fallback: () => { throw new Error('no'); },
  });
  assert.equal(next.startTitle, 'ג');
});

test('replaceInvalidPair lets a network failure through (the run fails and is repeated)', async () => {
  await assert.rejects(
    () => replaceInvalidPair(slot(), {
      check: checker({ א: new Error('network down') }),
      draw: async () => ({ start: 'ג', goal: 'ד' }),
      fallback: () => ({ start: 'ה', goal: 'ו' }),
    }),
    /network down/,
  );
});

// ---- redraw exhaustion: keep drawing, never crash ----

test('after POOL_REDRAWS failed redraws the built-in list takes over and the pair is found', async () => {
  const bad = coded('missingtitle');
  const check = checker({ ב1: bad, ב2: bad, ב3: bad, א: bad });
  let poolDraws = 0;
  let fallbacks = 0;
  const next = await replaceInvalidPair(slot('א', 'ב'), {
    check,
    draw: async () => { poolDraws += 1; return { start: `ב${poolDraws}`, goal: 'ג' }; },
    fallback: () => { fallbacks += 1; return { start: 'חתול', goal: 'כלב' }; },
  });
  assert.equal(poolDraws, POOL_REDRAWS);
  assert.equal(fallbacks, 1);
  assert.equal(next.startTitle, 'חתול');
  assert.equal(next.redrawn.count, POOL_REDRAWS + 1);
});

test('the pool failing (popular list down, nothing unused left) falls back instead of throwing', async () => {
  const dead = checker({ א: coded('missingtitle') });
  const next = await replaceInvalidPair(slot(), {
    check: dead,
    draw: async () => { throw new Error('pageviews'); },
    relaxed: async () => { throw new Error('pageviews'); },
    fallback: () => ({ start: 'חתול', goal: 'כלב' }),
  });
  assert.equal(next.startTitle, 'חתול');
});

test('the "used" list running dry is retried ignoring it before the built-in list', async () => {
  const dead = checker({ א: coded('missingtitle') });
  const next = await replaceInvalidPair(slot(), {
    check: dead,
    draw: async () => { throw new Error('pair'); },
    relaxed: async () => ({ start: 'ישן', goal: 'חדש' }),
    fallback: () => { throw new Error('must not be needed'); },
  });
  assert.equal(next.startTitle, 'ישן');
});

test('a Wikipedia API that calls everything missing stops at MAX_DRAWS, fails loudly and writes nothing', async () => {
  let draws = 0;
  await assert.rejects(
    () => replaceInvalidPair(slot(), {
      check: async () => { throw coded('missingtitle'); },
      draw: async () => { draws += 1; return { start: 'ג', goal: 'ד' }; },
      fallback: () => { draws += 1; return { start: 'ה', goal: 'ו' }; },
    }),
    /no usable pair/,
  );
  assert.equal(draws, MAX_DRAWS);
});

test('solveWithRedraws keeps drawing past MAX_REDRAWS until a pair has a route', async () => {
  const solved = [];
  const next = await solveWithRedraws(slot('א', 'ב'), {
    solve: async (current) => {
      solved.push(current.startTitle);
      const ok = current.startTitle === 'טוב';
      return { bfs: { status: ok ? 'done' : 'gave-up' }, reasoner: { status: 'done' }, noPath: !ok };
    },
    draw: async () => ({ start: `רע${solved.length}`, goal: 'ג' }),
    fallback: () => ({ start: 'טוב', goal: 'ד' }),
  });
  assert.equal(next.startTitle, 'טוב');
  assert.equal(next.bfs.status, 'done');
  assert.equal(solved.length, POOL_REDRAWS + 2);
  assert.equal(next.redrawn.startTitle, 'א');
});

test('solveWithRedraws keeps a pair that has a route as it is', async () => {
  const next = await solveWithRedraws(slot(), {
    solve: async () => ({ bfs: { status: 'done' }, reasoner: null, noPath: false }),
    draw: async () => { throw new Error('no'); },
    fallback: () => { throw new Error('no'); },
  });
  assert.equal(next.startTitle, 'א');
  assert.equal(next.redrawn, null);
});

test('drawWithFallback never throws because of the pool', async () => {
  const pair = await drawWithFallback({
    draw: async () => { throw new Error('pageviews'); },
    fallback: () => ({ start: 'חתול', goal: 'כלב' }),
  });
  assert.deepEqual(pair, { start: 'חתול', goal: 'כלב' });
});

test('pickFallbackPair: two different titles, avoids played titles and queued pairs, works with a tiny list', () => {
  const titles = ['א', 'ב', 'ג', 'ד'];
  for (let n = 0; n < 30; n += 1) {
    const pair = pickFallbackPair(titles, { blocked: new Set(['א', 'ב']) });
    assert.notEqual(pair.start, pair.goal);
    assert.ok(['ג', 'ד'].includes(pair.start) && ['ג', 'ד'].includes(pair.goal));
  }
  // Everything played: still a pair (reuse beats crashing).
  const reuse = pickFallbackPair(titles, { blocked: new Set(titles) });
  assert.notEqual(reuse.start, reuse.goal);
  assert.throws(() => pickFallbackPair(['א']), /no built-in pairs/);
  const queued = new Set(['ג\nד']);
  const other = pickFallbackPair(['ג', 'ד', 'ה'], { taken: queued, random: (() => { let i = 0; return () => [0, 0.5, 0.9, 0.2, 0.7][i++ % 5]; })() });
  assert.ok(!queued.has(`${other.start}\n${other.goal}`));
});

test('the built-in list file is usable as a fallback', async () => {
  const { readFileSync } = await import('node:fs');
  const { easyTitles } = await import('../src/easyPool.js');
  const titles = easyTitles(JSON.parse(readFileSync(new URL('../public/easy-pool.json', import.meta.url), 'utf8')));
  assert.ok(titles.length > 50);
  const pair = pickFallbackPair(titles);
  assert.notEqual(pair.start, pair.goal);
});

// ---- queue short, empty, blank ----

test('an empty queue is filled to LOTTERY_DAYS slots, dated from the next publish day', async () => {
  let n = 0;
  const slots = await appendPairs([], async () => ({ start: `ס${n}`, goal: `מ${n++}` }), new Date('2026-12-06T10:00:00Z'));
  assert.equal(slots.length, LOTTERY_DAYS);
  assert.equal(new Set(slots.map((entry) => entry.dateKey)).size, LOTTERY_DAYS);
  assert.ok(slots.every((entry) => entry.startTitle && entry.goalTitle));
});

test('a short queue is topped up and blank slots get a pair, dates kept', async () => {
  let n = 0;
  const draw = async () => ({ start: `ס${n}`, goal: `מ${n++}` });
  const board = normalizeBoard({ slots: [
    { dateKey: '2026-12-08', startTitle: 'א', goalTitle: 'ב' },
    { dateKey: '2026-12-09', startTitle: '', goalTitle: '' },
  ] });
  const filled = await fillBlankSlots(board.slots, draw);
  assert.equal(filled[0].startTitle, 'א');
  assert.equal(filled[1].dateKey, '2026-12-09');
  assert.ok(filled[1].startTitle);
  const full = await appendPairs(filled, draw);
  assert.equal(full.length, LOTTERY_DAYS);
  assert.deepEqual(full.map((entry) => entry.dateKey), ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']);
});

test('queue dates that drifted are put back in a row from tomorrow', () => {
  const stale = [blankSlot('2026-12-05', 'א', 'ב'), blankSlot('2026-12-06', 'ג', 'ד'), blankSlot('2026-12-07', 'ה', 'ו')];
  assert.equal(slotsNeedRedating(stale, '2026-12-08'), true);
  const fixed = redateSlots(stale, '2026-12-08');
  assert.deepEqual(fixed.map((entry) => entry.dateKey), ['2026-12-08', '2026-12-09', '2026-12-10']);
  assert.equal(fixed[1].startTitle, 'ג');
  assert.equal(slotsNeedRedating(fixed, '2026-12-08'), false);
});

// ---- (c) today's live pair mid-day ----

test('livePairGone: deleted article confirmed twice, with a control article, is gone', async () => {
  let calls = 0;
  const check = async (title) => {
    calls += 1;
    if (title === 'ב') throw coded('missingtitle');
    return title;
  };
  assert.equal(await livePairGone('א', 'ב', { check, sleep: wait }), 'ב');
  assert.ok(calls >= 5);
});

test('livePairGone: an article that is back on the second look is not gone', async () => {
  let looks = 0;
  const check = async (title) => {
    if (title === 'ב') { looks += 1; if (looks === 1) throw coded('missingtitle'); }
    return title;
  };
  assert.equal(await livePairGone('א', 'ב', { check, sleep: wait }), '');
});

test('livePairGone: a good pair, a disambiguation page and a redirect are all left alone', async () => {
  assert.equal(await livePairGone('א', 'ב', { check: checker({}), sleep: wait }), '');
  assert.equal(await livePairGone('א', 'ב', { check: checker({ ב: coded('disambiguation') }), sleep: wait }), '');
  assert.equal(await livePairGone('ישן', 'ב', { check: checker({ ישן: 'חדש' }), sleep: wait }), '');
});

test('livePairGone: a transient error is thrown and never replaces the pair', async () => {
  await assert.rejects(() => livePairGone('א', 'ב', { check: checker({ ב: new Error('network down') }), sleep: wait }), /network down/);
});

test('livePairGone: if the control article is "missing" too the API is not trusted and nothing is replaced', async () => {
  const check = async () => { throw coded('missingtitle'); };
  await assert.rejects(() => livePairGone('א', 'ב', { check, sleep: wait }), /not trusting/);
});

// ---- a route that no longer exists because links changed ----

test('recheckBfs: a route whose links still work stays, with fresh link text', async () => {
  const bfs = { status: 'done', gaveUp: false, checked: true, path: ['א', 'ב', 'ג'], pathVia: ['', ''] };
  const { bfs: kept, stale } = await recheckBfs(bfs, async () => ({ ok: true, via: ['', 'טקסט'] }));
  assert.equal(stale, false);
  assert.deepEqual(kept.pathVia, ['', 'טקסט']);
});

test('recheckBfs: a hop that is no longer a link, or a deleted page on the route, makes it stale', async () => {
  const bfs = { status: 'done', gaveUp: false, checked: true, path: ['א', 'ב', 'ג'], pathVia: ['', ''] };
  assert.deepEqual(await recheckBfs(bfs, async () => ({ ok: false, via: [], missing: ['ב'] })), { bfs: null, stale: true });
  assert.deepEqual(await recheckBfs(bfs, async () => { throw coded('missingtitle'); }), { bfs: null, stale: true });
});

test('recheckBfs: a network error is thrown, not read as stale; gave-up and error results are left alone', async () => {
  const bfs = { status: 'done', gaveUp: false, checked: true, path: ['א', 'ב'], pathVia: [''] };
  await assert.rejects(() => recheckBfs(bfs, async () => { throw new Error('network down'); }), /network down/);
  const gaveUp = { status: 'gave-up', gaveUp: true, path: [] };
  assert.deepEqual(await recheckBfs(gaveUp, async () => { throw new Error('no'); }), { bfs: gaveUp, stale: false });
  assert.deepEqual(await recheckBfs(null), { bfs: null, stale: false });
});

// ---- Wikipedia API outages and timeouts ----

function withFetch(fake, body) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  configureWikiRetry({ networkRetries: 3, timeoutMs: 0, baseDelayMs: 1, maxDelayMs: 2 });
  return Promise.resolve(body()).finally(() => {
    globalThis.fetch = real;
    configureWikiRetry({ networkRetries: 0, timeoutMs: 0, baseDelayMs: 400, maxDelayMs: 60000 });
  });
}
const okPage = (title) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({ query: { pages: [{ title, ns: 0 }] } }),
});

test('a dropped connection is retried with backoff and then succeeds', () => {
  let calls = 0;
  return withFetch(async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('fetch failed');
    return okPage('חתול');
  }, async () => {
    assert.equal(await confirmedArticle('חתול'), 'חתול');
    assert.equal(calls, 3);
  });
});

test('a 503 outage is retried, and a broken response body counts as a dropped connection', () => {
  let calls = 0;
  return withFetch(async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503, headers: new Headers(), json: async () => ({}) };
    if (calls === 2) return { ok: true, status: 200, headers: new Headers(), json: async () => { throw new SyntaxError('Unexpected end of JSON'); } };
    return okPage('כלב');
  }, async () => {
    assert.equal(await confirmedArticle('כלב'), 'כלב');
    assert.equal(calls, 3);
  });
});

test('an outage that outlasts the retries is thrown as an error, never as "article missing"', () => withFetch(async () => {
  throw new TypeError('fetch failed');
}, async () => {
  await assert.rejects(() => confirmedArticle('חתול'), (error) => error.code !== 'missingtitle' && /fetch failed/.test(error.message));
  // so the pair check passes the failure on instead of redrawing
  await assert.rejects(() => pairProblem('חתול', 'כלב'), (error) => error.code !== 'missingtitle');
}));

test('a stalled request is cut by the timeout and retried', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (url, { signal }) => {
    calls += 1;
    if (calls === 1) return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    return Promise.resolve(okPage('חתול'));
  };
  configureWikiRetry({ networkRetries: 2, timeoutMs: 20, baseDelayMs: 1, maxDelayMs: 2 });
  try {
    assert.equal(await confirmedArticle('חתול'), 'חתול');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = real;
    configureWikiRetry({ networkRetries: 0, timeoutMs: 0, baseDelayMs: 400, maxDelayMs: 60000 });
  }
});

test('Wikipedia really answering "missing" is the one answer that is read as missing', () => withFetch(async () => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({ query: { pages: [{ title: 'גמור', missing: true }] } }),
}), async () => {
  assert.equal(await pairProblem('גמור', 'כלב'), 'missing');
}));

test('retryTransient: tries again after a wait, then gives the last error', async () => {
  let calls = 0;
  const waits = [];
  const value = await retryTransient(async () => { calls += 1; if (calls < 3) throw new Error('outage'); return 'ok'; }, {
    tries: 3, delaysMs: [10, 20], sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(value, 'ok');
  assert.deepEqual(waits, [10, 20]);
  await assert.rejects(() => retryTransient(async () => { throw new Error('still down'); }, { tries: 2, delaysMs: [1], sleep: wait }), /still down/);
});

// ---- the Netlify watchdog ----

const fields = (extra) => ({ fields: extra });
const at = (iso) => new Date(iso);

test('watchdog: a published day with a fresh heartbeat has no problem', () => {
  const daily = readDaily(fields({
    lotteryDateKey: { stringValue: '2026-12-07' },
    healthCheckedAt: { timestampValue: '2026-12-07T09:00:00Z' },
  }));
  assert.deepEqual(lotteryProblems(daily, at('2026-12-07T10:00:00Z')), []);
});

test('watchdog: the staged pair counts as published, and the early hours are not reported', () => {
  const staged = readDaily(fields({
    lotteryDateKey: { stringValue: '2026-12-06' },
    next: { mapValue: { fields: { dateKey: { stringValue: '2026-12-07' } } } },
  }));
  assert.deepEqual(lotteryProblems(staged, at('2026-12-07T10:00:00Z')), []);
  const old = readDaily(fields({ lotteryDateKey: { stringValue: '2026-12-06' } }));
  assert.deepEqual(lotteryProblems(old, at('2026-12-07T01:00:00Z')), []); // 03:00 in Israel
  assert.deepEqual(lotteryProblems(old, at('2026-12-07T04:00:00Z')), ['not-published']); // 06:00
});

test('watchdog: a heartbeat older than 7 hours means the runs stopped; none recorded yet is not an alarm', () => {
  const stale = readDaily(fields({
    lotteryDateKey: { stringValue: '2026-12-07' },
    healthCheckedAt: { timestampValue: '2026-12-07T01:00:00Z' },
  }));
  assert.ok(STALE_AFTER_MS === 7 * 3600 * 1000);
  assert.deepEqual(lotteryProblems(stale, at('2026-12-07T09:00:00Z')), ['runs-stopped']);
  const none = readDaily(fields({ lotteryDateKey: { stringValue: '2026-12-07' } }));
  assert.deepEqual(lotteryProblems(none, at('2026-12-07T09:00:00Z')), []);
});

test('watchdog: emails the owner once per problem per day, only with both variables set', async () => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    if (String(url).includes('firestore')) {
      return { ok: true, json: async () => fields({ lotteryDateKey: { stringValue: '2026-12-06' } }) };
    }
    sent.push({ url, options });
    return { ok: true };
  };
  const now = at('2026-12-07T08:00:00Z');
  const result = await runWatchdog({ now, fetchImpl, env: { NAME_ALERT_TO: 'me@example.com', RESEND_API_KEY: 'k' } });
  assert.deepEqual(result.problems, ['not-published']);
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0].options.body).to[0], 'me@example.com');
  assert.equal(sent[0].options.headers['idempotency-key'], 'lottery-watchdog-not-published-2026-12-07');
  assert.match(JSON.parse(sent[0].options.body).text, /Run workflow/);
  sent.length = 0;
  const quiet = await runWatchdog({ now, fetchImpl, env: {} });
  assert.equal(quiet.sent, false);
  assert.equal(sent.length, 0);
});

test('watchdog: sends nothing from the test site or when the document cannot be read', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: false, status: 500 }; };
  assert.deepEqual(await runWatchdog({ fetchImpl, env: { WIKIGAME_ENV: 'test' } }), { skipped: 'test site' });
  assert.equal(calls, 0);
  assert.deepEqual(await runWatchdog({ fetchImpl, env: { NAME_ALERT_TO: 'a@b.c', RESEND_API_KEY: 'k' } }), { skipped: 'unreadable' });
  assert.equal(calls, 1);
  assert.match(alertEmail(['runs-stopped']).text, /7 שעות/);
});
