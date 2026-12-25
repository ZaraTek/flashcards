// One study session: which card is next, and saving answers in the background so
// the next card appears at once. No screen code here, so it can be tested alone.
import { outcomes, type CardState, type Outcome, type Rating, type Settings } from './schedule.ts'
import { studyDay } from './study.ts'

export type Card = CardState & {
  id: number; note_id: number; deck: string; template_ord: number; suspended: boolean
  fields: Record<string, string>; field_names: string[]; tags: string[]
  note_type: string; template: { name: string; front: string; back: string }
}
export type Queue = {
  main: { id: number; kind: 'new' | 'due' }[]; learning: { id: number; due_at: string }[]
  new_total: number; due_total: number
}
export interface Api {
  queue(today: string): Promise<Queue>
  cards(ids: number[]): Promise<Card[]>
  answer(request: string, card: Card, after: CardState, review: object): Promise<void>
  undo(request: string): Promise<void>
  suspend(card: number, on: boolean): Promise<void>
  edit(note: number, fields: Record<string, string>): Promise<void>
}
type Undo =
  | { what: 'answer'; card: Card; request: string }
  | { what: 'suspend'; card: Card }
  | { what: 'edit'; card: Card }

export const LEARN_AHEAD_MS = 20 * 60 * 1000 // as in Anki: don't make the last few cards wait

export class Session {
  current: Card | null = null
  options: Record<Rating, Outcome> | null = null
  /** Set when nothing can be shown now; `nextAt` is when a learning card returns. */
  done = false
  nextAt: Date | null = null
  /** A save that didn't go through. Nothing else is saved until `retry` or `load`. */
  failed: { message: string; stale: boolean } | null = null
  loading = true
  history: Undo[] = []

  private main: Queue['main'] = []
  private learning: Queue['learning'] = []
  private later = { new: 0, due: 0 } // on the server, beyond the part we've loaded
  private cache = new Map<number, Card>()
  private pending: (() => Promise<void>)[] = []
  private saving: Promise<void> | null = null
  private today = ''
  private fuzz = 0
  private lastId = 0
  private api: Api
  private settings: Settings
  private changed: () => void
  private now: () => Date

  constructor(api: Api, settings: Settings, changed: () => void, now = () => new Date()) {
    this.api = api; this.settings = settings; this.changed = changed; this.now = now
  }

  get counts() {
    const n = this.main.filter((c) => c.kind === 'new').length
    return { new: this.later.new + n, learning: this.learning.length, due: this.later.due + this.main.length - n }
  }
  get unsaved() { return this.pending.length > 0 }

  /** Fetch the queue afresh. Answers that couldn't be saved because the card changed elsewhere are dropped. */
  async load() {
    this.loading = true
    this.changed()
    if (this.failed?.stale) { this.pending = []; this.history = [] }
    this.failed = null
    await this.flush()
    if (this.failed) { this.loading = false; return this.changed() }
    this.today = this.day()
    const q = await this.api.queue(this.today)
    this.main = q.main
    this.learning = q.learning
    const n = q.main.filter((c) => c.kind === 'new').length
    this.later = { new: q.new_total - n, due: q.due_total - (q.main.length - n) }
    this.cache.clear()
    await this.next()
  }

  async next(): Promise<void> {
    const now = this.now()
    if (this.day() !== this.today || (!this.main.length && this.later.new + this.later.due > 0)) return this.load()
    const id = this.pick(now)
    this.options = null
    this.current = null
    this.done = id === null
    this.nextAt = id === null && this.learning.length ? new Date(this.learning[0].due_at) : null
    if (id !== null) {
      this.loading = !this.cache.has(id)
      if (this.loading) { this.changed(); await this.fetch([id, ...this.upcoming()]) }
      const card = this.cache.get(id)
      if (!card) { this.drop(id); return this.next() } // deleted meanwhile
      this.show(card)
      this.fetch(this.upcoming()).catch(() => {}) // only a head start; next() asks again
    }
    this.loading = false
    this.changed()
  }

