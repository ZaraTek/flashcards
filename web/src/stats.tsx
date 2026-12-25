import { ThemeSwitch } from './theme'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { face } from './card'
import { rpc, studyToday } from './db'
import { Icon } from './icons'
import { axisTop, forecast, shades, streak, type Ahead, type StatDay } from './plan'
import { Html, plain } from './review'
import type { Card } from './session'
import { addDays, daysBetween, listed, NO_LIMIT, type DeckRow } from './study'

type Data = {
  goal: number | null; retention: number; params: number[] | null; max_interval: number
  days: StatDay[]; weak: { card_id: number; missed: number; studied: number }[]
  cards: { new: number; learning: number; young: number; mature: number; suspended: number }; ahead: Ahead[]
}
const RANGES = [[30, 'Last 30 days'], [90, 'Last 90 days'], [365, 'Last year']] as const
const num = (n: number) => n.toLocaleString()
const count = (n: number, one: string) => `${num(n)} ${n === 1 ? one : one + 's'}`
const date = (day: string, o: Intl.DateTimeFormatOptions) => new Date(day + 'T00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', ...o })
const longDate = (day: string) => date(day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const time = (seconds: number) => {
  const m = Math.round(seconds / 60)
  return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}
const total = (days: StatDay[], key: Exclude<keyof StatDay, 'day'>) => days.reduce((n, d) => n + d[key], 0)
const arrows: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }

/** One square per day since the first review, a column per week, Monday at the top. */
function HeatMap({ days, today }: { days: StatDay[]; today: string }) {
  const [picked, setPicked] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const byDay = useMemo(() => new Map(days.map((d) => [d.day, d])), [days])
  const shade = useMemo(() => shades(days), [days])
  const weekday = (day: string) => (new Date(day + 'T00:00Z').getUTCDay() + 6) % 7
  // At least a year, so a new collection still looks like a calendar.
  const first = [days[0]?.day ?? today, addDays(today, -364)].sort()[0], start = addDays(first, -weekday(first))
  const size = 13, step = 16, top = 18, weeks = Math.floor(daysBetween(start, today) / 7) + 1
  useEffect(() => { box.current!.scrollLeft = box.current!.scrollWidth }, [weeks])
  const cells = Array.from({ length: daysBetween(start, today) + 1 }, (_, i) => ({ i, day: addDays(start, i) }))
  const months = Array.from({ length: weeks }, (_, w) => ({ w, day: addDays(start, w * 7) }))
    .filter(({ w, day }) => w === 0 || day.slice(0, 7) !== addDays(day, -7).slice(0, 7)).filter(({ w }, k, all) => !all[k + 1] || all[k + 1].w - w > 2)
  const at = picked && byDay.get(picked)
  function find(e: MouseEvent) {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect()
    const w = Math.floor((e.clientX - r.left) / step), d = Math.floor((e.clientY - r.top - top) / step)
    const day = addDays(start, w * 7 + d)
    if (d >= 0 && d < 7 && w >= 0 && day <= today) setPicked(day)
  }
  function key(e: KeyboardEvent) {
    if (!arrows[e.key]) return
    e.preventDefault()
    const day = picked ? addDays(picked, arrows[e.key] * (e.key === 'ArrowLeft' || e.key === 'ArrowRight' ? 7 : 1)) : today
    if (day < start || day > today) return
    setPicked(day)
    const x = Math.floor(daysBetween(start, day) / 7) * step, b = box.current!
    if (x < b.scrollLeft || x + step > b.scrollLeft + b.clientWidth) b.scrollLeft = x - b.clientWidth / 2
  }
  return (
    <section class="chart">
      <h2>Reviews done</h2>
      <p class="readout" role="status">{picked ? <><strong>{at ? count(at.reviews, 'review') : 'No reviews'}</strong> {longDate(picked)}{at ? `, ${time(at.seconds)}, ${num(at.new)} new` : ''}</>
        : <><strong>{num(total(days, 'reviews'))}</strong> {days.length ? `on ${count(days.length, 'day')} since ${date(days[0].day, { day: 'numeric', month: 'short', year: 'numeric' })}` : 'so far'}</>}</p>
      <div class="scroll" ref={box}>
        <svg width={weeks * step} height={top + 7 * step} tabIndex={0} role="img" aria-label="Reviews done each day. Use the arrow keys to read a day, or open the table below."
          onPointerMove={(e) => { if (e.pointerType === 'mouse') find(e) }} onClick={find} onPointerLeave={(e) => { if (e.pointerType === 'mouse') setPicked(null) }} onKeyDown={key}>
          {months.map(({ w, day }) => <text key={w} x={w * step} y="11">{date(day, day.slice(5, 7) === '01' || w === 0 ? { month: 'short', year: 'numeric' } : { month: 'short' })}</text>)}
          {cells.map(({ i, day }) => <rect key={day} class={`shade-${shade(byDay.get(day)?.reviews ?? 0)}${day === picked ? ' picked' : ''}`}
            x={Math.floor(i / 7) * step + 1} y={top + (i % 7) * step + 1} width={size} height={size} rx="3" />)}
        </svg>
      </div>
      <div class="row key"><small>Scroll left for earlier</small><small class="scale">Fewer {[0, 1, 2, 3, 4].map((s) => <svg key={s} width="13" height="13" aria-hidden="true"><rect class={`shade-${s}`} width="13" height="13" rx="3" /></svg>)} More</small></div>
      <Table head={['Day', 'Reviews', 'New', 'Time']} rows={[...days].reverse().map((d) => [longDate(d.day), num(d.reviews), num(d.new), time(d.seconds)])} />
    </section>
  )
}

