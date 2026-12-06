import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import {
  addIsraelDays,
  drawDistinctPair,
  israelDateKey,
  israelHour,
  sameTitle,
} from '../src/wikipedia.js';
import { israelMidnightMs, liveDailyPair } from '../src/dailyPair.js';
import {
  canonicalTitle,
  configureWikiRetry,
  confirmedArticle,
  WIKI_BOT_NAME,
  WIKI_BOT_UID,
  botScoreId,
} from '../src/wikiBot.js';
import { REASONER_NAME, REASONER_UID, reasonerScoreId } from '../src/reasonerBot.js';
import { geminiComplete } from '../src/geminiDirect.js';
import {
  BFS_MAX_ATTEMPTS,
  confirmBfsResult,
  recheckBfs,
  runBfs,
  solvePair,
} from '../src/lotteryBots.js';
import {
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
import { planRun } from '../src/lotteryPlan.js';
import {
  LOTTERY_DAYS,
  appendPairs,
  blankSlot,
  fillBlankSlots,
  normalizeBoard,
  shiftBoard,
  takenPairKeys,
} from '../src/lotteryModel.js';
import { easyTitles } from '../src/easyPool.js';
import {
  USED_COLLECTION,
  USED_DOCUMENT,
  mergeUsedTitles,
  normalizeUsedTitles,
  sameTitleList,
  usedTitleSet,
  withSeedTitles,
} from '../src/usedArticles.js';

const boardRef = () => getFirestore().collection('lotteryQueue').doc('board');
const dailyRef = () => getFirestore().collection('daily').doc('articles');
const usedRef = () => getFirestore().collection(USED_COLLECTION).doc(USED_DOCUMENT);
const scoreRef = (id) => getFirestore().collection('scores').doc(id);

function credential() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (raw) return cert(JSON.parse(raw));
  const file = new URL('../../firebase-key.json', import.meta.url);
  return cert(JSON.parse(readFileSync(file, 'utf8')));
}

function botMissing(result) {
  return !result || result.status === 'error';
}

async function usedBlocked() {
  const snap = await usedRef().get();
  return usedTitleSet(snap.exists ? snap.get('titles') : []);
}

// Well-known articles that ship with the site (web/public/easy-pool.json). When the popular-articles
// list cannot give a usable pair, a pair comes from here, with no network needed.
function fallbackTitles() {
  return easyTitles(JSON.parse(readFileSync(new URL('../public/easy-pool.json', import.meta.url), 'utf8')));
}

// Where new pairs come from, for one queue: the popular pool, the pool again ignoring the used list,
// then the built-in list. A slot being replaced is part of `taken`, so it is not drawn again.
function pairSources(slots, blocked) {
  const taken = (slot) => takenPairKeys(slot ? [...slots, slot] : slots);
  return {
    draw: (slot) => drawDistinctPair(taken(slot), new Date(), blocked),
    relaxed: (slot) => drawDistinctPair(taken(slot), new Date(), new Set()),
    fallback: () => pickFallbackPair(fallbackTitles(), { taken: taken(), blocked }),
  };
}

// Both bots on a slot. When the pair turns out to have no route at all, a new pair is drawn for
// the slot (marked redrawn on the desk) and solved, again and again: first from the popular pool,
// then from the built-in list.
function solveSlot(slot, slots, blocked) {
  return solveWithRedraws(slot, {
    solve: (current) => solvePair(current.startTitle, current.goalTitle, geminiComplete, {
      bfs: current.bfs,
      reasoner: current.reasoner,
    }),
    ...pairSources(slots, blocked),
  });
}

// A queued pair whose article was deleted since it was drawn (or became a disambiguation page, or
// both titles became the same article) is replaced before anything else reads its titles. It is
// replaced as often as needed; a network error is not an answer and is thrown instead.
async function ensureExistingPair(slot, slots, usedTitles) {
  const blocked = usedTitles || await usedBlocked();
  return replaceInvalidPair(slot, { check: confirmedArticle, ...pairSources(slots, blocked) });
}

