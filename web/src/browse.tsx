import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { BulkBar, Notice, type Done } from './bulk'
import { rpc, studyToday } from './db'
import { DeckSettings } from './deck-settings'
import { DeckList } from './decks'
import { count, dueLabel } from './format'
import { Icon } from './icons'
import { listed, NO_LIMIT, type DeckRow } from './study'
import { TagList, type Tag } from './tags'
import { ThemeSwitch } from './theme'
import { Word } from './word'

type Hit = {
  note_id: number; front: string; meaning: string; tags: string[]; cards: number; decks: number[]
  missed: number; suspended: number; new: number; learning: number; due: string | null
}
type Page = { total: number; cards: number; rows: Hit[]; ids?: number[] }
const STATES = [['', 'Any state'], ['due', 'Due'], ['new', 'New'], ['learning', 'Learning'], ['weak', 'Weak'], ['suspended', 'Suspended'], ['duplicates', 'Duplicates']] as const
const SORTS = [['name', 'A to Z'], ['due', 'Next due'], ['missed', 'Most missed']] as const
const PAGE = 100
const message = (e: unknown) => (e as Error).message

function about(h: Hit, decks: DeckRow[], today: string): string {
  const deck = h.decks.length > 1 ? count(h.decks.length, 'deck') : decks.find((d) => d.deck_id === h.decks[0])?.label
  const state = h.suspended === h.cards ? 'Suspended' : h.learning ? 'Learning' : h.due ? dueLabel(h.due, today) : 'New'
  return [deck, state, h.missed > 0 && `missed ${count(h.missed, 'time')}`, ...h.tags.map((t) => '#' + t)].filter(Boolean).join(' · ')
}

