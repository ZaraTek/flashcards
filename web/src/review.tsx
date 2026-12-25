import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import DOMPurify from 'dompurify'
import { db, reviewApi, rpc } from './db'
import { face, toHtml, toText, type Side } from './card'
import { Icon } from './icons'
import { mediaUrl, playAll, prepare, stopAudio } from './media'
import { waitLabel, type Rating, type Settings } from './schedule'
import { Session, type Card } from './session'

const BUTTONS: [Rating, string][] = [[1, 'Again'], [2, 'Hard'], [3, 'Good'], [4, 'Easy']]

// Moved aside while the HTML is still inert, so the browser never requests a picture by itself.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName !== 'IMG') return
  node.setAttribute('data-file', node.getAttribute('src') ?? '')
  node.removeAttribute('src')
})
const fileName = (src: string) => { try { return decodeURIComponent(src) } catch { return src } }

/** Card HTML, cleaned: no scripts, styles or forms, and pictures come from private storage. */
export function Html({ html }: { html: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current!
    el.replaceChildren(DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true as const, USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'audio', 'video', 'source'],
      FORBID_ATTR: ['style', 'id', 'srcset', 'background'],
    })!)
    for (const img of el.querySelectorAll('img')) {
      const name = fileName(img.dataset.file ?? '')
      const missing = () => img.replaceWith(`[missing picture: ${name}]`)
      mediaUrl(name).then((url) => (url ? (img.src = url) : missing()), missing)
    }
    for (const p of el.querySelectorAll('.lookup')) {
      const words = p.textContent!.split(/\s+/).filter(Boolean)
      p.replaceChildren(...words.flatMap((w) => {
        const a = document.createElement('a')
        a.textContent = w
        a.href = `https://en.wiktionary.org/wiki/${encodeURIComponent(w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '').toLocaleLowerCase('tr'))}#Turkish`
        return [a, ' ']
      }))
    }
    for (const a of el.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener noreferrer' }
  }, [html])
  return <div ref={box} />
}

function Countdown() {
  const [left, setLeft] = useState(3)
  useEffect(() => {
    if (!left) return
    const t = setTimeout(() => setLeft(left - 1), 1000)
    return () => clearTimeout(t)
  }, [left])
  return <p class="ask" aria-hidden="true">0:0{left}</p>
}

function Editor({ card, onSave, onCancel }: { card: Card; onSave: (f: Record<string, string>) => void; onCancel: () => void }) {
  function submit(e: SubmitEvent) {
    e.preventDefault()
    const form = new FormData(e.currentTarget as HTMLFormElement), fields = { ...card.fields }
    for (const name of card.field_names) {
      const text = String(form.get(name) ?? '').replace(/\r\n/g, '\n'), was = fields[name] ?? ''
      if (text !== toText(was)) fields[name] = toHtml(text, was)
    }
    onSave(fields)
  }
  return (
    <form class="editor" onSubmit={submit}>
      {card.field_names.map((name) => {
        const text = toText(card.fields[name] ?? '')
        return <label key={name}>{name}<textarea name={name} rows={Math.min(8, Math.max(1, text.split('\n').length, Math.ceil(text.length / 38)))}>{text}</textarea></label>
      })}
      <div class="row"><button type="button" class="quiet" onClick={onCancel}>Cancel</button><button>Save</button></div>
    </form>
  )
}