function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  const [open, setOpen] = useState(false)
  return (
    <details class="table" onToggle={(e) => setOpen(e.currentTarget.open)}><summary>Show as a table</summary>
      {open && <div><table><thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody></table></div>}</details>
  )
}

/** How often cards were remembered when they came up for review, against the target. */
function Recall({ days, target }: { days: StatDay[]; target: number }) {
  const rows = ([['Newer cards', 'young'], ['Older cards', 'mature']] as const).map(([name, k]) => ({ name, n: total(days, k), ok: total(days, `${k}_ok`) }))
  const goal = Math.round(target * 100)
  return (
    <section class="chart"><h2>What you remember</h2>
      <p class="muted">How often you didn't press Again on a card due for review. Older cards are those you last waited 3 weeks or more to see.</p>
      {rows.map(({ name, n, ok }) => <div class="meter" key={name}>
        <div class="row"><span>{name}</span><span>{n ? <><strong>{Math.round((ok / n) * 100)}%</strong> <small>of {num(n)}</small></> : <small>No reviews in this time</small>}</span></div>
        <div class="track"><div style={{ width: `${n ? (ok / n) * 100 : 0}%` }} /><i style={{ left: `${goal}%` }} /></div></div>)}
      <small>The mark is your target from Anki, {goal}%.</small>
    </section>
  )
}

function Weak({ weak }: { weak: Data['weak'] }) {
  const [cards, setCards] = useState<Card[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    rpc<Card[]>('review_cards', { p_ids: weak.map((w) => w.card_id) }).then((c) => { if (live) { setCards(c); setError('') } }, (e) => { if (live) setError((e as Error).message) })
    return () => { live = false }
  }, [weak])
  return (
    <details class="chart drop"><summary><h2>Weak cards</h2><small>{weak.length || 'None'}</small><Icon name="open" /></summary>
      {weak.length === 0 && <p class="muted">Nothing missed on more than one day in this time.</p>}
      {error && <p class="error" role="alert">{error}</p>}
      {weak.map((w) => {
        const card = cards?.find((c) => c.id === w.card_id)
        if (!card) return null
        const side = face(card)
        return <details class="weak" key={w.card_id}><summary><span><span class="name">{plain(side.front.html) || plain(side.back.html) || '(no text)'}</span>
          <small>Missed on {w.missed} of {count(w.studied, 'day')} · {card.deck.split('::').at(-1)}</small></span><Icon name="open" /></summary><Html html={side.back.html} /></details>
      })}
    </details>
  )
}

