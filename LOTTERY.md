# The daily lottery: what heals itself

The pair of the day is published by `web/scripts/publishLottery.js` (workflow "Publish the daily
lottery", from `main` only). The job is meant to need no human. Every rule below is covered by tests in
`web/tests/lottery-self-heal.test.mjs` and `web/tests/lottery-missing-pair.test.mjs`.

**One rule behind all of it:** a pair is replaced only when Wikipedia gives a *definite* answer that it
is unusable (article deleted, now a disambiguation page, both titles now the same article). A network
error, timeout or API failure is never such an answer: the step waits and retries, and if it still
fails the run ends red and a later run does the work. Nothing is written on a transient error.

| What goes wrong | What happens |
| --- | --- |
| An article of a queued pair (any of the 5 days) is deleted, renamed away, turns into a disambiguation page, or both titles redirect to one article | Every run checks all queued pairs and replaces the bad one (marked "redrawn" on the desk). A renamed article that redirects is fine: the new name is used. |
| The article of the staged `next` pair (tomorrow) is deleted after staging | The evening runs (20:00–23:59) re-check it, redraw the queue head and stage again, removing the old pair's bot rows. The 23:xx run publishes whatever is then at the head. |
| The article of today's *live* pair is deleted | Every run checks it. If Wikipedia says "missing" twice, 30 seconds apart, and a control article resolves, today's pair is replaced for the same date by a pair whose route was found. Trade-off below. |
| The route stored for a queued pair no longer works (links changed, a page on the route was deleted) | Before staging or publishing, every hop is checked again. A broken route is searched again; if the pair has no route any more it is redrawn. |
| Wikipedia is slow or down | Each request retries up to 6 times with growing waits (1 s to 32 s), a stalled request is cut after 45 s and retried, 429/5xx are retried. A step that still fails is retried twice more (1 and 2 minutes later). Then the run ends red, nothing is redrawn, and the next scheduled run (every ~2 hours, and the evening runs) does the work, including publishing today's pair if it was never published. |
| More than 3 redraws fail | Redraws continue: the popular pool, then the pool ignoring the "already played" list, then the built-in list `web/public/easy-pool.json` (no network needed), up to 40 draws. Only an API that calls every article "missing" can reach the limit, and then the run fails loudly and writes nothing. |
| The queue is short, empty, has blank slots, or its dates drifted | Every run refills it (same sources as above) and re-dates a queue whose head is not tomorrow. |
| No route exists for a drawn pair | The pair is redrawn until one has a route (the old limit of 3 is gone). |
| GitHub runs are late or skipped | Crons run about every 2 hours all day plus the evening runs; the site switches to the staged pair at 00:00 by itself; a late run is a catch-up. |
| GitHub switches the schedule off (60 days with no repository activity), or runs keep failing | A run with no failed step writes `healthCheckedAt` into `daily/articles`. The Netlify function `lottery-watchdog` (hourly) emails `NAME_ALERT_TO` when that is more than 7 hours old, or when today's pair is still not published at 05:30 Israel time. One email per problem per day. Production site only. |

## Today's live pair: the trade-off

A deleted article of today's pair means nobody who has not played yet can start the game. Replacing
the pair fixes that for everyone who comes later, but players who already finished today's old pair
have a result for it. So:

- Only a *deleted* article triggers it (not a disambiguation page or a redirect: those still load).
- It needs two "missing" answers 30 seconds apart plus a working control article, so a flaky API
  cannot swap a pair people are playing.
- Players' rows are never deleted or changed. They stay in today's table next to results on the new
  pair. The dead pair's two bot rows are removed and the new pair gets its own bot rows.
- A player in the middle of a game on the old pair finishes it; the result is saved as a free game
  because it no longer matches the live pair.
- The old pair is kept in `daily/articles.replaced` (last 5) so it can be seen afterwards.

The check runs about every 2 hours, so the worst case is an unplayable day for that long.