async function polishBfs(slot) {
  if (botMissing(slot.bfs) || slot.bfs.gaveUp) return slot;
  const confirmed = await confirmBfsResult(slot.bfs);
  if (botMissing(confirmed)) {
    console.log(`rechecking ${slot.startTitle} -> ${slot.goalTitle}`);
    return { ...slot, bfs: await runBfs(slot.startTitle, slot.goalTitle) };
  }
  if (!confirmed?.checked) throw new Error('unverified path');
  if (confirmed === slot.bfs) return slot;
  return { ...slot, bfs: confirmed };
}

// Everything the head of the queue needs before it is staged or published: its articles exist, its
// route still works (links change over the days a pair waits in the queue), and both bots have a
// result. A pair that fails any of these is redrawn. Mutates slots[0] and saves the board.
async function prepareHead(slots, publishedDateKey) {
  const existing = await ensureExistingPair(slots[0], slots);
  if (existing !== slots[0]) {
    slots[0] = existing;
    await saveBoard(slots, publishedDateKey);
  }
  const { bfs, stale } = await recheckBfs(slots[0].bfs);
  if (stale) {
    console.log(`route no longer works, searching again: ${slots[0].startTitle} -> ${slots[0].goalTitle}`);
    slots[0] = { ...slots[0], bfs: null };
  } else if (bfs !== slots[0].bfs) {
    slots[0] = { ...slots[0], bfs };
  }
  if (stale || botMissing(slots[0].bfs) || botMissing(slots[0].reasoner)) {
    console.log(`solving ${slots[0].startTitle} -> ${slots[0].goalTitle}`);
    slots[0] = await solveSlot(slots[0], slots, await usedBlocked());
    await saveBoard(slots, publishedDateKey);
  }
  const polished = await polishBfs(slots[0]);
  if (polished !== slots[0]) {
    slots[0] = polished;
    await saveBoard(slots, publishedDateKey);
  }
}

// Bot results are saved into the slot they were computed for (original), re-read in a transaction,
// so a pair the admin changed meanwhile keeps its own (cleared) results. A redrawn slot replaces
// the pair too.
async function storeSlot(index, solved, original = solved) {
  await getFirestore().runTransaction(async (transaction) => {
    const snap = await transaction.get(boardRef());
    const board = normalizeBoard(snap.exists ? snap.data() : null);
    const slot = board.slots[index];
    if (!slot || slot.dateKey !== solved.dateKey) return;
    if (!sameTitle(slot.startTitle, original.startTitle) || !sameTitle(slot.goalTitle, original.goalTitle)) return;
    const slots = board.slots.map((entry) => ({ ...entry }));
    slots[index] = {
      ...slot,
      startTitle: solved.startTitle,
      goalTitle: solved.goalTitle,
      bfs: solved.bfs,
      reasoner: solved.reasoner,
      redrawn: solved.redrawn || null,
    };
    transaction.update(boardRef(), { slots });
  });
}

// Bot scores of a pair that was staged for a day and then replaced (the admin changed it).
async function dropStagedScores(start, goal, stamp) {
  const ids = [botScoreId(stamp, start, goal), reasonerScoreId(stamp, start, goal)];
  for (const id of ids) {
    const ref = scoreRef(id);
    const snap = await ref.get();
    if (!snap.exists) continue;
    const uid = snap.get('uid');
    if (uid !== WIKI_BOT_UID && uid !== REASONER_UID) continue;
    await ref.delete();
    console.log(`removed stale ${id}`);
  }
}

async function loadBoard() {
  const snap = await boardRef().get();
  return normalizeBoard(snap.exists ? snap.data() : null);
}

async function saveBoard(slots, publishedDateKey) {
  await boardRef().set({
    slots,
    publishedDateKey: publishedDateKey || '',
  }, { merge: true });
}

