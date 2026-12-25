import test from 'node:test'
import assert from 'node:assert/strict'
import { studyDay, deckTree, deckGroups, listed } from '../web/src/study.ts'

test('study day changes at the rollover hour, in the saved timezone', () => {
  const ny = (iso) => studyDay(new Date(iso), 'America/New_York', 4)
  assert.equal(ny('2026-12-25T08:59:00Z'), '2026-12-24') // 3:59am
  assert.equal(ny('2026-12-25T09:00:00Z'), '2026-12-25') // 4:00am
  assert.equal(ny('2027-01-01T05:30:00Z'), '2026-12-31') // just past midnight, new year
})

test('parents include subdecks, and similar names do not', () => {
  const d = (name, due_count) => ({ deck_id: 0, name, new_count: 0, learning_count: 0, due_count, total: due_count })
  const rows = deckTree([d('A::10', 1), d('A::2', 2), d('A', 4), d('A b', 8)])
  assert.deepEqual(rows.map((r) => [r.label, r.depth, r.due_count]), [['A', 0, 7], ['2', 1, 2], ['10', 1, 1], ['A b', 0, 8]])
})

test('each top-level deck is grouped with its own subdecks only', () => {
  const d = (name) => ({ deck_id: 0, name, new_count: 0, learning_count: 0, due_count: 1, total: 1 })
  const groups = deckGroups(deckTree([d('A b'), d('A::x::y'), d('A'), d('A::x'), d('Lost::child')]))
  assert.deepEqual(groups.map((g) => g.map((r) => r.name)), [['A', 'A::x', 'A::x::y'], ['A b'], ['Lost::child']])
})

test('empty decks are listed only if they were made in the app, and archived ones never', () => {
  const d = (name, total, more) => ({ deck_id: 0, name, new_count: 0, learning_count: 0, due_count: 0, total, ...more })
  const rows = deckTree([d('Anki empty', 0), d('Mine', 0, { made_here: true }), d('Old', 3, { archived: true }), d('Parent', 0), d('Parent::Full', 2)])
  assert.deepEqual(rows.filter(listed).map((r) => r.name), ['Mine', 'Parent', 'Parent::Full'])
})