export function Review({ deck, onBack }: { deck: number; onBack: () => void }) {
  const [, redraw] = useState(0)
  const [session, setSession] = useState<Session | null>(null)
  const [error, setError] = useState('')
  // Which showing of a card has been turned over. Comparing it means the next card can't flash its answer.
  const [turned, setTurned] = useState<Session['options']>(null)
  const [editing, setEditing] = useState(false)
  const [menu, setMenu] = useState(false)
  const [audioNote, setAudioNote] = useState('')
  const started = useRef(0)

  async function start(s = session) {
    setError('')
    try {
      if (!s) {
        const { data, error } = await db.from('settings').select('*').maybeSingle()
        if (error) throw new Error(error.message)
        if (!data) throw new Error('No settings yet. Run the Anki import first.')
        s = new Session(reviewApi(deck), data as Settings, () => redraw((n) => n + 1))
        setSession(s)
      }
      await s.load()
    } catch (e) { setError((e as Error).message) }
  }
  useEffect(() => { start(); return stopAudio }, [])

  const card = session?.current ?? null
  const sides = useMemo(() => card && face(card), [card])
  // A new showing of a card: the question side again, and a fresh timer. Edits don't count.
  const showing = session?.options ?? null
  const shown = !!showing && turned === showing
  useEffect(() => { setMenu(false); setEditing(false); started.current = Date.now() }, [showing])

  async function play(side: Side) { setAudioNote(''); setAudioNote((await playAll(side.sounds)) ?? '') }
  useEffect(() => {
    if (!sides) return stopAudio()
    prepare([...sides.front.sounds, ...sides.back.sounds])
    play(sides.front)
  }, [showing])
  // Get upcoming audio ready while this card is being read.
  const ahead = session?.peek().map((c) => c.id).join()
  useEffect(() => {
    if (session) prepare(session.peek().slice(0, 4).flatMap((c) => { const f = face(c); return [...f.front.sounds, ...f.back.sounds] }))
  }, [ahead])

  // When only waiting cards are left, look again as soon as the next one is close.
  useEffect(() => {
    if (!session?.done || !session.nextAt) return
    const t = setTimeout(() => attempt(() => session.next()), Math.max(1000, session.nextAt.getTime() - Date.now() - 19 * 60000))
    return () => clearTimeout(t)
  }, [session?.done, session?.nextAt])
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (session?.unsaved) e.preventDefault() }
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [session])

  const attempt = (f: () => Promise<void> | void) => Promise.resolve().then(f).catch((e) => setError((e as Error).message))
  function show() { if (sides && !shown) { setTurned(showing); play(sides.back) } }
  function rate(r: Rating) {
    if (!shown || !session || session.failed) return
    stopAudio()
    attempt(() => session.answer(r, Date.now() - started.current))
  }
  const replay = () => { if (sides) play(shown && sides.back.sounds.length ? { html: '', sounds: [...sides.front.sounds, ...sides.back.sounds] } : sides.front) }
  const undo = () => { stopAudio(); setMenu(false); setError(''); session?.undo() }
  const suspend = () => { stopAudio(); setMenu(false); attempt(() => session?.suspend()) }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (editing || (e.target as HTMLElement).closest('input, textarea, summary, a')) return
      if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); return undo() }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      const act = e.key === ' ' || e.key === 'Enter' ? () => (shown ? rate(3) : show())
        : '1234'.includes(e.key) ? () => rate(+e.key as Rating)
        : ({ r: replay, u: undo, e: () => card && setEditing(true), '@': suspend } as Record<string, () => void>)[e.key]
      if (act) { e.preventDefault(); act() }
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })

  const n = session?.counts
  const side = sides && (shown ? sides.back : sides.front)
  const hasSound = !!sides && (sides.front.sounds.length > 0 || (shown && sides.back.sounds.length > 0))
  return (
    <main class="review">
      <header class="bar">
        <button class="quiet" onClick={onBack}><Icon name="back" />Decks</button>
        {n && !session.loading ? <p class="counts" role="img" aria-label={`${n.new} new, ${n.learning} learning, ${n.due} due`}>
          <span class="new">{n.new}</span> <span class="learn">{n.learning}</span> <span class="due">{n.due}</span></p> : <span />}
        <button class="quiet" disabled={!session?.history.length || !!session.failed} onClick={undo}><Icon name="undo" />Undo</button>
      </header>
      {error && <p class="error" role="alert">{error} <button class="quiet" onClick={() => start()}>Try again</button></p>}
      {session?.failed && (session.failed.stale
        ? <p class="error" role="alert">This card was changed on another device, so your last answer wasn't saved. <button class="quiet" onClick={() => start()}>Reload</button></p>
        : <p class="error" role="alert">Your last change isn't saved yet: {session.failed.message} <button class="quiet" onClick={() => attempt(() => session.retry())}>Try again</button></p>)}
      {!error && (!session || session.loading) && <p class="muted">Loading…</p>}
      {session?.done && !session.loading && <section class="card finished"><Icon name="check" /><h1>Done for now</h1>
        {session.nextAt ? <p>The next learning card is due at {session.nextAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p> : <p>Nothing else is due in this deck today.</p>}</section>}
      {card && editing && <Editor card={card} onCancel={() => setEditing(false)} onSave={(f) => { session!.edit(f); setEditing(false) }} />}
      {card && side && !editing && <>
        <section class={shown ? 'card' : 'card unturned'} aria-live="polite" onClick={(e) => { if (!(e.target as HTMLElement).closest('a, summary, button')) show() }}>
          <Html key={`${card.id} ${shown}`} html={side.html} />
          {sides!.countdown && !shown && <Countdown key={card.id} />}
        </section>
        {audioNote && <p class="ask" role="status">{audioNote}</p>}
        <footer>
          <div class="row tools">
            {hasSound && <button class="quiet" onClick={replay}><Icon name="sound" />Replay</button>}
            {menu ? <><button class="quiet" onClick={() => setEditing(true)}><Icon name="edit" />Edit</button><button class="quiet" onClick={suspend}><Icon name="pause" />Suspend</button><button class="quiet" aria-label="Close" onClick={() => setMenu(false)}><Icon name="close" /></button></>
              : <button class="quiet" onClick={() => setMenu(true)}><Icon name="more" />More</button>}
          </div>
          {shown ? <div class="rate">{BUTTONS.map(([r, name]) => (
            <button key={r} class={`rate-${r}`} disabled={!!session!.failed} onClick={() => rate(r)}><small>{waitLabel(session!.options![r].interval)}</small><span>{name} <kbd>{r}</kbd></span></button>))}</div>
            : <button class="wide" onClick={show}>Show answer <kbd>Space</kbd></button>}
        </footer>
      </>}
    </main>
  )
}

/** A card's side as a short line of text. */
export const plain = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent!.trim().slice(0, 120)

export function Suspended({ onBack }: { onBack: () => void }) {
  const [cards, setCards] = useState<Card[] | null>(null)
  const [error, setError] = useState('')
  const run = (f: () => Promise<void>) => { setError(''); f().catch((e) => setError((e as Error).message)) }
  const load = async () => setCards(await rpc<Card[]>('suspended_cards'))
  useEffect(() => run(load), [])
  return (
    <main>
      <header class="bar"><button class="quiet" onClick={onBack}><Icon name="back" />Decks</button><h1>Suspended</h1><span /></header>
      {error && <p class="error" role="alert">{error}</p>}
      {!cards && !error && <p class="muted">Loading…</p>}
      {cards?.length === 0 && <p class="muted">No suspended cards.</p>}
      {cards?.map((c) => (
        <div class="row line" key={c.id}><span>{plain(face(c).front.html) || '(no text)'}<br /><small>{c.deck.split('::').at(-1)}</small></span>
          <button class="quiet" onClick={() => run(async () => { await rpc('set_suspended', { p_card: c.id, p_suspended: false }); await load() })}>Unsuspend</button></div>
      ))}
    </main>
  )
}