async function saveLastPublished(entry) {
  await boardRef().set({ lastPublished: entry }, { merge: true });
}

async function ensureUsedTitles() {
  return getFirestore().runTransaction(async (transaction) => {
    const snap = await transaction.get(usedRef());
    const stored = normalizeUsedTitles(snap.exists ? snap.get('titles') : []);
    const next = withSeedTitles(stored);
    if (!sameTitleList(stored, next)) transaction.set(usedRef(), { titles: next });
    return next;
  });
}

async function rememberPlayed(start, goal) {
  return getFirestore().runTransaction(async (transaction) => {
    const snap = await transaction.get(usedRef());
    const stored = normalizeUsedTitles(snap.exists ? snap.get('titles') : []);
    const next = mergeUsedTitles(stored, [start, goal]);
    if (!sameTitleList(stored, next)) transaction.set(usedRef(), { titles: next });
    return next;
  });
}

// A queue that is short, empty, or has blank slots is filled up. A pair comes from the popular pool,
// and from the built-in list when the pool is unreachable, so this never fails for lack of a pair.
async function ensureSlots(blocked) {
  let board = await loadBoard();
  if (board.slots.length >= LOTTERY_DAYS && board.slots.every((slot) => slot.startTitle && slot.goalTitle)) {
    return board;
  }
  const draw = (taken) => drawWithFallback({
    draw: () => drawDistinctPair(taken, new Date(), blocked),
    relaxed: () => drawDistinctPair(taken, new Date(), new Set()),
    fallback: () => pickFallbackPair(fallbackTitles(), { taken, blocked }),
  });
  const filled = await fillBlankSlots(board.slots, draw);
  const slots = await appendPairs(filled, draw);
  await saveBoard(slots, board.publishedDateKey);
  console.log(`queue was short or had blank slots, now ${slots.length} slots`);
  board = await loadBoard();
  return board;
}

function scoreBody(kind, result, start, goal, stamp) {
  const reached = !result.gaveUp;
  const goalTitle = reached ? (result.path[result.path.length - 1] || goal) : goal;
  const base = {
    mode: 'daily',
    // The Israel day the score belongs to. The leaderboard asks for daily rows by this field.
    dayKey: israelDateKey(new Date(stamp)),
    pagesVisited: result.pagesVisited,
    timeTaken: result.timeTaken,
    path: result.path,
    startTitle: result.path[0] || start,
    goalTitle,
    timestamp: Timestamp.fromMillis(stamp),
    ...(result.gaveUp ? { gaveUp: true } : {}),
  };
  if (kind === 'bfs') {
    return {
      ...base,
      uid: WIKI_BOT_UID,
      name: result.gaveUp ? '' : WIKI_BOT_NAME,
      bot: true,
      pathVia: result.pathVia || [],
    };
  }
  return {
    ...base,
    uid: REASONER_UID,
    name: REASONER_NAME,
    reasoner: true,
  };
}

async function createScore(id, data) {
  try {
    await getFirestore().collection('scores').doc(id).create(data);
    console.log(`stored ${id}`);
  } catch (error) {
    if (error?.code === 6 || error?.code === 'already-exists') {
      console.log(`score exists ${id}`);
      return;
    }
    throw error;
  }
}

async function createBotScores(slot, start, goal, stamp) {
  if (slot.bfs && slot.bfs.status !== 'error') {
    const linked = !slot.bfs.gaveUp && Array.isArray(slot.bfs.path) && slot.bfs.path.length > 1;
    if (linked && !slot.bfs.checked) throw new Error('unverified path');
    await createScore(botScoreId(stamp, start, goal), scoreBody('bfs', slot.bfs, start, goal, stamp));
  }
  if (slot.reasoner && slot.reasoner.status !== 'error') {
    await createScore(
      reasonerScoreId(stamp, start, goal),
      scoreBody('reasoner', slot.reasoner, start, goal, stamp),
    );
  }
}

