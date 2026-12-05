// Run with: npm test (from web/). The daily lottery job and a queued pair whose article was deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFS_MAX_ATTEMPTS,
  MAX_REDRAWS,
  replaceMissingPair,
  runBfs,
  solvePair,
  titlesExist,
} from '../src/lotteryBots.js';
import { planRun } from '../src/lotteryPlan.js';

function missingError() {
  const error = new Error('missing');
  error.code = 'missingtitle';
  return error;
}

const route = { path: ['א', 'ב'], via: [], pagesVisited: 2, timeTaken: 0.1 };

test('a missing article is a certain "no route", not a failure to retry', async () => {
  let searches = 0;
  const result = await runBfs('עידן בורוליה', 'סטיבי וונדר', {
    search: async () => { searches += 1; throw missingError(); },
  });
  assert.equal(searches, 1);
  assert.equal(result.missingTitle, true);
  assert.equal(result.status, 'error');
});

test('solvePair stops at once on a missing article and reports noPath', async () => {
  let searches = 0;
  const solved = await solvePair('עידן בורוליה', 'סטיבי וונדר', async () => ({}), {
    skipReasoner: true,
    search: async () => { searches += 1; throw missingError(); },
  });
  assert.equal(searches, 1);
  assert.equal(solved.noPath, true);
  assert.equal(solved.reasoner, null);
  assert.equal(solved.bfs.missingTitle, true);
});

test('a network failure is retried and never redrawn', async () => {
  let searches = 0;
  const solved = await solvePair('א', 'ב', async () => ({ gaveUp: true, path: [] }), {
    skipReasoner: true,
    search: async () => { searches += 1; throw new Error('network down'); },
  });
  assert.equal(searches, BFS_MAX_ATTEMPTS);
  assert.equal(solved.noPath, false);
  assert.equal(solved.bfs.status, 'error');
});

test('a search that fails once and then finds a route is not redrawn', async () => {
  let searches = 0;
  const solved = await solvePair('א', 'ב', async () => ({}), {
    skipReasoner: true,
    search: async () => {
      searches += 1;
      if (searches === 1) throw new Error('rate limited');
      return route;
    },
  });
  assert.equal(searches, 2);
  assert.equal(solved.noPath, false);
  assert.equal(solved.bfs.status, 'done');
});

test('runBfs reports a timeout as timedOut, without missingTitle', async () => {
  const result = await runBfs('א', 'ב', {
    timeLimitMs: 5,
    search: (start, goal, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')));
    }),
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.missingTitle, undefined);
});

test('a genuine "no route" still needs the reasoner to agree before the pair is redrawn', async () => {
  const noRoute = async () => null;
  const none = await solvePair('א', 'ב', async () => ({}), { search: noRoute, reasoner: { status: 'gave-up', gaveUp: true } });
  assert.equal(none.noPath, true);
  const found = await solvePair('א', 'ב', async () => ({}), {
    search: noRoute,
    reasoner: { status: 'done', gaveUp: false, path: ['א', 'ב'] },
  });
  assert.equal(found.noPath, false);
});

test('titlesExist: false only for a definite missing answer', async () => {
  const resolve = async (title) => {
    if (title === 'גמור') throw missingError();
    if (title === 'רשת') throw new Error('network down');
    return title;
  };
  assert.equal(await titlesExist('חי', 'חי2', resolve), true);
  assert.equal(await titlesExist('גמור', 'חי', resolve), false);
  assert.equal(await titlesExist('חי', 'גמור', resolve), false);
  await assert.rejects(() => titlesExist('רשת', 'חי', resolve), /network down/);
});

test('replaceMissingPair keeps an existing pair as it is', async () => {
  const slot = { dateKey: '2026-12-05', startTitle: 'א', goalTitle: 'ב', bfs: null, reasoner: null, redrawn: null };
  const same = await replaceMissingPair(slot, {
    exists: async () => true,
    draw: async () => { throw new Error('must not draw'); },
  });
  assert.equal(same, slot);
});

test('replaceMissingPair redraws a deleted pair, marks it redrawn and clears old results', async () => {
  const slot = {
    dateKey: '2026-12-05',
    startTitle: 'עידן בורוליה',
    goalTitle: 'סטיבי וונדר',
    bfs: { status: 'error' },
    reasoner: { status: 'error' },
    redrawn: null,
  };
  const draws = [{ start: 'גמור', goal: 'ב' }, { start: 'חתול', goal: 'כלב' }];
  const exists = async (start) => start !== 'עידן בורוליה' && start !== 'גמור';
  const next = await replaceMissingPair(slot, { exists, draw: async () => draws.shift() });
  assert.equal(next.startTitle, 'חתול');
  assert.equal(next.goalTitle, 'כלב');
  assert.equal(next.dateKey, '2026-12-05');
  assert.equal(next.bfs, null);
  assert.equal(next.reasoner, null);
  assert.deepEqual(next.redrawn, { startTitle: 'עידן בורוליה', goalTitle: 'סטיבי וונדר', count: 2 });
});

test('replaceMissingPair gives up (and the job fails loudly) after MAX_REDRAWS', async () => {
  let draws = 0;
  await assert.rejects(
    () => replaceMissingPair(
      { dateKey: '2026-12-05', startTitle: 'א', goalTitle: 'ב' },
      { exists: async () => false, draw: async () => { draws += 1; return { start: 'ג', goal: 'ד' }; } },
    ),
    /no existing pair/,
  );
  assert.equal(draws, MAX_REDRAWS);
});

test('replaceMissingPair lets a network failure through (the run fails and is repeated)', async () => {
  await assert.rejects(
    () => replaceMissingPair(
      { dateKey: '2026-12-05', startTitle: 'א', goalTitle: 'ב' },
      { exists: async () => { throw new Error('network down'); }, draw: async () => ({ start: 'ג', goal: 'ד' }) },
    ),
    /network down/,
  );
});

test('planRun: midnight hours always publish, evenings stage, daytime publishes only as a catch-up', () => {
  // Midnight to 06:xx (catch-up of the midnight runs, as before).
  for (const hour of [0, 1, 6]) {
    assert.deepEqual(planRun({ hour, publishedToday: true }), { stage: false, publish: true });
  }
  // Daytime: nothing to do when today is published ...
  for (const hour of [7, 12, 19]) {
    assert.deepEqual(planRun({ hour, publishedToday: true }), { stage: false, publish: false });
  }
  // ... and a catch-up publish when it never was.
  for (const hour of [7, 12, 19]) {
    assert.deepEqual(planRun({ hour, publishedToday: false }), { stage: false, publish: true });
  }
  // Evening: stage tomorrow, publish only at 23:xx (waiting for 00:00) or as a catch-up.
  for (const hour of [20, 21, 22]) {
    assert.deepEqual(planRun({ hour, publishedToday: true }), { stage: true, publish: false });
    assert.deepEqual(planRun({ hour, publishedToday: false }), { stage: true, publish: true });
  }
  assert.deepEqual(planRun({ hour: 23, publishedToday: true }), { stage: true, publish: true });
  // A manual run always publishes.
  assert.equal(planRun({ hour: 12, manual: true, publishedToday: true }).publish, true);
});