/** Reviews expected each day, and what a pace of new cards would mean. */
function Plan({ data, deck, decks, today, onLimit }: { data: Data; deck: DeckRow | null; decks: DeckRow[]; today: string; onLimit: (n: number) => Promise<unknown> }) {
  const left = data.cards.new
  const recent = data.days.filter((d) => d.day > addDays(today, -30))
  const limit = deck && deck.new_limit! < NO_LIMIT ? deck.new_limit! : null
  const [pace, setPace] = useState(String(limit ?? Math.round(total(recent, 'new') / 30)))
  const [picked, setPicked] = useState<number | null>(null)
  const [status, setStatus] = useState('')
  const perDay = Math.min(1000, Math.max(0, Math.floor(+pace) || 0))
  const last = data.days.filter((d) => d.day > addDays(today, -90)), done = total(last, 'reviews')
  const asked = total(last, 'young') + total(last, 'mature')
  const recall = asked >= 100 ? (total(last, 'young_ok') + total(last, 'mature_ok')) / asked : null
  const plan = useMemo(() => forecast(data.ahead, { recall, retention: data.retention, params: data.params, maxInterval: data.max_interval, perDay, left, days: 91 }), [data, perDay])
  const both = plan.reviews.map((n, i) => n + plan.fresh[i])
  const mean = (from: number, to: number) => both.slice(from, to).reduce((a, b) => a + b, 0) / (to - from)
  const each = done >= 20 ? total(last, 'seconds') / done : 8
  const load = (n: number) => `about ${count(Math.round(n), 'review')} a day (${time(n * each)})`
  const days = perDay && left ? Math.ceil(left / perDay) : 0, end = addDays(today, Math.max(0, days - 1))
  const bars = Array.from({ length: 30 }, (_, i) => ({ day: addDays(today, i + 1), review: plan.reviews[i + 1], fresh: plan.fresh[i + 1] }))
  const top = axisTop(Math.max(...bars.map((b) => b.review + b.fresh)))
  const at = picked === null ? null : bars[picked]
  const lower = deck && decks.some((d) => d !== deck && d.new_limit! < perDay && (deck.name.startsWith(d.name + '::') || (d.name.startsWith(deck.name + '::') && d.new_total > 0)))
  const find = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setPicked(Math.min(29, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * 30))))
  }
  return (
    <section class="chart"><h2>What's coming</h2>
      {left > 0 && <div class="pair">
        <label>New cards a day<input type="number" inputmode="numeric" min="0" max="1000" step="1" value={pace} onInput={(e) => { setPace(e.currentTarget.value); setStatus('') }} /></label>
        <label>Finish by<input type="date" min={today} value={days && days < 36500 ? end : ''} onChange={(e) => {
          const day = e.currentTarget.value
          if (day >= today) { setPace(String(Math.ceil(left / (daysBetween(today, day) + 1)))); setStatus('') }
        }} /></label></div>}
      <p>{left === 0 ? 'No new cards left to start. ' : perDay === 0 ? `${count(left, 'new card')} left. With none started, ` : `${count(left, 'new card')} left, all started by ${date(end, { day: 'numeric', month: 'long', year: 'numeric' })}. `}
        {left > 0 && perDay === 0 ? 'expect' : 'Expect'} {load(mean(1, 31))} over the next 30 days, and {load(mean(77, 91))} in 3 months.{recall !== null && ` That's if you keep remembering ${Math.round(recall * 100)}% of due cards, as in the last 90 days.`}</p>
      {deck && left > 0 && perDay !== limit && <div class="buttons"><button type="button" disabled={status === 'Saving…'} onClick={() => { setStatus('Saving…'); onLimit(perDay).then(() => setStatus('Saved'), (e) => setStatus(`Not saved: ${(e as Error).message}`)) }}>Make {num(perDay)} the daily limit</button></div>}
      {status && <p role="status"><small>{status}</small></p>}
      {lower && <p><small>A lower limit on another deck above or inside this one still applies.</small></p>}
      {(deck ? deck.review_limit != null : decks.some((d) => d.review_limit != null)) && <p><small>This is everything that will come due. Your daily review limit may spread it over more days.</small></p>}
      <p class="readout" role="status">{at ? <><strong>{count(at.review + at.fresh, 'review')}</strong> {longDate(at.day)}, {num(at.fresh)} of them on new cards</>
        : <><strong>Next 30 days</strong> estimate, after you finish what's due today</>}</p>
      <div class="columns" tabIndex={0} role="img" aria-label="Estimated reviews each day for the next 30 days. Use the arrow keys to read a day, or open the table below."
        onPointerMove={(e) => { if (e.pointerType === 'mouse') find(e) }} onClick={find} onPointerLeave={(e) => { if (e.pointerType === 'mouse') setPicked(null) }}
        onKeyDown={(e) => { if (arrows[e.key]) { e.preventDefault(); setPicked(picked === null ? 0 : Math.min(29, Math.max(0, picked + arrows[e.key]))) } }}>
        {[1, 0.5].map((f) => <span key={f} class="grid" style={{ bottom: `${f * 100}%` }}><b>{num(top * f)}</b></span>)}
        {bars.map((b, i) => <div key={b.day} class={i === picked ? 'column picked' : 'column'}>
          {b.fresh > 0 && <i class="bar-new" style={{ height: `${(b.fresh / top) * 100}%` }} />}
          {b.review > 0 && <i class="bar-due" style={{ height: `${(b.review / top) * 100}%` }} />}</div>)}
      </div>
      <div class="row key"><small>{date(bars[0].day, { day: 'numeric', month: 'short' })}</small><small>{date(bars[29].day, { day: 'numeric', month: 'short' })}</small></div>
      <p class="legend"><small><i class="bar-due" /> Cards you know</small> <small><i class="bar-new" /> New cards</small></p>
      <Table head={['Day', 'Cards you know', 'New cards']} rows={bars.map((b) => [longDate(b.day), num(b.review), num(b.fresh)])} />
    </section>
  )
}