async function canonicalOrEmpty(title) {
  try {
    return await canonicalTitle(title);
  } catch (error) {
    if (error?.code === 'missingtitle') return '';
    throw error;
  }
}

// Every pair and its bot scores are stamped at 00:00 Israel time of their day, whenever the job
// actually runs. That keeps the score ids the same for the evening staging and the publish.
async function publishSlot(slot, dateKey) {
  const start = await canonicalTitle(slot.startTitle);
  const goal = await canonicalTitle(slot.goalTitle);
  const stamp = israelMidnightMs(dateKey);
  const before = await dailyRef().get();
  const staged = before.exists ? before.get('next') : null;
  if (staged?.dateKey === dateKey
    && !(sameTitle(staged.startArticleTitle, start) && sameTitle(staged.targetArticleTitle, goal))) {
    await dropStagedScores(staged.startArticleTitle, staged.targetArticleTitle, stamp);
  }
  await dailyRef().set({
    startArticleTitle: start,
    targetArticleTitle: goal,
    timestamp: Timestamp.fromMillis(stamp),
    lotteryDateKey: dateKey,
  });
  await rememberPlayed(start, goal);
  await saveLastPublished({
    startTitle: start,
    goalTitle: goal,
    stamp,
    dateKey,
  });
  console.log(`published ${start} -> ${goal} for ${dateKey}`);
  await createBotScores(slot, start, goal, stamp);
}

