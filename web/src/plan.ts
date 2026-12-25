// Looks ahead: how many reviews are coming, by playing out each card's schedule with
// the same FSRS formulas the app uses. An estimate, since nobody knows what you'll forget.
import { DEFAULTS, remember, type Memory } from './schedule.ts'
import { addDays } from './study.ts'

/** Days until due, stability, difficulty, days since last answered. */
export type Ahead = [number, number | null, number | null, number | null]
export type StatDay = { day: string; reviews: number; seconds: number; new: number; young: number; young_ok: number; mature: number; mature_ok: number }

/** Reviews on each of the next `days` days, today first. Overdue cards are all done today,
 *  and `perDay` new cards start each day until `left` runs out. */
export function forecast(ahead: Ahead[], o: { retention: number; params: number[] | null; maxInterval: number; perDay: number; left: number; days: number; recall?: number | null }) {
  const w = o.params?.length === 21 ? o.params : DEFAULTS
  const factor = 0.9 ** (-1 / w[20]) - 1
  const wait = (s: number) => Math.min(o.maxInterval, Math.max(1, Math.round((s / factor) * (o.retention ** (-1 / w[20]) - 1))))
  // FSRS expects the target share to be remembered. If you remember less (or more), so does the forecast.
  const real = o.recall ? Math.min(4, Math.max(0.25, Math.log(Math.min(0.99, o.recall)) / Math.log(o.retention))) : 1
  let seed = 42
  const chance = () => (seed = (seed * 48271) % 2147483647) / 2147483647 // the same plan always gives the same answer
  const reviews = Array<number>(o.days).fill(0), fresh = Array<number>(o.days).fill(0)
  function play(day: number, m: Memory, since: number) {
    while (day < o.days) {
      const known = chance() < (1 + (factor * since) / m.s) ** (-w[20] * real)
      m = remember(w, m, Math.max(1, since), known ? 3 : 1)
      reviews[day] += known ? 1 : 2 // a forgotten card comes back once more the same day
      day += since = wait(m.s)
    }
  }
  for (const [due, s, d, ago] of ahead) {
    const m = s && d ? { s, d } : remember(w, null, 0, 3)
    play(due, m, (ago ?? 0) + due)
  }
  let left = o.left
  for (let day = 0; day < o.days && left > 0 && o.perDay > 0; day++) {
    const n = Math.min(o.perDay, left)
    left -= n
    fresh[day] = n * 2 // two learning steps
    for (let i = 0; i < n; i++) {
      const m = remember(w, remember(w, null, 0, 3), 0, 3), gap = wait(m.s)
      play(day + gap, m, gap)
    }
  }
  return { reviews, fresh }
}

/** Days in a row with at least one review, up to today, or yesterday if today hasn't started. */
export function streak(days: StatDay[], today: string): number {
  const studied = new Set(days.filter((d) => d.reviews).map((d) => d.day))
  let day = studied.has(today) ? today : addDays(today, -1), n = 0
  for (; studied.has(day); day = addDays(day, -1)) n++
  return n
}

/** Where to split busy from quiet days, so each shade of the heat map gets a similar share. */
export function shades(days: StatDay[]): (reviews: number) => number {
  const sorted = days.map((d) => d.reviews).filter(Boolean).sort((a, b) => a - b)
  const cuts = [0.25, 0.5, 0.75].map((q) => sorted[Math.floor(q * sorted.length)] ?? 0)
  return (n) => (n ? 1 + cuts.filter((c) => n >= c && c > sorted[0]).length : 0)
}

/** A round number at or above the largest bar, for the axis. */
export function axisTop(max: number): number {
  const unit = 10 ** Math.floor(Math.log10(Math.max(max, 1)))
  return Math.max(4, [1, 2, 4, 6, 8, 10].map((k) => k * unit).find((t) => t >= max)!)
}