export function Stats({ load }: { load: () => Promise<DeckRow[]> }) {
  const [deckId, setDeckId] = useState('')
  const [range, setRange] = useState<number>(30)
  const [shown, setShown] = useState<{ data: Data; decks: DeckRow[]; today: string; deckId: string; range: number } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [goalNote, setGoalNote] = useState('')
  const latest = useRef(0)
  async function refresh() {
    const mine = ++latest.current
    setBusy(true); setError('')
    try {
      const today = await studyToday()
      const [data, decks] = await Promise.all([rpc<Data>('stats', { p_today: today, p_days: range, p_deck: deckId ? +deckId : null }), load()])
      if (mine === latest.current) setShown({ data, decks, today, deckId, range })
    } catch (e) { if (mine === latest.current) setError((e as Error).message) }
    if (mine === latest.current) setBusy(false)
  }
  useEffect(() => { setGoalNote(''); void refresh() }, [deckId, range])
  async function setGoal(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    if (!input.checkValidity()) return setGoalNote('Use a whole number from 1 to 9,999')
    setGoalNote('Saving…')
    try { await rpc('set_goal', { p_deck: deckId ? +deckId : null, p_goal: input.value ? +input.value : null }); await refresh(); setGoalNote('') }
    catch (err) { setGoalNote(`Not saved: ${(err as Error).message}`) }
  }
  const s = shown, decks = s?.decks.filter(listed) ?? []
  const deck = s?.decks.find((d) => String(d.deck_id) === s.deckId) ?? null
  const slice = s ? s.data.days.filter((d) => d.day > addDays(s.today, -s.range)) : []
  const now = s?.data.days.find((d) => d.day === s.today)
  const asked = total(slice, 'young') + total(slice, 'mature'), goal = s?.data.goal
  return (
    <main>
      <header class="today"><ThemeSwitch /><h1>Stats</h1></header>
      <div class="pair filters">
        <label>Deck<select value={deckId} onChange={(e) => setDeckId(e.currentTarget.value)}><option value="">All decks</option>
          {decks.map((d) => <option key={d.deck_id} value={String(d.deck_id)}>{'\u2003'.repeat(d.depth)}{d.label}</option>)}</select></label>
        <label>Look back<select value={String(range)} onChange={(e) => setRange(+e.currentTarget.value)}>{RANGES.map(([n, name]) => <option key={n} value={String(n)}>{name}</option>)}</select></label>
      </div>
      {error && <p class="error" role="alert">{error} <button class="quiet" onClick={refresh}>Try again</button></p>}
      {!s && !error && <p class="muted">Loading…</p>}
      {s && <div class={busy ? 'stale' : ''} aria-busy={busy}>
        <dl class="tiles">
          <div><dt>Today</dt><dd>{num(now?.reviews ?? 0)}</dd><small>{now ? `reviews in ${time(now.seconds)}` : 'reviews'}</small></div>
          <div><dt>Streak</dt><dd>{num(streak(s.data.days, s.today))}</dd><small>days in a row</small></div>
          <div><dt>Remembered</dt><dd>{asked ? `${Math.round(((total(slice, 'young_ok') + total(slice, 'mature_ok')) / asked) * 100)}%` : '–'}</dd><small>of due cards</small></div>
          <div><dt>A usual day</dt><dd>{num(Math.round(total(slice, 'reviews') / (slice.length || 1)))}</dd><small>reviews, on the {count(slice.length, 'day')} you studied</small></div>
        </dl>
        <section class="chart"><label class="goal"><span>Daily goal<small>{goalNote || (goal ? `${num(now?.reviews ?? 0)} of ${count(goal, 'review')} done today` : `Reviews a day, for ${deck ? deck.label : 'all decks'}`)}</small></span>
          <input key={`${s.deckId} ${goal}`} type="number" inputmode="numeric" min="1" max="9999" step="1" placeholder="None" defaultValue={goal ? String(goal) : ''} onChange={setGoal} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} /></label>
          {!!goal && <div class="track"><div style={{ width: `${Math.min(100, ((now?.reviews ?? 0) / goal) * 100)}%` }} /></div>}</section>
        <HeatMap days={s.data.days} today={s.today} />
        <Recall days={slice} target={s.data.retention} />
        <Weak weak={s.data.weak} />
        <Plan key={`${s.deckId} ${s.today}`} data={s.data} deck={deck} decks={s.decks} today={s.today} onLimit={async (n) => { await rpc('set_new_limit', { p_deck: deck!.deck_id, p_limit: n }); await refresh() }} />
        <section class="chart"><h2>Your cards</h2><dl class="tiles small">
          {([['New', s.data.cards.new], ['Learning', s.data.cards.learning], ['Newer', s.data.cards.young], ['Older', s.data.cards.mature], ['Suspended', s.data.cards.suspended]] as const).map(([name, n]) => <div key={name}><dt>{name}</dt><dd>{num(n)}</dd></div>)}</dl></section>
      </div>}
    </main>
  )
}