// In the evening, put tomorrow's pair in daily/articles.next and create its bot scores stamped
// at the coming midnight. The site switches to it at 00:00 by itself (see src/dailyPair.js), so a
// late or skipped GitHub run at midnight no longer leaves yesterday's pair and table up.
async function stageTomorrow(today) {
  const tomorrow = addIsraelDays(today, 1);
  const snap = await dailyRef().get();
  const staged = snap.exists ? snap.get('next') : null;
  const board = await loadBoard();
  if (board.publishedDateKey !== today) {
    console.log('today is not published yet, nothing to stage');
    return;
  }
  const slots = board.slots.slice();
  if (slots.length && slotsNeedRedating(slots, tomorrow)) {
    // A skipped run or a hand edit left the queue dated wrongly; put it back in a row.
    console.log(`queue dates were ${slots.map((slot) => slot.dateKey).join(', ')}, now from ${tomorrow}`);
    slots.splice(0, slots.length, ...redateSlots(slots, tomorrow));
    await saveBoard(slots, board.publishedDateKey);
  }
  const head = slots[0];
  if (!head?.startTitle || !head?.goalTitle) {
    console.log('queue head is empty, nothing to stage');
    return;
  }
  // Staged already, and both articles still fine (the evening runs repeat this check, so a pair that
  // lost an article after staging is replaced and staged again before midnight).
  if (staged?.dateKey === tomorrow
    && sameTitle(staged.startArticleTitle, await canonicalOrEmpty(head.startTitle))
    && sameTitle(staged.targetArticleTitle, await canonicalOrEmpty(head.goalTitle))
    && !(await pairProblem(head.startTitle, head.goalTitle))) {
    console.log(`already staged ${tomorrow}`);
    return;
  }
  await prepareHead(slots, board.publishedDateKey);
  const start = await canonicalTitle(slots[0].startTitle);
  const goal = await canonicalTitle(slots[0].goalTitle);
  const stamp = israelMidnightMs(tomorrow);
  if (staged?.dateKey === tomorrow
    && !(sameTitle(staged.startArticleTitle, start) && sameTitle(staged.targetArticleTitle, goal))) {
    // The admin changed tomorrow's pair after it was staged, or one of its articles was replaced.
    await dropStagedScores(staged.startArticleTitle, staged.targetArticleTitle, stamp);
  }
  await createBotScores(slots[0], start, goal, stamp);
  await dailyRef().set({
    next: {
      startArticleTitle: start,
      targetArticleTitle: goal,
      timestamp: Timestamp.fromMillis(stamp),
      dateKey: tomorrow,
    },
  }, { merge: true });
  console.log(`staged ${start} -> ${goal} for ${tomorrow}`);
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// GitHub starts scheduled runs late, so the workflow starts before midnight and waits here.
async function waitForIsraelMidnight() {
  const today = israelDateKey();
  if (israelHour() !== 23) return;
  console.log('waiting for midnight in Israel');
  while (israelDateKey() === today) await sleep(5000);
  await sleep(2000);
}

// Another writer (an old scheduled job outside this repo) can replace the daily pair with a
// random one. Put today's queued pair back if that happened.
async function restorePublished(board, today) {
  const snap = await dailyRef().get();
  const data = snap.exists ? snap.data() : {};
  if (data?.lotteryDateKey === today) return;
  if (data?.next?.dateKey === today) return;
  const kept = board.lastPublished;
  if (!kept?.startTitle || !kept?.goalTitle || kept.dateKey !== today) {
    console.log('daily pair was replaced, and no published pair is stored to restore');
    return;
  }
  await dailyRef().set({
    startArticleTitle: kept.startTitle,
    targetArticleTitle: kept.goalTitle,
    timestamp: Timestamp.fromMillis(kept.stamp),
    lotteryDateKey: today,
  });
  console.log(`restored ${kept.startTitle} -> ${kept.goalTitle}`);
}

// Steps that fail are collected, never allowed to stop the steps after them (a failed staging must
// not stop the publish, a failed audit must not stop the live-pair check), and the run ends red when
// any step failed, so the failure is visible. A step is first tried again a few times after a wait:
// a Wikipedia or Google outage of a few minutes then costs nothing. The scheduled runs that follow
// during the day are the catch-up for anything that still failed.
const problems = [];

async function step(name, action) {
  try {
    await retryTransient(action, {
      tries: Number(process.env.LOTTERY_STEP_TRIES) || 3,
      delaysMs: process.env.LOTTERY_STEP_TRIES ? [1000] : [60000, 120000],
      onRetry: (error, attempt) => console.error(`${name}: attempt ${attempt} failed (${error?.message || error}), trying again after a wait`),
    });
  } catch (error) {
    console.error(error);
    problems.push({ name, error });
    console.error(`::error title=${name} failed::${error?.message || error}`);
  }
}

async function main() {
  const hour = israelHour(new Date());
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || process.env.LOTTERY_FORCE === '1';
  // Fill a short or empty queue first: staging and publishing both need a head.
  await step('Refilling the queue', async () => {
    await ensureSlots(usedTitleSet(await ensureUsedTitles()));
  });
  const publishedToday = (await loadBoard()).publishedDateKey === israelDateKey(new Date());
  const plan = planRun({ hour, manual, publishedToday });
  if (plan.stage) await step("Staging tomorrow's pair", () => stageTomorrow(israelDateKey(new Date())));
  if (!plan.publish) {
    console.log(hour >= 20 ? 'evening run, nothing more to do' : 'not near midnight in Israel, today is already published');
    return;
  }
  if (hour > 6 && hour !== 23 && !manual) console.log("catch-up: today's pair was never published");
  await step("Publishing today's pair", publishToday);
}

async function publishToday() {
  await waitForIsraelMidnight();
  const now = new Date();
  const today = israelDateKey(now);
  const usedTitles = await ensureUsedTitles();
  const board = await ensureSlots(usedTitleSet(usedTitles));
  if (board.publishedDateKey === today) {
    console.log('already published');
    await restorePublished(board, today);
    return;
  }

  const slots = board.slots.slice();
  if (!slots[0]?.startTitle || !slots[0]?.goalTitle) throw new Error('empty queue');
  await prepareHead(slots, board.publishedDateKey);
  await publishSlot(slots[0], today);

  const blocked = await usedBlocked();
  const sources = pairSources(slots, blocked);
  const drawn = await drawWithFallback({
    draw: () => sources.draw(),
    relaxed: () => sources.relaxed(),
    fallback: sources.fallback,
  });
  const shifted = shiftBoard(slots, today, drawn);
  const last = shifted.length - 1;
  console.log(`new fifth ${shifted[last].startTitle} -> ${shifted[last].goalTitle}`);
  await saveBoard(shifted, today);
  console.log(`queue now starts ${shifted[0].dateKey}`);
  await restorePublished(await loadBoard(), today);
}

// Queued pairs behind the head are checked on every run: a pair that lost an article days before its
// turn is replaced now, not at the evening before it is staged. (The head is checked by staging and
// publishing.) The replaced slot is solved later by the backfill.
async function auditQueue() {
  const board = await loadBoard();
  const blocked = await usedBlocked();
  const slots = board.slots.map((slot) => ({ ...slot }));
  for (let index = 1; index < slots.length; index += 1) {
    const slot = slots[index];
    if (!slot.startTitle || !slot.goalTitle) continue;
    const fixed = await ensureExistingPair(slot, slots, blocked);
    if (fixed === slot) continue;
    await storeSlot(index, fixed, slot);
    slots[index] = fixed;
  }
}

// Today's pair is live, people are playing it, and one of its articles is deleted: nobody who has
// not played yet can start the game. It is replaced for the same date, by a pair whose route was
// found, once Wikipedia has said "missing" twice (and answered for a control article). Results
// already saved stay as they are; see LOTTERY.md for the trade-off. A transient error never replaces
// anything.
async function guardLivePair(today) {
  const snap = await dailyRef().get();
  const data = snap.exists ? snap.data() : null;
  if (!data || data.lotteryDateKey !== today) return;
  const start = data.startArticleTitle;
  const goal = data.targetArticleTitle;
  if (!start || !goal) return;
  const gone = await livePairGone(start, goal);
  if (!gone) return;
  console.error(`::warning title=Today's pair lost an article::${gone} no longer exists, replacing today's pair`);
  const board = await loadBoard();
  const blocked = await usedBlocked();
  const slots = board.slots;
  const dead = blankSlot(today, start, goal);
  let fresh = await replaceInvalidPair(dead, { check: confirmedArticle, ...pairSources(slots, blocked) });
  fresh = await solveSlot(fresh, [...slots], blocked);
  const newStart = await canonicalTitle(fresh.startTitle);
  const newGoal = await canonicalTitle(fresh.goalTitle);
  const stamp = israelMidnightMs(today);
  // The bot rows of the dead pair go (they describe a route through a deleted page). Players' rows
  // are never touched.
  await dropStagedScores(start, goal, stamp);
  const replaced = [
    ...(Array.isArray(data.replaced) ? data.replaced : []).slice(-4),
    { startArticleTitle: start, targetArticleTitle: goal, missing: gone, at: Timestamp.now() },
  ];
  await dailyRef().set({
    startArticleTitle: newStart,
    targetArticleTitle: newGoal,
    timestamp: Timestamp.fromMillis(stamp),
    lotteryDateKey: today,
    replaced,
  }, { merge: true });
  await rememberPlayed(newStart, newGoal);
  await saveLastPublished({ startTitle: newStart, goalTitle: newGoal, stamp, dateKey: today });
  console.log(`replaced today's pair ${start} -> ${goal} with ${newStart} -> ${newGoal}`);
  await createBotScores(fresh, newStart, newGoal, stamp);
}

// Fill in whatever is missing: bot results on queued slots (a failed run, or a pair the admin
// changed with the desk closed), and today's bot scores if they were never written.
async function backfill(today) {
  const snap = await dailyRef().get();
  const live = liveDailyPair(snap.exists ? snap.data() : null);
  if (live.live && live.start && live.goal && live.dateKey === today) {
    const stamp = israelMidnightMs(today);
    const start = await canonicalTitle(live.start);
    const goal = await canonicalTitle(live.goal);
    const [bfsDone, reasonerDone] = await Promise.all([
      scoreRef(botScoreId(stamp, start, goal)).get().then((doc) => doc.exists),
      scoreRef(reasonerScoreId(stamp, start, goal)).get().then((doc) => doc.exists),
    ]);
    if (!bfsDone || !reasonerDone) {
      console.log(`today's bot scores missing (${bfsDone ? '' : 'bfs '}${reasonerDone ? '' : 'reasoner'}), solving ${start} -> ${goal}`);
      // Today's pair is already live, so a pair with no route is not redrawn here.
      const solved = await solvePair(start, goal, geminiComplete, {
        bfs: bfsDone ? { status: 'done' } : null,
        reasoner: reasonerDone ? { status: 'done' } : null,
      });
      const bfs = bfsDone || botMissing(solved.bfs) ? null : solved.bfs;
      const reasoner = reasonerDone || botMissing(solved.reasoner) ? null : solved.reasoner;
      await createBotScores({ bfs, reasoner }, start, goal, stamp);
    }
  }

  // Scheduled runs late in the evening leave the queue alone, so they never hold up the midnight run.
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && hour >= 21) {
    console.log('late evening, queue backfill skipped');
    return;
  }

  const board = await loadBoard();
  const blocked = await usedBlocked();
  const slots = board.slots.map((slot) => ({ ...slot }));
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (!slotNeedsSolving(slot)) continue;
    console.log(`solving slot ${slot.dateKey}: ${slot.startTitle} -> ${slot.goalTitle}`);
    const solved = await solveSlot(slot, slots, blocked);
    await storeSlot(index, solved, slot);
    slots[index] = solved;
  }
}

