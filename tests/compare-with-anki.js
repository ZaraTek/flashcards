// Replays Anki's own answers (anki_answers.py) through this app's scheduler.
//   python tests/anki_answers.py | node tests/compare-with-anki.js
//   python tests/anki_answers.py --balanced | node tests/compare-with-anki.js --balanced
import { readFileSync } from 'node:fs'
import { outcomes } from '../web/src/schedule.ts'

const balanced = process.argv.includes('--balanced')
const set = { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, rollover_hour: 4, desired_retention: 0.85,
  fsrs_params: null, learning_steps_min: [1, 10], relearning_steps_min: [10], max_interval_days: 36500, often_missed: Infinity }
const close = (a, b, rel) => a === b || Math.abs(a - b) <= Math.max(0.002, rel * Math.abs(b))
const wrong = {}, seen = {}
let cards = 0, long = 0
// Anki saves its memory values with a few decimals, which shows in very long
// intervals. Under 100 days must match exactly; above that, within 0.2%.
const same = (a, b) => a === b || (b >= 100 && Math.abs(a - b) <= Math.ceil(b * 0.002))
const fail = (what, l, mine) => (wrong[what] ??= []).push({ before: l.before, rating: l.rating, days: l.days, after: l.after, log: l.log, mine })

for (const line of readFileSync(0, 'utf8').trim().split('\n')) {
  const l = JSON.parse(line), now = new Date(l.now * 1000)
  cards++
  seen[`${l.before.state} ${l.rating}`] = (seen[`${l.before.state} ${l.rating}`] ?? 0) + 1
  // Anki's random number isn't exposed, so look for one that gives all of its intervals at once.
  const daysOf = (o) => (o.interval > 0 || o.card.state === 'relearning' ? o.card.interval_days : null)
  const fits = []
  const search = (ok) => {
    for (let i = fits.length; i < 1000; i++) {
      // Scattered order finds a match sooner than counting up from 0.
      fits.push(outcomes(l.before, set, now, ((i * 383) % 1000 + 0.5) / 1000))
      if (ok(fits.at(-1))) return fits.at(-1)
    }
  }
  if (balanced) {
    // The nudge is per button, so each interval only has to be one this app could also pick.
    for (const r of [1, 2, 3, 4]) if (!fits.some((o) => same(daysOf(o[r]), l.days[r])) && !search((o) => same(daysOf(o[r]), l.days[r]))) fail(`interval for button ${r}`, l, fits.map((o) => daysOf(o[r])))
    continue
  }
  const all = search((o) => [1, 2, 3, 4].every((r) => same(daysOf(o[r]), l.days[r])))
  if (!all) { fail('intervals', l, [1, 2, 3, 4].map((r) => [...new Set(fits.map((o) => daysOf(o[r])))])); continue }
  if ([1, 2, 3, 4].some((r) => daysOf(all[r]) !== l.days[r])) long++
  const mine = all[l.rating], a = l.after, c = mine.card
  for (const k of ['state', 'due_on', 'interval_days', 'steps_left', 'reps', 'lapses']) 
    if (c[k] !== a[k] && !(['due_on', 'interval_days'].includes(k) && l.days[l.rating] >= 100)) fail(k, l, mine)
  if (!close(c.stability, a.stability, 0.001)) fail('stability', l, mine)
  if (!close(c.difficulty, a.difficulty, 0.001)) fail('difficulty', l, mine)
  if (!same(mine.interval, l.log[0]) || mine.last_interval !== l.log[1] || mine.kind !== l.log[2]) fail('log', l, mine)
  if (!!c.due_at !== !!a.due_at) fail('due_at', l, mine)
  else if (c.due_at) {
    const wait = Date.parse(a.due_at) / 1000 - l.now, secs = -mine.interval
    if (wait < secs - 2 || wait > secs + Math.min(secs * 0.25, 300) + 2) fail('due_at', l, mine)
  }
}
console.log(`${cards} answers compared`, seen)
for (const [k, v] of Object.entries(wrong)) console.log(`DIFFERENT ${k}: ${v.length}\n  ${JSON.stringify(v[0])}`)
if (!Object.keys(wrong).length) console.log(balanced ? 'Every interval Anki chose is one this app could choose.' : `All match Anki (${long} with an interval over 100 days differ by up to 0.2%).`)
process.exitCode = Object.keys(wrong).length ? 1 : 0