  answer(rating: Rating, durationMs: number) {
    const card = this.current
    if (!card || this.failed) return
    const now = this.now(), o = outcomes(card, this.settings, now, this.fuzz)[rating]
    const request = crypto.randomUUID()
    this.history.push({ what: 'answer', card, request })
    this.save(() => this.api.answer(request, card, o.card, {
      reviewed_at: now.toISOString(), rating, kind: o.kind, interval: o.interval, last_interval: o.last_interval,
      duration_ms: Math.round(Math.min(durationMs, 60000)),
    }))
    this.drop(card.id)
    this.cache.set(card.id, { ...card, ...o.card })
    if (o.card.due_at) this.wait(card.id, o.card.due_at)
    this.lastId = card.id
    return this.next()
  }

  suspend() {
    const card = this.current
    if (!card || this.failed) return
    this.history.push({ what: 'suspend', card })
    this.save(() => this.api.suspend(card.id, true))
    this.drop(card.id)
    return this.next()
  }

  edit(fields: Record<string, string>) {
    const card = this.current
    if (!card || this.failed) return
    this.history.push({ what: 'edit', card })
    this.refield(card.note_id, fields)
  }

  undo() {
    if (this.failed) return
    const u = this.history.pop()
    if (!u) return
    if (u.what === 'edit') this.refield(u.card.note_id, u.card.fields)
    else {
      this.save(() => (u.what === 'answer' ? this.api.undo(u.request) : this.api.suspend(u.card.id, false)))
      this.drop(u.card.id)
      if (u.card.due_at) this.wait(u.card.id, u.card.due_at)
      else this.main.unshift({ id: u.card.id, kind: u.card.state === 'new' ? 'new' : 'due' })
      // Keep any edit made since, but put the schedule back.
      this.cache.set(u.card.id, { ...u.card, fields: this.cache.get(u.card.id)?.fields ?? u.card.fields })
    }
    this.done = false
    this.nextAt = null
    this.show(this.cache.get(u.card.id) ?? u.card)
    this.changed()
  }

  async retry() {
    this.failed = null
    this.changed()
    if (!this.current && !this.done) return this.load()
    await this.flush()
  }

  /** Cards to get ready, so they and their audio are there when needed. */
  upcoming(): number[] {
    return [...this.learning.slice(0, 4), ...this.main.slice(0, 6)].map((c) => c.id)
  }
  peek(): Card[] {
    return this.upcoming().map((id) => this.cache.get(id)).filter((c): c is Card => !!c)
  }

  private day() { return studyDay(this.now(), this.settings.timezone, this.settings.rollover_hour) }

  /** Anki's order: learning cards that are due, then the main queue, then learning cards due soon. */
  private pick(now: Date): number | null {
    const [first, second] = this.learning
    const due = (c: typeof first, ahead: number) => c && Date.parse(c.due_at) <= now.getTime() + ahead
    if (due(first, 0)) return first.id
    if (this.main.length) return this.main[0].id
    if (!due(first, LEARN_AHEAD_MS)) return null
    return first.id === this.lastId && due(second, LEARN_AHEAD_MS) ? second.id : first.id
  }

  private show(card: Card) {
    this.current = card
    this.fuzz = Math.random()
    this.options = outcomes(card, this.settings, this.now(), this.fuzz)
  }
  private drop(id: number) {
    this.main = this.main.filter((c) => c.id !== id)
    this.learning = this.learning.filter((c) => c.id !== id)
  }
  private wait(id: number, due_at: string) {
    this.learning = [...this.learning, { id, due_at }].sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at))
  }
  private refield(note: number, fields: Record<string, string>) {
    this.save(() => this.api.edit(note, fields))
    for (const [id, c] of this.cache) if (c.note_id === note) this.cache.set(id, { ...c, fields })
    if (this.current?.note_id === note) this.current = { ...this.current, fields }
    this.changed()
  }
  private async fetch(ids: number[]) {
    const want = [...new Set(ids)].filter((id) => !this.cache.has(id))
    if (!want.length) return
    for (const c of await this.api.cards(want)) if (!this.cache.has(c.id)) this.cache.set(c.id, c)
    this.changed()
  }

  private save(job: () => Promise<void>) {
    this.pending.push(job)
    void this.flush()
  }
  /** Saves go one at a time and in order; the first failure stops the line. */
  private flush(): Promise<void> {
    if (this.saving) return this.saving
    if (!this.pending.length || this.failed) return Promise.resolve()
    return this.saving = (async () => {
      while (this.pending.length && !this.failed) {
        try {
          await this.pending[0]()
          this.pending.shift()
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          this.failed = { message, stale: message.includes('changed elsewhere') }
        }
      }
      this.saving = null
      this.changed()
    })()
  }
}
