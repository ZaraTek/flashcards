export type Style = 'english' | 'turkish' | 'idea'
export type DeckCount = {
  deck_id: number; name: string
  new_count: number; learning_count: number; due_count: number; total: number
  new_limit?: number; new_today?: number; archived?: boolean; add_style?: Style | null; made_here?: boolean
  goal?: number | null; studied_today?: number; review_limit?: number | null; reviewed_today?: number // missing until database/update.sql has been run
}
/** `new_count` and `due_count` are what's left for today; `new_total` and `due_total` ignore the limits; `own` is the deck's cards without its subdecks. A deck is also `archived` if one above it is. */
export type DeckRow = DeckCount & { label: string; depth: number; new_total: number; due_total: number; own: number }
export const NO_LIMIT = 9999 // as Anki stores it

const formats = new Map<string, Intl.DateTimeFormat>() // slow to create, so kept
function format(timeZone: string) {
  let f = formats.get(timeZone)
  if (!f) formats.set(timeZone, f = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }))
  return f
}

/** The study day as YYYY-MM-DD: it changes at the rollover hour, not midnight. */
export function studyDay(now: Date, timezone: string, rolloverHour: number): string {
  const p = Object.fromEntries(format(timezone).formatToParts(now).map((x) => [x.type, x.value]))
  const day = new Date(Date.UTC(+p.year, +p.month - 1, +p.day - (+p.hour < rolloverHour ? 1 : 0)))
  return day.toISOString().slice(0, 10)
}

/** Order decks as a tree; each parent's counts include its subdecks, and new cards and
 *  reviews stop at the limits of the deck, its subdecks and the decks above it, as in study_queue. */
export function deckTree(decks: DeckCount[]): DeckRow[] {
  const path = (d: DeckCount) => d.name.split('::')
  const under = (d: DeckCount, p: DeckCount) => d.name.startsWith(p.name + '::')
  const hidden = new Set(decks.filter((d) => decks.some((p) => p.archived && (p === d || under(d, p)))))
  const rows = decks.map((d) => {
    const row: DeckRow = { ...d, label: path(d).at(-1)!, depth: path(d).length - 1, new_total: d.new_count, due_total: d.due_count, own: d.total, new_today: d.new_today ?? 0,
      studied_today: d.studied_today ?? 0, reviewed_today: d.reviewed_today ?? 0, archived: hidden.has(d) }
    for (const c of decks) {
      if (!under(c, d)) continue
      row.new_today! += c.new_today ?? 0
      row.studied_today! += c.studied_today ?? 0
      row.reviewed_today! += c.reviewed_today ?? 0
      if (hidden.has(c) && !row.archived) continue
      row.new_total += c.new_count
      row.learning_count += c.learning_count
      row.due_total += c.due_count
      row.total += c.total
    }
    return row
  })
  rows.sort((a, b) => {
    const [x, y] = [path(a), path(b)]
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const c = x[i].localeCompare(y[i], undefined, { numeric: true })
      if (c) return c
    }
    return x.length - y.length
  })
  const room = (d: DeckRow) => ((d.new_limit ?? NO_LIMIT) >= NO_LIMIT ? Infinity : Math.max(0, d.new_limit! - d.new_today!))
  const dueRoom = (d: DeckRow) => (d.review_limit == null ? Infinity : Math.max(0, d.review_limit - d.reviewed_today!))
  const above = (d: DeckRow) => rows.filter((p) => under(d, p)) // outermost first
  for (const d of rows) if (d.archived) d.new_count = d.learning_count = d.due_count = 0
  for (const d of [...rows].reverse()) { // subdecks first: each hands its parent what it can offer
    d.new_count = Math.min(d.new_count, room(d))
    const parent = above(d).at(-1)
    if (parent) parent.new_count += d.new_count
    d.due_count = Math.min(d.due_count, dueRoom(d))
    if (parent) parent.due_count += d.due_count
  }
  for (const d of rows) {
    d.new_count = Math.min(d.new_count, ...above(d).map(room))
    d.due_count = Math.min(d.due_count, ...above(d).map(dueRoom))
  }
  return rows
}

/** Why a deck can't have this name in this place, or '' if it can. `self` is the deck being renamed. */
export function nameProblem(decks: DeckRow[], parent: string, label: string, self?: DeckRow): string {
  if (!label) return 'The deck needs a name.'
  if (label.includes('::')) return 'Leave out "::" and choose the parent deck under Inside.'
  if (label.startsWith(':') || label.endsWith(':')) return 'A deck name can\'t start or end with a colon.'
  const name = parent ? `${parent}::${label}` : label
  // I pairs with ı in Turkish and with i in English, so check both ways.
  const twin = decks.find((d) => d.deck_id !== self?.deck_id && ['tr', 'en'].some((l) => d.name.toLocaleLowerCase(l) === name.toLocaleLowerCase(l)))
  return twin ? `You already have a deck called ${twin.label} there${twin.archived ? ', in your archived decks' : ''}.` : ''
}

/** Empty decks from Anki are left out of lists; ones made in the app show from the start. */
export const listed = (d: DeckRow) => !d.archived && (d.total > 0 || !!d.made_here)

/** Split a sorted deck list into top-level decks, each followed by its subdecks. */
export function deckGroups(rows: DeckRow[]): DeckRow[][] {
  const groups: DeckRow[][] = []
  for (const row of rows) {
    const last = groups.at(-1)
    if (last && row.name.startsWith(last[0].name + '::')) last.push(row)
    else groups.push([row])
  }
  return groups
}

/** Calendar arithmetic on YYYY-MM-DD, so clock changes can't shift a day. */
export const addDays = (day: string, n: number) =>
  new Date(Date.parse(day + 'T00:00Z') + n * 86400000).toISOString().slice(0, 10)
export const daysBetween = (from: string, to: string) =>
  (Date.parse(to + 'T00:00Z') - Date.parse(from + 'T00:00Z')) / 86400000
