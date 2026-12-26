// Anki's FSRS scheduling, written to give the same answers as Anki's own library
// (tests/compare-with-anki.js checks that). Learning steps come first; FSRS
// decides every interval after them.
import { addDays, daysBetween, studyDay } from './study.ts'

export type Rating = 1 | 2 | 3 | 4 // Again, Hard, Good, Easy
export type CardState = {
  state: 'new' | 'learning' | 'review' | 'relearning'
  due_at: string | null; due_on: string | null
  interval_days: number; steps_left: number
  stability: number | null; difficulty: number | null
  last_review_at: string | null; reps: number; lapses: number
}
export type Settings = {
  timezone: string; rollover_hour: number; desired_retention: number; fsrs_params: number[] | null
  learning_steps_min: number[]; relearning_steps_min: number[]; max_interval_days: number
  often_missed?: number // for comparing with Anki, which has no such rule
}
export type Outcome = {
  card: CardState
  /** Anki's log format: days, or negative seconds. */
  interval: number; last_interval: number; kind: 0 | 1 | 2
}
/** Learned words missed this many times need one more Good, a step later, before they wait a day or more. */
export const OFTEN_MISSED = 4
export type Memory = { s: number; d: number }

export const DEFAULTS = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
  1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

/** FSRS-6: how well the card is known after this answer. */
export function remember(w: number[], m: Memory | null, elapsedDays: number, g: Rating): Memory {
  const startD = (r: number) => w[4] - Math.exp(w[5] * (r - 1)) + 1
  if (!m) return { s: w[g - 1], d: clamp(startD(g), 1, 10) }
  const { s, d } = m
  let next: number
  if (elapsedDays === 0) {
    const change = Math.exp(w[17] * (g - 3 + w[18])) * s ** -w[19]
    next = s * (g >= 2 ? Math.max(1, change) : change)
  } else {
    const factor = 0.9 ** (-1 / w[20]) - 1
    const recall = (1 + (factor * elapsedDays) / s) ** -w[20]
    next = g === 1
      ? Math.min(w[11] * d ** -w[12] * ((s + 1) ** w[13] - 1) * Math.exp((1 - recall) * w[14]), s / Math.exp(w[17] * w[18]))
      : s * (1 + Math.exp(w[8]) * (11 - d) * s ** -w[9] * (Math.exp((1 - recall) * w[10]) - 1)
          * (g === 2 ? w[15] : 1) * (g === 4 ? w[16] : 1))
  }
  const moved = d - (w[6] * (g - 3) * (10 - d)) / 9
  return { s: clamp(next, 0.001, 36500), d: clamp(w[7] * (startD(4) - moved) + moved, 1, 10) }
}

/** How far fuzz may move an interval: at least a day each way, unless it's very short. */
function spread(interval: number): number {
  if (interval < 2.5) return 0
  let delta = 1
  for (const [from, to, f] of [[2.5, 7, 0.15], [7, 20, 0.1], [20, Infinity, 0.05]])
    delta += f * Math.max(0, Math.min(interval, to) - from)
  return delta
}

/** Spread due dates out a little, so cards learned together don't stay together. */
function fuzzed(interval: number, min: number, max: number, fuzz: number): number {
  min = Math.min(min, max)
  interval = clamp(interval, min, max)
  const lo = clamp(Math.round(interval - spread(interval)), min, max)
  let hi = clamp(Math.round(interval + spread(interval)), min, max)
  if (hi === lo && hi > 2 && hi < max) hi = lo + 1
  return Math.floor(lo + fuzz * (1 + hi - lo))
}

