// Last-resort alarm for the daily lottery, on Netlify so it does not depend on GitHub Actions.
//
// The lottery job heals everything it can by itself (see LOTTERY.md). This function only tells the
// owner when the job itself is not running: GitHub switched the schedule off (it does after 60
// days with no activity in the repository), runs keep failing, or today's pair never got published.
// It reads the public daily document (no credentials) and emails NAME_ALERT_TO through Resend
// (RESEND_API_KEY), the same setup as name-alert. Resend's idempotency key keeps it to one email
// per problem per day. Without those two variables it only logs. It never changes any data.
//
// Runs on the production site only (the test site sets WIKIGAME_ENV=test).
const PROJECT_ID = 'wikigame-5ebec';
const DAILY_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/daily/articles`;
const WORKFLOW_URL = 'https://github.com/OmriOmri31/WikiGame/actions/workflows/lottery-midnight.yml';
const ALERT_FROM = 'WikiGame <onboarding@resend.dev>';

// Scheduled runs are at most 3 hours apart and GitHub starts them up to an hour late, so a run that
// finished healthy within the last 7 hours means the schedule is alive.
export const STALE_AFTER_MS = 7 * 60 * 60 * 1000;
// The site switches to the staged pair at 00:00 by itself, and the catch-up runs publish after that.
// An unpublished day is only reported from 05:30, when those runs have had their chances.
export const UNPUBLISHED_FROM_MINUTES = 5 * 60 + 30;

export const config = { schedule: '0 * * * *' };

function israelParts(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    text: `${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}`,
  };
}

// Firestore's REST format -> the three values the check needs.
export function readDaily(document) {
  const fields = document?.fields || {};
  const next = fields.next?.mapValue?.fields || {};
  return {
    lotteryDateKey: fields.lotteryDateKey?.stringValue || '',
    nextDateKey: next.dateKey?.stringValue || '',
    healthCheckedAt: fields.healthCheckedAt?.timestampValue ? Date.parse(fields.healthCheckedAt.timestampValue) : 0,
  };
}

// The problems (reason codes) at `now`, from the daily document.
export function lotteryProblems(daily, now = new Date()) {
  const israel = israelParts(now);
  const problems = [];
  const live = daily.lotteryDateKey === israel.dateKey || daily.nextDateKey === israel.dateKey;
  if (!live && israel.minutes >= UNPUBLISHED_FROM_MINUTES) problems.push('not-published');
  if (daily.healthCheckedAt && now.getTime() - daily.healthCheckedAt > STALE_AFTER_MS) problems.push('runs-stopped');
  return problems;
}

export function alertEmail(problems, now = new Date()) {
  const israel = israelParts(now);
  const lines = ['המשחק היומי לא מתעדכן לבד, ובדיקה אוטומטית לא הצליחה לתקן.', ''];
  if (problems.includes('not-published')) lines.push(`• הזוג של היום (${israel.dateKey}) עדיין לא פורסם.`);
  if (problems.includes('runs-stopped')) lines.push('• הריצה המתוזמנת של "Publish the daily lottery" לא הסתיימה בהצלחה במשך יותר מ-7 שעות.');
  lines.push(
    '',
    'מה לבדוק (דקה אחת):',
    `1. לפתוח את ${WORKFLOW_URL}`,
    '2. אם יש כפתור "Enable workflow" – ללחוץ עליו (GitHub מכבה ריצות מתוזמנות אחרי 60 יום בלי פעילות בריפו).',
    '3. ללחוץ "Run workflow" על main כדי לפרסם עכשיו.',
    '',
    `זמן (שעון ישראל): ${israel.text}`,
  );
  return { subject: 'WikiGame: המשחק היומי לא התעדכן', text: lines.join('\n') };
}

export async function runWatchdog({ now = new Date(), fetchImpl = fetch, env = process.env } = {}) {
  if (env.WIKIGAME_ENV === 'test') return { skipped: 'test site' };
  const response = await fetchImpl(DAILY_URL);
  if (!response.ok) {
    console.log('lottery-watchdog: could not read the daily document', response.status);
    return { skipped: 'unreadable' };
  }
  const problems = lotteryProblems(readDaily(await response.json()), now);
  if (!problems.length) return { problems };
  const message = alertEmail(problems, now);
  const to = (env.NAME_ALERT_TO || '').trim();
  const key = env.RESEND_API_KEY;
  console.log('lottery-watchdog: problems', problems.join(','));
  if (!to || !key) {
    console.log('lottery-watchdog: NAME_ALERT_TO or RESEND_API_KEY is not set; not sent');
    return { problems, sent: false };
  }
  const reasons = problems.slice().sort().join('+');
  const sent = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      'idempotency-key': `lottery-watchdog-${reasons}-${israelParts(now).dateKey}`,
    },
    body: JSON.stringify({ from: ALERT_FROM, to: [to], subject: message.subject, text: message.text }),
  });
  if (!sent.ok) console.error('lottery-watchdog: resend', sent.status);
  return { problems, sent: sent.ok };
}

export default async function handler() {
  try {
    const result = await runWatchdog();
    return new Response(JSON.stringify({ ok: true, problems: result.problems || [] }), { headers: { 'content-type': 'application/json' } });
  } catch (error) {
    console.error('lottery-watchdog', error);
    return new Response(JSON.stringify({ ok: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
}
