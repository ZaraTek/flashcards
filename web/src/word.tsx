import { useEffect, useState } from 'preact/hooks'
import { face } from './card'
import { rpc } from './db'
import { count, dueLabel } from './format'
import { Icon } from './icons'
import { playAll, stopAudio } from './media'
import { Editor, Html, plain } from './review'
import { waitLabel } from './schedule'
import type { Card } from './session'

type Data = {
  note_id: number; tags: string[]; created_at: string; cards: Card[]
  reviews: { card_id: number; at: string; rating: number; interval: number; seconds: number }[]
}
const ANSWERS = ['Rescheduled', 'Again', 'Hard', 'Good', 'Easy']
const message = (e: unknown) => (e as Error).message

function status(c: Card, today: string): string {
  if (c.suspended) return 'Suspended'
  if (c.state === 'new') return 'New'
  return c.state === 'review' ? dueLabel(c.due_on!, today) : 'Learning'
}

function Tags({ tags, known, onSave }: { tags: string[]; known: string[]; onSave: (t: string[]) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const change = (t: string[]) => { setBusy(true); return onSave(t).finally(() => setBusy(false)) }
  async function add(e: SubmitEvent) {
    e.preventDefault()
    const input = (e.currentTarget as HTMLFormElement).elements.namedItem('tag') as HTMLInputElement
    const more = input.value.split(/[\s,]+/).filter((t) => t && !tags.includes(t))
    if (more.length) await change([...tags, ...more])
    input.value = ''
  }
  return (
    <form class="tags" onSubmit={(e) => { add(e).catch(() => { /* shown above; the typed tag stays */ }) }}>
      {tags.map((t) => <span class="tag" key={t}>{t}<button type="button" class="quiet" disabled={busy} aria-label={`Remove the tag ${t}`} onClick={() => { change(tags.filter((x) => x !== t)).catch(() => {}) }}><Icon name="close" /></button></span>)}
      <input name="tag" list="known-tags" placeholder="Add a tag" aria-label="Add a tag" autocomplete="off" autocapitalize="none" enterkeyhint="done" readOnly={busy} />
      <datalist id="known-tags">{known.filter((t) => !tags.includes(t)).map((t) => <option key={t} value={t} />)}</datalist>
    </form>
  )
}

function OneCard({ card: c, reviews, today, open, onSuspend }: { card: Card; reviews: Data['reviews']; today: string; open: boolean; onSuspend: (on: boolean) => Promise<void> }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const { front, back, sentences } = face(c), sounds = [...front.sounds, ...back.sounds]
  const missed = reviews.filter((r) => r.rating === 1).length
  const play = async (names: string[]) => { setNote(''); setNote((await playAll(names)) ?? '') }
  return (
    <details class="chart drop" open={open}>
      <summary><span><span class="name">{c.template?.name ?? 'Card'}</span><small>{c.deck.split('::').at(-1)} · {status(c, today)}</small></span><Icon name="open" /></summary>
      <div class="shown"><Html html={back.html} /></div>
      <div class="buttons">{sounds.length > 0 && <button type="button" class="quiet" onClick={() => play(sounds)}><Icon name="sound" />Play</button>}
        {sentences.length > 0 && <button type="button" class="quiet" onClick={() => play(sentences)}><Icon name="sound" />Play sentence</button>}
        <button type="button" class="quiet" disabled={busy} onClick={() => { setBusy(true); onSuspend(!c.suspended).catch(() => { /* shown above */ }).finally(() => setBusy(false)) }}><Icon name={c.suspended ? 'undo' : 'pause'} />{c.suspended ? 'Unsuspend' : 'Suspend'}</button></div>
      {note && <p class="muted" role="status">{note}</p>}
      {reviews.length === 0 ? <p class="muted">Not studied yet.</p> : <details class="table"><summary>{count(reviews.length, 'review')}{missed > 0 && `, missed ${count(missed, 'time')}`}</summary>
        <div><table><thead><tr><th scope="col">When</th><th scope="col">Answer</th><th scope="col">Next in</th></tr></thead>
          <tbody>{reviews.map((r) => <tr key={r.at}><td>{new Date(r.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</td><td>{ANSWERS[r.rating]}</td><td>{waitLabel(r.interval)}</td></tr>)}</tbody></table></div></details>}
    </details>
  )
}

/** One word: its text and tags to change, and each of its cards with its history. */
export function Word({ id, today, known, back, onChange }: { id: number; today: string; known: string[]; back: string; onChange: () => void }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  async function load() {
    setError('')
    try {
      const word = await rpc<Data | null>('word', { p_note: id })
      if (word?.cards.length) { word.cards.sort((a, b) => a.template_ord - b.template_ord || a.id - b.id); setData(word) } else setError('This word is no longer there.')
    } catch (e) { setError(message(e)) }
  }
  useEffect(() => { void load(); return stopAudio }, [])
  async function save(f: () => Promise<unknown>) {
    setError('')
    try { await f(); await load(); onChange() } catch (e) { setError(`Not saved: ${message(e)}`); throw e }
  }
  const first = data?.cards[0], turkish = first?.fields['Turkish Word']
  return (
    <section class="word-page" aria-label="Word">
      <header class="bar"><a class="button-quiet to-list" href={back}><Icon name="back" />Words</a><span />
        {first && !editing ? <button class="quiet" onClick={() => setEditing(true)}><Icon name="edit" />Edit</button> : <span />}</header>
      {error && <p class="error" role="alert">{error}{!data && <> <button class="quiet" onClick={load}>Try again</button></>}</p>}
      {!data && !error && <p class="muted">Loading…</p>}
      {first && editing && <Editor card={first} onCancel={() => { setEditing(false); setError('') }}
        onSave={(p_fields) => { save(() => rpc('edit_note', { p_note: id, p_fields })).then(() => setEditing(false), () => {}) }} />}
      {data && first && !editing && <>
        <h2 class="title">{plain(turkish || first.fields[first.field_names[0]] || '') || '(no text)'}</h2>
        <Tags tags={data.tags} known={known} onSave={(p_tags) => save(() => rpc('set_tags', { p_note: id, p_tags }))} />
        {data.cards.map((c, i) => <OneCard key={c.id} card={c} today={today} open={i === 0} reviews={data.reviews.filter((r) => r.card_id === c.id)}
          onSuspend={(p_suspended) => save(() => rpc('set_suspended', { p_card: c.id, p_suspended }))} />)}
        <p class="muted added-on">Added {new Date(data.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}</p>
      </>}
    </section>
  )
}