/** What each of the four buttons would do. `fuzz` is a random number from 0 to 1. */
export function outcomes(card: CardState, set: Settings, now: Date, fuzz: number): Record<Rating, Outcome> {
  const w = set.fsrs_params?.length === 21 ? set.fsrs_params : DEFAULTS
  const day = (t: Date) => studyDay(t, set.timezone, set.rollover_hour)
  const today = day(now), max = set.max_interval_days
  const elapsed = card.last_review_at ? Math.max(0, daysBetween(day(new Date(card.last_review_at)), today)) : 0
  const memory = card.stability && card.difficulty ? { s: card.stability, d: card.difficulty } : null
  const after = (g: Rating) => remember(w, memory, elapsed, g)
  const ideal = (g: Rating) =>
    (after(g).s / (0.9 ** (-1 / w[20]) - 1)) * (set.desired_retention ** (-1 / w[20]) - 1)

  const relearn = card.state === 'review' || card.state === 'relearning'
  const steps = (relearn ? set.relearning_steps_min : set.learning_steps_min).map((m) => m * 60)
  // Pressing Again on a review is itself a miss.
  const misses = card.lapses + (card.state === 'review' ? 1 : 0)
  if (relearn && steps.length && misses >= (set.often_missed ?? OFTEN_MISSED)) steps.push(steps.at(-1)!)
  const left = card.state === 'new' || card.state === 'review' ? steps.length : clamp(card.steps_left, 1, steps.length || 1)
  const at = Math.max(0, steps.length - left)
  const kind = card.state === 'review' ? 1 : card.state === 'relearning' ? 2 : 0
  const last_interval = card.state === 'new' ? 0 : card.state === 'review' ? card.interval_days : -Math.round(steps[at] ?? 0)

  const finish = (g: Rating, change: Partial<CardState>, interval: number): Outcome => ({
    kind, last_interval, interval,
    card: { ...card, due_at: null, due_on: null, stability: after(g).s, difficulty: after(g).d,
      last_review_at: now.toISOString(), reps: card.reps + 1, ...change },
  })
  const step = (g: Rating, secs: number, stepsLeft: number, change: Partial<CardState> = {}) => {
    const wait = secs + Math.floor(fuzz * Math.min(secs * 0.25, 300))
    const days = daysBetween(today, day(new Date(now.getTime() + secs * 1000)))
    return finish(g, {
      state: relearn ? 'relearning' : 'learning', steps_left: stepsLeft,
      // A step that runs past the end of the study day waits for that day instead.
      ...(days > 0 ? { due_on: addDays(today, days) } : { due_at: new Date(now.getTime() + wait * 1000).toISOString() }),
      ...change,
    }, days > 0 ? days : -Math.round(secs))
  }
  const schedule = (g: Rating, days: number, change: Partial<CardState> = {}) =>
    finish(g, { state: 'review', steps_left: 0, interval_days: days, due_on: addDays(today, days), ...change }, days)

  const lapsed = clamp(Math.round(ideal(1)), 1, max) // kept while relearning; Anki doesn't spread it

  if (card.state === 'review') {
    // Each button waits at least a day longer than the one before it. A longer FSRS
    // interval never becomes a shorter wait than last time, nor does one that is
    // shorter only by the size of the fuzz.
    const last = card.interval_days
    const longer = (g: Rating) => Math.round(ideal(g)) > last ? last + 1
      : Math.round(ideal(g) + spread(ideal(g))) >= last ? last : 1
    const hard = fuzzed(ideal(2), longer(2), max, fuzz)
    const good = fuzzed(ideal(3), Math.max(longer(3), hard + 1), max, fuzz)
    const easy = fuzzed(ideal(4), Math.max(longer(4), good + 1), max, fuzz)
    const lapse = { lapses: card.lapses + 1, interval_days: lapsed }
    return {
      1: steps.length ? step(1, steps[0], steps.length, lapse) : schedule(1, lapsed, lapse),
      2: schedule(2, hard), 3: schedule(3, good), 4: schedule(4, easy),
    }
  }
  const good = fuzzed(Math.round(ideal(3)), 1, max, fuzz)
  // Anki sets Easy's minimum from the unrounded Good interval, not the one it shows.
  const easy = fuzzed(Math.round(ideal(4)), fuzzed(ideal(3), 1, max, fuzz) + 1, max, fuzz)
  const hardStep = at > 0 ? steps[at] : steps.length > 1 ? (steps[0] + steps[1]) / 2 : Math.min(steps[0] * 1.5, steps[0] + 86400)
  return {
    1: steps.length ? step(1, steps[0], steps.length, relearn ? { interval_days: lapsed } : {}) : schedule(1, lapsed),
    2: steps.length ? step(2, hardStep, left) : schedule(2, fuzzed(Math.round(ideal(2)), 1, max, fuzz)),
    3: at + 1 < steps.length ? step(3, steps[at + 1], left - 1) : schedule(3, good),
    4: schedule(4, easy),
  }
}

/** Button label, such as "10m", "4d" or "1.2y". */
export function waitLabel(interval: number): string {
  if (interval < 0) {
    const m = -interval / 60
    return m < 1 ? '<1m' : m < 60 ? `${Math.round(m)}m` : `${+(m / 60).toFixed(1)}h`
  }
  if (interval < 30) return `${interval}d`
  return interval < 365 ? `${+(interval / 30.4375).toFixed(1)}mo` : `${+(interval / 365.25).toFixed(1)}y`
}
