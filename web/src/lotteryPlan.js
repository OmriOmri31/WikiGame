// What one run of the publish job does, from the hour in Israel. Kept apart from the script so the
// schedule rules can be tested.
export const STAGE_FROM_HOUR = 20;
export const CATCH_UP_UNTIL_HOUR = 6;

// stage: put tomorrow's pair in daily/articles.next (evening runs).
// publish: publish today's pair now (waiting for 00:00 first when the hour is 23).
// A run later than CATCH_UP_UNTIL_HOUR used to do nothing at all, so a day whose midnight runs all
// failed stayed unpublished until the next midnight. It now publishes when today's pair was never
// published (publishedToday is false). Every step is idempotent, so an extra run is harmless.
export function planRun({ hour, manual = false, publishedToday }) {
  const stage = hour >= STAGE_FROM_HOUR;
  const publish = manual || hour === 23 || hour <= CATCH_UP_UNTIL_HOUR || !publishedToday;
  return { stage, publish };
}
