import { useEffect, useRef, useState } from 'preact/hooks'
import { face } from './card'
import { ai, rpc } from './db'
import { Icon } from './icons'
import { Html } from './review'
import type { Card } from './session'
import type { DeckRow, Style } from './study'
import { listen } from './voice'

const STYLES: [Style, string][] = [['english', 'English word'], ['turkish', 'Target language word'], ['idea', 'Idea']]
export const LAST_DECK = 'flashcards-add-deck'
type Twin = { note_id: number; front: string }
type Job = {
  request: string; deck: number; style: Style; word: string; note: string; card?: Card; error?: string; removed?: boolean
  asked?: boolean // its word has been looked for in the deck
  waiting?: Twin // found there, so nothing is written until Add anyway
  accepted?: number // the word Add anyway was pressed for
  twin?: Twin // found only once the card was written, such as when the word was typed in English
}
// What still needs an answer is kept while another page is open, such as the word that Open it shows.
let kept: Job[] = []

export function Add({ load, onBack }: { load: () => Promise<DeckRow[]>; onBack: () => void }) {
  const [decks, setDecks] = useState<DeckRow[] | null>(null)
  const [deck, setDeck] = useState('')
  const [style, setStyle] = useState<Style | null>(null)
  const [, draw] = useState({}), jobs = kept
  const setJobs = (f: (all: Job[]) => Job[]) => { kept = f(kept); draw({}) }
  const [error, setError] = useState('')
  const word = useRef<HTMLInputElement>(null), note = useRef<HTMLTextAreaElement>(null)
  const [voice, setVoice] = useState<{ state: 'listening' | 'sorting'; lang: string; text: string } | null>(null)
  const [voiceError, setVoiceError] = useState('')
  const mic = useRef<ReturnType<typeof listen> | null>(null), here = useRef(true)

  function choose(id: string, from = decks!) {
    setDeck(id)
    setStyle(from.find((d) => String(d.deck_id) === id)?.add_style ?? null)
  }
  async function refresh() {
    const wanted = localStorage.getItem(LAST_DECK) ?? ''
    const open = (await load()).filter((d) => !d.archived)
    if (open.some((d) => d.add_style === undefined)) throw new Error('Run database/update.sql in Supabase first, then reload this page.')
    setDecks(open)
    choose(open.some((d) => String(d.deck_id) === wanted) ? wanted : '', open)
  }
  useEffect(() => { setJobs((all) => all.filter((j) => !j.removed && (!j.card || j.twin))) }, [])
  useEffect(() => () => { here.current = false; mic.current?.cancel() }, [])
  useEffect(() => { refresh().catch((e) => setError((e as Error).message)) }, [])

  const update = (request: string, change: Partial<Job>) => setJobs((all) => all.map((j) => (j.request === request ? { ...j, ...change } : j)))
  async function write(job: Job) {
    update(job.request, { error: undefined })
    const { request, deck, style, word, note } = job
    const twins = (p_note: number | null) => rpc<Twin[]>('find_duplicates', { p_deck: deck, p_word: word, p_style: style, p_note })
    // The same request number each time, so trying again can't add the card twice.
    try {
      // Only once: after a lost answer, a second look would find the card itself.
      if (!job.asked) {
        const [waiting] = await twins(null)
        update(request, { asked: true, waiting })
        if (waiting) return
      }
      const { card } = await ai<{ card: Card }>({ action: 'add', request, deck, style, word, note })
      update(request, { card })
      const twin = (await twins(card.note_id).catch(() => [])).find((t) => t.note_id !== job.accepted)
      if (twin) update(request, { twin })
    }
    catch (e) { update(request, { error: (e as Error).message }) }
  }
  /** Fills in the form from speech, to be checked before adding. */
  function speak(lang: string) {
    const as = style!
    setVoiceError('')
    setVoice({ state: 'listening', lang, text: '' })
    mic.current = listen(lang, (text) => setVoice({ state: 'listening', lang, text }), async (heard, problem) => {
      let said = { word: heard, note: '' }
      if (problem) setVoiceError(problem)
      // Notes on ideas are never sent to the AI, and this might hold one.
      if (heard && as !== 'idea') {
        setVoice({ state: 'sorting', lang, text: heard })
        try { said = await ai<typeof said>({ action: 'hear', style: as, heard }) }
        catch (e) {
          const why = (e as Error).message
          if (here.current) setVoiceError(`These are the words as heard, not checked by AI. ${why === 'Unknown request.' ? 'Deploy the latest server/flashcards-ai.ts in Supabase first.' : why}`)
        }
      }
      if (!here.current) return
      setVoice(null)
      if (!said.word) return
      word.current!.value = said.word
      if (said.note) note.current!.value = [note.current!.value.trim(), said.note].filter(Boolean).join('\n')
    })
  }
  function submit(e: SubmitEvent) {
    e.preventDefault()
    const form = e.currentTarget as HTMLFormElement, f = new FormData(form)
    const text = String(f.get('word')).trim()
    if (!text || !style || voice) return
    setError('')
    try {
      const id = +deck
      localStorage.setItem(LAST_DECK, String(id))
      const job: Job = { request: crypto.randomUUID(), deck: id, style, word: text, note: String(f.get('note')).trim() }
      setJobs((all) => [job, ...all])
      form.querySelectorAll<HTMLInputElement>('[name=word], [name=note]').forEach((x) => { x.value = '' })
      word.current?.focus()
      void write(job)
    } catch (e) { setError((e as Error).message) }
  }
  function addAnyway(j: Job) {
    const accepted = j.waiting!.note_id
    update(j.request, { waiting: undefined, accepted })
    void write({ ...j, accepted })
  }
  const openIt = (j: Job, t: Twin) => <a class="button-quiet" href={`#browse/${j.deck}/${t.note_id}`}>Open it</a>
  const undo = (j: Job) => rpc('remove_note', { p_note: j.card!.note_id }).then(() => update(j.request, { removed: true }), (e) => setError((e as Error).message))

  return (
    <main>
      <header class="bar"><button class="quiet" onClick={onBack}><Icon name="back" />Decks</button><h1>New card</h1><span /></header>
      {error && <p class="error" role="alert">{error}</p>}
      {!decks && !error && <p class="muted">Loading…</p>}
      {decks && <form class="form" onSubmit={submit}>
        <label>Deck<select value={deck} required disabled={!!voice} onChange={(e) => choose(e.currentTarget.value)}>
          <option value="" disabled>Choose a deck</option>
          {decks.map((d) => <option key={d.deck_id} value={String(d.deck_id)}>{'\u2003'.repeat(d.depth)}{d.label}</option>)}</select></label>
        <fieldset><legend>Card type</legend><div class="pick">{STYLES.map(([id, name]) => (
          <label key={id}><input type="radio" name="style" required disabled={!!voice} checked={style === id} onChange={() => setStyle(id)} />{name}</label>))}</div></fieldset>
        <label>{style === 'idea' ? 'Word or idea' : style === 'turkish' ? 'Word, in Turkish or English' : 'Word'}
          <input ref={word} name="word" required maxLength={200} autocapitalize="off" autocomplete="off" /></label>
        {style && <div class="speak">
          {(style === 'turkish' ? [['tr-TR', 'Speak Turkish'], ['en-US', 'Speak English']] : [['en-US', 'Speak']]).map(([lang, label]) => (
            voice?.state === 'listening' && voice.lang === lang
              ? <button key={lang} type="button" onClick={() => mic.current?.stop()}><Icon name="mic" />Stop</button>
              : <button key={lang} type="button" class="second" disabled={!!voice} onClick={() => speak(lang)}><Icon name="mic" />{label}</button>))}
          <p role="status">{voice ? voice.text || 'Listening…' : ''}{voice?.state === 'sorting' && <small> Checking…</small>}</p>
          {voiceError && <p class="learn" role="alert">{voiceError}</p>}
        </div>}
        <label>Your note (optional)<textarea ref={note} name="note" rows={2} maxLength={5000} placeholder="Added to the card as you write it" /></label>
        <button disabled={!!voice}>Add card</button>
      </form>}
      <div aria-live="polite">{jobs.map((j) => (
        <article class="added" key={j.request}>
          {j.card && !j.removed ? <Html html={face(j.card).back.html} /> : <p class="word">{j.word}</p>}
          {j.error ? <><p class="learn">Not added. {j.error}</p><div class="row"><span /><button class="quiet" onClick={() => write(j)}>Try again</button></div></>
            : j.removed ? <p class="muted">Removed</p>
            : j.waiting ? <><p><strong>Already in this deck</strong></p><div class="row">{openIt(j, j.waiting)}<button class="quiet" onClick={() => addAnyway(j)}>Add anyway</button></div></>
            : j.card && j.twin ? <><p><strong>Added, but {j.twin.front} was already in this deck</strong></p>
              <div class="row">{openIt(j, j.twin)}<button class="quiet warn" onClick={() => undo(j)}>Remove</button></div></>
            : j.card ? <div class="row"><small>Added to {j.card.deck.split('::').at(-1)}</small><button class="quiet" onClick={() => undo(j)}><Icon name="undo" />Undo</button></div>
            : <p class="muted">Writing…</p>}
        </article>))}</div>
    </main>
  )
}
