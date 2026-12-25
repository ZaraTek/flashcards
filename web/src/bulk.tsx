import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { rpc } from './db'
import { count, date } from './format'
import { Icon } from './icons'
import type { DeckRow } from './study'

export type Done = { text: string; undo?: string } // undo: the change's id
type Counts = { words: number; everywhere: number; cards: number; suspended: number; studied: number }
type Action = 'move' | 'tag' | 'suspend' | 'due' | 'reset' | 'delete'
const ACTIONS: [Action, string][] = [['move', 'Move'], ['tag', 'Tag'], ['suspend', 'Suspend'], ['due', 'Due date'], ['reset', 'Reset'], ['delete', 'Delete']]
const message = (e: unknown) => (e as Error).message

/** What to do with the chosen words. `deck` is the deck being looked at: only its cards change. */
export function BulkBar({ ids, deck, decks, known, today, onDone }: { ids: number[]; deck: DeckRow | null; decks: DeckRow[]; known: string[]; today: string; onDone: (d: Done) => Promise<unknown> }) {
  const [action, setAction] = useState<Action | null>(null)
  const [n, setCounts] = useState<Counts | null>(null)
  const [to, setTo] = useState('')
  const [tags, setTags] = useState('')
  const [day, setDay] = useState(today)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const again = useRef({ key: '', id: '' }) // a retry repeats the same request, so nothing happens twice
  const p_deck = deck?.deck_id ?? null

  useLayoutEffect(() => { setAction(null); setError('') }, [ids])
  async function open(a: Action) {
    if (a === action) return setAction(null)
    setAction(a); setCounts(null); setError('')
    try { setCounts(await rpc<Counts>('count_chosen', { p_notes: ids, p_deck })) } catch (e) { setError(message(e)) }
  }
  async function run(f: () => Promise<Done>) {
    setBusy(true); setError('')
    try { await onDone(await f()); setAction(null) } catch (e) { setError(`That didn't go through: ${message(e)}`) }
    setBusy(false)
  }
  const change = (p_action: string, p_value: string | null, text: (n: number) => string) => run(async () => {
    const key = JSON.stringify([p_action, p_value, p_deck, ids])
    if (again.current.key !== key) again.current = { key, id: crypto.randomUUID() }
    const p_request = again.current.id
    const changed = await rpc<number>('change_words', { p_request, p_action, p_notes: ids, p_deck, p_value })
    again.current.key = ''
    return changed ? { text: text(changed), undo: p_request } : { text: 'Nothing needed changing.' }
  })

  const target = decks.find((d) => String(d.deck_id) === to), fresh = n ? n.cards - n.studied : 0
  const elsewhere = n ? n.everywhere - n.cards : 0
  return (
    <div class="bulk" role="region" aria-label="Change the chosen words">
      {action && <div class="bulk-panel">
        {error && <p class="error" role="alert">{error}</p>}
        {!n && !error && <p class="muted">Counting…</p>}
        {n && action === 'move' && <>
          <label>Move to<select value={to} onChange={(e) => setTo(e.currentTarget.value)}><option value="">Choose a deck</option>
            {decks.filter((d) => !d.archived).map((d) => <option key={d.deck_id} value={String(d.deck_id)}>{'\u2003'.repeat(d.depth)}{d.label}</option>)}</select></label>
          {elsewhere > 0 && <p><small>Only the cards in {deck!.label} move. {count(elsewhere, 'card')} of these words in other decks stay there.</small></p>}
          {!deck && n.cards > n.words && <p><small>Every card of these words moves, also from different decks. To move only one deck's cards, open that deck first.</small></p>}
          <button disabled={busy || !target} onClick={() => change('move', to, (c) => `Moved ${count(c, 'card')} to ${target!.label}.`)}>Move {count(n.cards, 'card')}</button></>}
        {n && action === 'tag' && <>
          <label>Tags<input value={tags} list="bulk-tags" placeholder="Separate several with spaces" autocomplete="off" autocapitalize="none" onInput={(e) => setTags(e.currentTarget.value)} /></label>
          <datalist id="bulk-tags">{known.map((t) => <option key={t} value={t} />)}</datalist>
          <div class="pair"><button disabled={busy || !tags.trim()} onClick={() => change('tag', tags, (c) => `Tagged ${count(c, 'word')}.`)}>Add to {count(n.words, 'word')}</button>
            <button class="second" disabled={busy || !tags.trim()} onClick={() => change('untag', tags, (c) => `Removed from ${count(c, 'word')}.`)}>Remove</button></div></>}
        {n && action === 'suspend' && <>
          <p><small>Suspended cards stay out of your reviews until you unsuspend them.</small></p>
          <div class="pair"><button disabled={busy || n.cards === n.suspended} onClick={() => change('suspend', null, (c) => `Suspended ${count(c, 'card')}.`)}>Suspend {count(n.cards - n.suspended, 'card')}</button>
            <button class="second" disabled={busy || !n.suspended} onClick={() => change('unsuspend', null, (c) => `Unsuspended ${count(c, 'card')}.`)}>Unsuspend {n.suspended.toLocaleString()}</button></div></>}
        {n && action === 'due' && <>
          <label>Due on<input type="date" min={today} value={day} onInput={(e) => setDay(e.currentTarget.value)} /></label>
          {fresh > 0 && <p><small>{count(fresh, 'new card')} left out: new cards have no due date until you first study them.</small></p>}
          <button disabled={busy || !n.studied || !(day >= today)} onClick={() => change('due', day, (c) => `Due date changed for ${count(c, 'card')}, now ${day === today ? 'today' : date(day, { day: 'numeric', month: 'short', year: 'numeric' })}.`)}>Set for {count(n.studied, 'card')}</button></>}
        {n && action === 'reset' && <>
          <p><small>These cards start over as new, as if you'd never studied them. Your past reviews stay in Stats.</small></p>
          <button disabled={busy || !n.studied} onClick={() => change('reset', null, (c) => `Reset ${count(c, 'card')} to new.`)}>Reset {count(n.studied, 'studied card')}</button></>}
        {n && action === 'delete' && <>
          <p><strong>Delete {count(n.words, 'word')} and all {count(n.everywhere, 'card')}?</strong></p>
          <p><small>This can't be undone.{elsewhere > 0 && ` It includes ${count(elsewhere, 'card')} outside ${deck!.label}.`} Your past reviews stay in Stats. To hide cards instead, suspend them.</small></p>
          <button class="danger" disabled={busy} onClick={() => run(async () => { await rpc('delete_words', { p_notes: ids, p_cards: n.everywhere }); return { text: `Deleted ${count(n.words, 'word')}.` } })}>Delete {count(n.words, 'word')}</button></>}
      </div>}
      <div class="bulk-actions">{ACTIONS.map(([a, name]) => (
        <button key={a} class={a === 'delete' ? 'quiet warn' : 'quiet'} aria-expanded={a === action} disabled={!ids.length || busy} onClick={() => open(a)}>{name}</button>))}</div>
    </div>
  )
}

/** Says what happened, with Undo for as long as it's the latest change. */
export function Notice({ done, onUndone, onClose }: { done: Done; onUndone: (d: Done) => Promise<unknown>; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function undo() {
    setBusy(true); setError('')
    try {
      const { skipped } = await rpc<{ restored: number; skipped: number }>('undo_change', { p_request: done.undo })
      await onUndone({ text: skipped ? `Undone, except ${skipped.toLocaleString()} changed since.` : 'Undone.' })
    } catch (e) { setError(message(e)); setBusy(false) }
  }
  return (
    <div class="notice" role="status"><span>{error || done.text}</span>
      {done.undo && <button class="quiet" disabled={busy} onClick={undo}><Icon name="undo" />Undo</button>}
      <button class="quiet" aria-label="Close" onClick={onClose}><Icon name="close" /></button></div>
  )
}
