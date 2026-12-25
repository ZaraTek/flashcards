import test from 'node:test'
import assert from 'node:assert/strict'
import { axisTop, forecast, shades, streak } from '../web/src/plan.ts'
import { outcomes } from '../web/src/schedule.ts'

const base = { retention: 0.9, params: null, maxInterval: 36500, perDay: 0, left: 0, days: 91 }
const sum = (a) => a.reduce((x, y) => x + y, 0)
const day = (d, reviews) => ({ day: d, reviews })

test('the forecast has every card on its due day, and overdue cards today', () => {
  const f = forecast([[0, 200, 5, 40], [3, 200, 5, 1], [3, 200, 5, 1], [90, 200, 5, 1]], base)
  assert.ok(f.reviews[0] >= 1 && f.reviews[3] >= 2 && f.reviews[90] >= 1)
  assert.equal(f.reviews[1] + f.reviews[2], 0)
})

test('new cards stop when they run out, and more a day means more reviews', () => {
  const f = forecast([], { ...base, perDay: 10, left: 25 })
  assert.deepEqual(f.fresh.slice(0, 4), [20, 20, 10, 0])
  const at = (perDay) => sum(forecast([], { ...base, perDay, left: 1e5 }).reviews)
  assert.ok(at(20) > 1.8 * at(10) && at(20) < 2.2 * at(10))
})

test('a new card first comes back when the real schedule would bring it back', () => {
  const set = { timezone: 'UTC', rollover_hour: 4, desired_retention: 0.9, fsrs_params: null, learning_steps_min: [1, 10], relearning_steps_min: [10], max_interval_days: 36500 }
  const now = new Date('2026-12-24T12:00:00Z')
  const fresh = { state: 'new', due_at: null, due_on: null, interval_days: 0, steps_left: 0, stability: null, difficulty: null, last_review_at: null, reps: 0, lapses: 0 }
  const real = outcomes(outcomes(fresh, set, now, 0)[3].card, set, now, 0)[3].interval
  const f = forecast([], { ...base, perDay: 1, left: 1 })
  assert.ok(Math.abs(f.reviews.findIndex((n) => n) - real) <= 1, 'within the day that real due dates are spread by')
})

test('cards are forgotten about as often as the target says', () => {
  const cards = Array.from({ length: 4000 }, () => [0, 10, 5, 10]) // due exactly when 90% are remembered
  const again = forecast(cards, { ...base, days: 1 }).reviews[0] - 4000
  assert.ok(Math.abs(again / 4000 - 0.1) < 0.02)
})

test('streaks, shades and axes', () => {
  const days = [day('2026-12-20', 5), day('2026-12-22', 1), day('2026-12-23', 9)]
  assert.equal(streak(days, '2026-12-24'), 2)
  assert.equal(streak([...days, day('2026-12-24', 1)], '2026-12-24'), 3)
  assert.equal(streak(days, '2026-12-25'), 0)
  const shade = shades([1, 2, 3, 4, 5, 6, 7, 8].map((n) => day('', n)))
  assert.deepEqual([0, 1, 3, 5, 8].map(shade), [0, 1, 2, 3, 4])
  assert.equal(shades([day('', 7)])(7), 1)
  assert.deepEqual([0, 3, 11, 61, 100].map(axisTop), [4, 4, 20, 80, 100])
})

test('someone who forgets more than the target gets more reviews', () => {
  const cards = Array.from({ length: 4000 }, () => [0, 10, 5, 10])
  const again = forecast(cards, { ...base, days: 1, recall: 0.7 }).reviews[0] - 4000
  assert.ok(Math.abs(again / 4000 - 0.3) < 0.02)
  const ahead = cards.slice(0, 500)
  assert.ok(sum(forecast(ahead, { ...base, recall: 0.7 }).reviews) > 1.3 * sum(forecast(ahead, base).reviews))
})