// A search that already failed all its attempts is tried again by a manual run, or at midnight,
// not by every scheduled run.
function slotNeedsSolving(slot) {
  if (!slot.startTitle || !slot.goalTitle) return false;
  const spent = slot.bfs?.status === 'error' && slot.bfs.attempts >= BFS_MAX_ATTEMPTS
    && process.env.GITHUB_EVENT_NAME === 'schedule';
  return (botMissing(slot.bfs) && !spent) || botMissing(slot.reasoner);
}

// Read-only report of what a real run would do. LOTTERY_DRY_RUN=1.
async function dryRun() {
  const now = new Date();
  const today = israelDateKey(now);
  const board = await loadBoard();
  const snap = await dailyRef().get();
  const data = snap.exists ? snap.data() : null;
  const live = liveDailyPair(data, now);
  console.log(`israel ${today} hour ${israelHour(now)}; queue published for ${board.publishedDateKey || '-'}`);
  console.log(`live pair: ${live.start} -> ${live.goal} (${live.dateKey}, live=${live.live})`);
  console.log(`staged next: ${data?.next ? `${data.next.startArticleTitle} -> ${data.next.targetArticleTitle} (${data.next.dateKey})` : '-'}`);
  if (data?.next?.startArticleTitle && data?.next?.targetArticleTitle) {
    const problem = await pairProblem(data.next.startArticleTitle, data.next.targetArticleTitle);
    console.log(`staged next pair: ${problem ? `PROBLEM (${problem}), the evening run would stage a new pair` : 'articles fine'}`);
  }
  if (live.live && live.start && live.goal) {
    const problem = await pairProblem(live.start, live.goal);
    console.log(`live pair: ${problem === 'missing' ? 'ARTICLE MISSING, a real run would replace it (after confirming twice)' : `articles fine${problem ? ` (${problem}, left alone)` : ''}`}`);
    const heartbeat = data?.healthCheckedAt?.toDate?.();
    console.log(`last healthy run: ${heartbeat ? heartbeat.toISOString() : 'none recorded yet'}`);
    if (problem !== 'missing') {
      const stamp = israelMidnightMs(live.dateKey);
      const start = await canonicalTitle(live.start);
      const goal = await canonicalTitle(live.goal);
      const bfs = (await scoreRef(botScoreId(stamp, start, goal)).get()).exists;
      const reasoner = (await scoreRef(reasonerScoreId(stamp, start, goal)).get()).exists;
      console.log(`today's bot scores: bfs=${bfs ? 'stored' : 'MISSING'} reasoner=${reasoner ? 'stored' : 'MISSING'}`);
    }
  }
  const describe = (result) => {
    if (!result) return 'none';
    if (result.status === 'error') return `error (${result.error})${result.attempts ? ` after ${result.attempts} attempts` : ''}`;
    if (result.gaveUp) return `gave up after ${result.pagesVisited}`;
    return `${result.pagesVisited} pages${result.checked ? '' : ' (unchecked)'}${result.attempts > 1 ? ` (attempt ${result.attempts})` : ''}`;
  };
  const plan = planRun({
    hour: israelHour(now),
    manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || process.env.LOTTERY_FORCE === '1',
    publishedToday: board.publishedDateKey === today,
  });
  console.log(`a real run now would: ${plan.stage ? 'stage tomorrow, ' : ''}${plan.publish ? 'publish today' : 'do nothing'}`);
  for (const slot of board.slots) {
    const missing = slotNeedsSolving(slot);
    const redrawn = slot.redrawn ? ` | redrawn ${slot.redrawn.count}x from ${slot.redrawn.startTitle} -> ${slot.redrawn.goalTitle}` : '';
    const problem = slot.startTitle && slot.goalTitle ? await pairProblem(slot.startTitle, slot.goalTitle) : 'empty';
    const gone = problem ? ` | ARTICLE PROBLEM (${problem}), WOULD REDRAW` : '';
    console.log(`slot ${slot.dateKey}: ${slot.startTitle} -> ${slot.goalTitle} | bfs ${describe(slot.bfs)} | reasoner ${describe(slot.reasoner)}${redrawn}${gone}${missing ? ' | WOULD SOLVE' : ''}`);
  }
}