/** `place` is a deck's id, 'all', 'tags' for the list of tags, or '' for the deck tree; `note` is the word that's open. */
export function Browse({ load, place, note }: { load: () => Promise<DeckRow[]>; place: string; note: number | null }) {
  const [decks, setDecks] = useState<DeckRow[] | null>(null)
  const [tags, setTags] = useState<Tag[]>([])
  const [today, setToday] = useState('')
  const [search, setSearch] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const [state, setState] = useState('')
  const [sort, setSort] = useState('')
  const [page, setPage] = useState<Page | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [setting, setSetting] = useState('') // the deck whose settings are open
  const [picked, setPicked] = useState<number[] | null>(null) // the chosen words, or null when not selecting
  const [done, setDone] = useState<Done | null>(null)
  const [version, setVersion] = useState(0) // goes up when an open word may have changed
  const latest = useRef(0), typed = useRef(''), left = useRef(0)

  const filtered = !!search.trim() || tag !== null || !!state
  const tagging = place === 'tags', listing = !tagging && (!!place || filtered)
  const deck = decks?.find((d) => String(d.deck_id) === place)

  async function start() {
    setError('')
    try {
      const [d, t, day] = await Promise.all([load(), rpc<Tag[]>('tag_list'), studyToday()])
      setDecks(d); setTags(t); setToday(day)
    } catch (e) { setError(message(e)) }
  }
  useEffect(() => { void start() }, [])
  useEffect(() => setSetting(''), [place])

  const reload = async () => { try { setDecks(await load()) } catch (e) { setError(message(e)) } }
  const args = { p_today: today, p_search: search, p_deck: +place || null, p_tag: tag, p_state: state || null, p_sort: sort || null }
  /** Fetch from the top, or the next page after what's shown. */
  async function find(more = false, size = PAGE) {
    const mine = ++latest.current, from = more ? page!.rows.length : 0
    setBusy(true); setError('')
    try {
      const got = await rpc<Page>('browse', { ...args, p_limit: size, p_offset: from })
      if (mine === latest.current) setPage(more ? { ...got, rows: [...page!.rows, ...got.rows] } : got)
    } catch (e) { if (mine === latest.current) setError(message(e)) }
    if (mine === latest.current) setBusy(false)
  }
  useEffect(() => {
    if (!listing || !today) { latest.current++; setPage(null); setBusy(false); return }
    const wait = typed.current === search ? 0 : 250 // while typing, wait for a pause
    typed.current = search
    setBusy(true)
    const t = setTimeout(() => find(), wait)
    return () => clearTimeout(t)
  }, [search, tag, state, sort, place, today, listing])

  // Never act on words that are no longer in view: a different list starts a new choice.
  useEffect(() => setPicked((p) => p && []), [search, tag, state, place])
  useEffect(() => { if (!listing) setPicked(null) }, [listing])
  const toggle = (id: number) => setPicked((p) => (p!.includes(id) ? p!.filter((x) => x !== id) : [...p!, id]))
  async function pickAll() {
    const mine = latest.current
    setBusy(true); setError('')
    try { const { ids } = await rpc<Page>('browse', { ...args, p_limit: 0, p_ids: true }); if (mine === latest.current) setPicked(ids!) } catch (e) { setError(message(e)) }
    if (mine === latest.current) setBusy(false)
  }
  async function reloadTags() {
    try {
      const all = await rpc<Tag[]>('tag_list')
      setTags(all); setTag((t) => (t && !all.some((x) => x.tag === t) ? null : t)) // the chosen tag may be gone
    } catch { /* the old list will do */ }
  }
  const refresh = () => Promise.all([reload(), listing && find(false, Math.max(PAGE, page?.rows.length ?? 0)), reloadTags()])
  async function changed(d: Done) {
    setDone(d); setPicked((p) => p && []); setVersion((v) => v + 1)
    await refresh()
  }

  useLayoutEffect(() => scrollTo(0, 0), [place])
  // On a phone the word covers the list, so come back to the same spot in it.
  useLayoutEffect(() => {
    if (matchMedia('(min-width: 900px)').matches) return
    scrollTo(0, note ? 0 : left.current)
  }, [note])

  const clear = () => { setSearch(''); setTag(null); setState('') }
  const chosen = new Set(picked)
  const here = `#browse/${place || 'all'}`
  function leave(e: MouseEvent) {
    if (document.querySelector('.editor[data-changed]') && !confirm('Leave without saving your changes?')) return e.preventDefault()
    left.current = scrollY
  }
  const active = decks?.filter(listed) ?? [], archived = decks?.filter((d) => d.archived && (d.total > 0 || d.made_here)) ?? []
  const info = (d: DeckRow) => {
    const limits = [d.new_limit! < NO_LIMIT && `${d.new_limit} new`, d.review_limit != null && count(d.review_limit, 'review')].filter(Boolean)
    const from = d.name.split('::').slice(0, -1), moved = d.archived && from.length > 0 && !archived.some((p) => p.name === from.join('::'))
    return <span class="waiting muted"><span>{d.total ? count(d.total, 'card') : 'No cards yet'}</span>
      {!d.archived && limits.length > 0 && <span>{limits.join(' and ')} a day</span>}{moved && <span>from {from.join(' › ')}</span>}</span>
  }
  return (
    <main class={`browse${listing ? ' listing' : ''}${note ? ' reading' : ''}`}>
      <div class="finder">
        {place ? <header class="bar"><a class="button-quiet" href="#browse" onClick={leave}><Icon name="back" />Decks</a><h1>{deck?.label ?? (tagging ? 'Tags' : place === 'all' ? 'All words' : '')}</h1>
          {deck ? <button class="quiet" aria-expanded={setting === place} onClick={() => setSetting(setting === place ? '' : place)}><Icon name="settings" />Settings</button> : <span />}</header>
          : <header class="today"><ThemeSwitch /><h1>Browse</h1></header>}
        {deck && decks && setting === place && <DeckSettings key={place} deck={deck} decks={decks} onChange={reload} onGone={async () => { await reload(); location.hash = '#browse' }} />}
        {tagging ? decks && <TagList tags={tags} onDone={changed} onShow={(t) => { clear(); setTag(t); location.hash = '#browse/all' }} /> : <>
        <label class="search"><Icon name="search" /><input type="search" value={search} placeholder={deck ? `Search ${deck.label}` : 'Search all words'} aria-label={deck ? `Search ${deck.label}` : 'Search all words'}
          autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck={false} enterkeyhint="search" onInput={(e) => setSearch(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} /></label>
        <div class="pair narrow">
          {listing && <select aria-label="Deck" value={deck ? place : 'all'} onChange={(e) => { location.hash = `#browse/${e.currentTarget.value}` }}><option value="all">All decks</option>
            {[...active, ...archived].map((d) => <option key={d.deck_id} value={String(d.deck_id)}>{'\u2003'.repeat(d.depth)}{d.label}</option>)}</select>}
          <select aria-label="State" value={state} onChange={(e) => setState(e.currentTarget.value)}>{STATES.map(([v, name]) => <option key={v} value={v}>{name}</option>)}</select>
          <select aria-label="Tag" value={tag === null ? 'any' : `=${tag}`} onChange={(e) => { const v = e.currentTarget.value; setTag(v === 'any' ? null : v.slice(1)) }}>
            <option value="any">Any tag</option><option value="=">No tags</option>{tags.map((t) => <option key={t.tag} value={`=${t.tag}`}>{t.tag} ({t.words.toLocaleString()})</option>)}</select>
          {listing && <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.currentTarget.value)}><option value="">{search.trim() ? 'Best match' : state === 'duplicates' ? 'Side by side' : 'Newest first'}</option>
            {SORTS.map(([v, name]) => <option key={v} value={v}>{name}</option>)}</select>}
        </div></>}
        {error && <p class="error" role="alert">{error} <button class="quiet" onClick={() => (today && listing ? find() : start())}>Try again</button></p>}
        {!error && (!decks || (listing && !page)) && <p class="muted">Loading…</p>}
        {!listing && !tagging && decks && <>
          <a class="everything" href="#browse/all">All words<Icon name="open" /></a>
          <a class="everything" href="#browse/tags">Tags<Icon name="open" /></a>
          <DeckList decks={active} href={(d) => `#browse/${d.deck_id}`} info={info} />
          {archived.length > 0 && <><h2>Archived</h2><DeckList decks={archived} href={(d) => `#browse/${d.deck_id}`} info={info} /></>}
        </>}
        {listing && page && <div class={busy ? 'stale' : ''} aria-busy={busy}>
          <p class="muted found" role="status">{page.total ? count(page.total, 'word') + (page.cards !== page.total ? `, ${count(page.cards, 'card')}` : '') : state === 'duplicates' && !search.trim() && tag === null ? 'No duplicates here.' : filtered ? 'Nothing matches.' : 'No words here yet.'}
            {filtered && <button class="quiet" onClick={clear}>Clear search and filters</button>}</p>
          {page.total > 0 && <div class="choose">{picked ? <><strong role="status">{picked.length.toLocaleString()} selected</strong>
            {picked.length < page.total ? <button class="quiet" disabled={busy} onClick={pickAll}>Select all {page.total.toLocaleString()}</button> : <button class="quiet" onClick={() => setPicked([])}>Select none</button>}
            <button class="quiet" onClick={() => setPicked(null)}>Done</button></> : <button class="quiet" onClick={() => setPicked([])}><Icon name="check" />Select</button>}</div>}
          {page.rows.length > 0 && <ul class="hits">{page.rows.map((h) => (
            <li key={h.note_id}>{picked ? <label class="hit"><input type="checkbox" checked={chosen.has(h.note_id)} onChange={() => toggle(h.note_id)} /><span>
              <span class="name">{h.front || '(no text)'}</span>{h.meaning && <span class="meaning">{h.meaning}</span>}<small>{about(h, decks ?? [], today)}</small></span></label> : <a href={`${here}/${h.note_id}`} aria-current={h.note_id === note ? 'true' : undefined} onClick={leave}>
              <span class="name">{h.front || '(no text)'}</span>{h.meaning && <span class="meaning">{h.meaning}</span>}<small>{about(h, decks ?? [], today)}</small></a>}</li>))}</ul>}
          {page.rows.length < page.total && <button class="quiet more" disabled={busy} onClick={() => find(true)}>Show more</button>}
        </div>}
      </div>
      {listing && (note && today ? <Word key={`${note} ${version}`} id={note} today={today} known={tags.map((t) => t.tag)} back={here}
        onChange={refresh} />
        : <p class="word-page muted empty">Choose a word to see it here.</p>)}
      {picked && !note && <BulkBar ids={picked} deck={deck ?? null} decks={decks ?? []} known={tags.map((t) => t.tag)} today={today} onDone={changed} />}
      {done && <Notice key={done.undo ?? done.text} done={done} onUndone={changed} onClose={() => setDone(null)} />}
    </main>
  )
}
