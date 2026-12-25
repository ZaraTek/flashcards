import type { ComponentChildren } from 'preact'
import { useState } from 'preact/hooks'
import { Icon } from './icons'
import { deckGroups, type DeckRow } from './study'

const OPEN_KEY = 'flashcards-open-decks'
function savedOpen(): number[] {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]') } catch { return [] }
}

/** The decks, with subdecks folded away. `info` is the line under each name. */
export function DeckList({ decks, href, info, onOpen }: { decks: DeckRow[]; href: (d: DeckRow) => string; info: (d: DeckRow) => ComponentChildren; onOpen?: () => void }) {
  const [open, setOpen] = useState(savedOpen)
  function toggle(id: number) {
    const next = open.includes(id) ? open.filter((x) => x !== id) : [...open, id]
    setOpen(next)
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* only a convenience */ }
  }
  const link = (d: DeckRow) => <a href={href(d)} onClick={onOpen}><span class="name">{d.label}</span>{info(d)}</a>
  return (
    <ul class="decks">
      {deckGroups(decks).map(([top, ...subs]) => (
        <li class="deck" key={top.deck_id}>
          {link(top)}
          {subs.length > 0 && <button class="fold" aria-expanded={open.includes(top.deck_id)} aria-label={`Subdecks of ${top.label}`} onClick={() => toggle(top.deck_id)}>
            {subs.length} {subs.length === 1 ? 'subdeck' : 'subdecks'}<Icon name="open" /></button>}
          {open.includes(top.deck_id) && <ul>{subs.map((d) => (
            <li key={d.deck_id} class={d.depth - top.depth > 1 ? 'deep' : ''} style={{ '--in': d.depth - top.depth - 1 }}>{link(d)}</li>))}</ul>}
        </li>
      ))}
    </ul>
  )
}