// The public daily document carries the time of the last run that finished with no failed step.
// The Netlify watchdog (netlify/functions/lottery-watchdog.js) reads it, so the owner is told when
// runs stop or keep failing, whatever the reason (GitHub schedule disabled or skipped, a bug, an outage).
async function writeHeartbeat() {
  await dailyRef().set({ healthCheckedAt: Timestamp.now() }, { merge: true });
}

async function run() {
  // A Wikipedia outage of a few minutes is waited out inside each request (growing waits), and a
  // request that stalls is cut after 45 seconds and sent again.
  configureWikiRetry({ networkRetries: 6, timeoutMs: 45000, baseDelayMs: 1000 });
  if (process.env.LOTTERY_DRY_RUN === '1') {
    await dryRun();
    return;
  }
  await main();
  const today = israelDateKey(new Date());
  await step('Checking the queue', auditQueue);
  await step("Checking today's live pair", () => guardLivePair(today));
  await step('Backfilling bot results', () => backfill(today));
  if (!problems.length) {
    try {
      await writeHeartbeat();
    } catch (error) {
      console.error(error);
    }
  }
  // A search that ran out of time may still have requests open.
  process.exit(problems.length ? 1 : 0);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  try {
    initializeApp({ credential: credential() });
  } catch (error) {
    console.error(error?.message || error);
    console.error('Set GOOGLE_SERVICE_ACCOUNT_JSON, or place firebase-key.json at the repo root.');
    process.exit(1);
  }

  if (!process.env.GEMINI_API_KEY && process.env.LOTTERY_DRY_RUN !== '1') {
    console.error('Missing GEMINI_API_KEY');
    process.exit(1);
  }

  run().catch((error) => {
    console.error(error?.message || error);
    process.exit(1);
  });
}
