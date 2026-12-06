// The self-healing rules of the daily lottery job, kept apart from the script so each one can be
// tested without Wikipedia or Firestore (every outside call is a parameter).
//
// The rule behind all of them: a pair is replaced only when Wikipedia gives a definite answer that
// it is unusable (article deleted, now a disambiguation page, both titles now the same article).
// A network error, timeout or API failure is never such an answer. It is thrown, the run fails or
// waits, and a later run does the job.
import { confirmedArticle } from './wikiBot.js';
import { redrawnSlot } from './lotteryModel.js';
import { addIsraelDays, normalizeTitle, sameTitle } from './wikipedia.js';

// The first draws come from the popular-articles pool. After this many failed redraws the job stops
// asking the pool and takes pairs from the built-in list of well-known articles.
export const POOL_REDRAWS = 3;
// A hard stop, so a Wikipedia API that wrongly calls everything "missing" cannot loop forever. It
// is never reached in practice; the run fails (red) and nothing is written.
export const MAX_DRAWS = 40;

// '' when both articles are usable, else 'missing' | 'disambiguation' | 'same'. Network and API
// errors are not caught. `check(title)` resolves redirects and throws code missingtitle or
// disambiguation (confirmedArticle).
export async function pairProblem(start, goal, check = confirmedArticle) {
  const resolved = [];
  for (const title of [start, goal]) {
    try {
      resolved.push(await check(title));
    } catch (error) {
      if (error?.code === 'missingtitle') return 'missing';
      if (error?.code === 'disambiguation') return 'disambiguation';
      throw error;
    }
  }
  return sameTitle(resolved[0], resolved[1]) ? 'same' : '';
}

// One new pair. The pool first; when it fails (popular list unreachable, nothing unused left) or the
// redraws so far reached POOL_REDRAWS, the fallback, which needs no network.
async function drawReplacement({ draw, relaxed, fallback }, redraws) {
  if (redraws < POOL_REDRAWS) {
    try {
      return await draw();
    } catch (error) {
      console.log(`pool draw failed (${error?.message || error}), trying again without the used list`);
    }
    if (relaxed) {
      try {
        return await relaxed();
      } catch (error) {
        console.log(`relaxed draw failed (${error?.message || error}), using the built-in list`);
      }
    }
  }
  return fallback();
}

// A pair for a new slot or a refill: never throws because of the pool.
export function drawWithFallback(deps) {
  return drawReplacement(deps, 0);
}

// A queued pair with a deleted (or disambiguation, or duplicated) article is replaced, as many times
// as it takes. `draw`, `relaxed` and `fallback` return { start, goal }.
export async function replaceInvalidPair(slot, { check, draw, relaxed, fallback }) {
  let next = slot;
  for (let redraws = 0; ; redraws += 1) {
    const problem = await pairProblem(next.startTitle, next.goalTitle, check);
    if (!problem) return next;
    if (redraws >= MAX_DRAWS) throw new Error(`no usable pair for ${slot.dateKey} after ${redraws} draws`);
    const pair = await drawReplacement({ draw: () => draw(next), relaxed: relaxed && (() => relaxed(next)), fallback }, redraws);
    console.log(`${problem} article in ${next.startTitle} -> ${next.goalTitle}, redrawn as ${pair.start} -> ${pair.goal}`);
    next = redrawnSlot(next, pair);
  }
}

// Both bots on a slot. When the pair turns out to have no route, a new pair is drawn and solved,
// again and again (pool first, then the built-in list) instead of giving up after a few tries.
// `solve(slot)` returns { bfs, reasoner, noPath }.
export async function solveWithRedraws(slot, { solve, draw, relaxed, fallback }) {
  let next = { ...slot };
  for (let redraws = 0; ; redraws += 1) {
    const solved = await solve(next);
    next = { ...next, bfs: solved.bfs, reasoner: solved.reasoner };
    if (!solved.noPath) return next;
    if (redraws >= MAX_DRAWS) {
      console.error(`::warning title=No route found::${next.startTitle} -> ${next.goalTitle} kept after ${redraws} redraws`);
      return next;
    }
    const pair = await drawReplacement({ draw: () => draw(next), relaxed: relaxed && (() => relaxed(next)), fallback }, redraws);
    console.log(`no route ${next.startTitle} -> ${next.goalTitle}, redrawn as ${pair.start} -> ${pair.goal}`);
    next = redrawnSlot(next, pair);
  }
}

// Random pair from the built-in list (web/public/easy-pool.json), preferring titles that were not
// played and are not in a queued pair. Works with no network at all.
export function pickFallbackPair(titles, { taken = new Set(), blocked = new Set(), random = Math.random } = {}) {
  const unique = [...new Set((titles || []).map((title) => normalizeTitle(title)).filter(Boolean))];
  if (unique.length < 2) throw new Error('no built-in pairs');
  const fresh = unique.filter((title) => !blocked.has(title));
  const pool = fresh.length >= 2 ? fresh : unique;
  const pick = () => pool[Math.floor(random() * pool.length)];
  let pair = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const start = pick();
    const goal = pick();
    if (sameTitle(start, goal)) continue;
    pair = { start, goal };
    if (!taken.has(`${start}\n${goal}`)) break;
  }
  if (!pair) {
    pair = { start: pool[0], goal: pool[1] };
  }
  return pair;
}

// Tomorrow's pair is staged only when the queue head is dated tomorrow. A board whose dates drifted
// (a skipped run, a hand edit) is put back in a row starting at firstDateKey.
export function redateSlots(slots, firstDateKey) {
  return slots.map((slot, index) => ({ ...slot, dateKey: addIsraelDays(firstDateKey, index) }));
}

export function slotsNeedRedating(slots, firstDateKey) {
  return slots.some((slot, index) => slot.dateKey !== addIsraelDays(firstDateKey, index));
}

// Is today's live pair really gone? Only a definite "missing" counts, it has to be answered twice
// (waitMs apart), and a well-known control article has to resolve in the same moments, so a
// misbehaving API that wrongly says "missing" never replaces a pair people are playing.
export async function livePairGone(start, goal, {
  check = confirmedArticle,
  control = 'ישראל',
  waitMs = 30000,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const gone = async () => {
    for (const title of [start, goal]) {
      try {
        await check(title);
      } catch (error) {
        if (error?.code === 'missingtitle') return title;
        if (error?.code === 'disambiguation') continue;
        throw error;
      }
    }
    return '';
  };
  const first = await gone();
  if (!first) return '';
  await sleep(waitMs);
  const second = await gone();
  if (!second) return '';
  try {
    await check(control);
  } catch (error) {
    throw new Error(`control article check failed (${error?.message || error}), not trusting "missing"`);
  }
  return second;
}

// A step that failed for a transient reason is tried again after a wait, then the error is thrown.
export async function retryTransient(action, { tries = 3, delaysMs = [120000, 300000], sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), onRetry } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action(attempt);
    } catch (error) {
      if (attempt >= tries) throw error;
      onRetry?.(error, attempt);
      await sleep(delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0);
    }
  }
}
