import { useRef, useState } from 'preact/hooks'
import type { Done } from './bulk'
import { rpc } from './db'
import { count } from './format'
import { Icon } from './icons'

export type Tag = { tag: string; words: number }

/** Every tag, to rename, merge or remove on all its words at once. */
export function TagList({ tags, onShow, onDone }: { tags: Tag[]; onShow: (tag: string) => void; onDone: (d: Done) => Promise<unknown> }) {
  if (!tags.length) return <p class="muted">No tags yet. Open a word in Browse to add one.</p>
  return <ul class="tag-list">{tags.map((t) => <li key={t.tag}><OneTag tag={t} tags={tags} onShow={onShow} onDone={onDone} /></li>)}</ul>
}

function OneTag({ tag: { tag, words }, tags, onShow, onDone }: { tag: Tag; tags: Tag[]; onShow: (tag: string) => void; onDone: (d: Done) => Promise<unknown> }) {
  const [name, setName] = useState(tag)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const again = useRef({ to: '' as string | null, id: '' }) // a retry repeats the same request, so nothing happens twice
  const to = name.trim(), into = to !== tag ? tags.find((t) => t.tag === to) : undefined

  async function change(p_to: string | null, text: (n: number) => string) {
    setBusy(true); setError('')
    if (!again.current.id || again.current.to !== p_to) again.current = { to: p_to, id: crypto.randomUUID() }
    const p_request = again.current.id
    try {
      const n = await rpc<number>('change_tag', { p_request, p_from: tag, p_to })
      again.current.id = ''
      await onDone(n ? { text: text(n), undo: p_request } : { text: 'Nothing needed changing.' })
    } catch (e) { setError(`That didn't go through: ${(e as Error).message}`) }
    setBusy(false)
  }
  return (
    <details name="tag" class="chart drop">
      <summary><span><span class="name">{tag}</span><small>{count(words, 'word')}</small></span><Icon name="open" /></summary>
      <form class="form" onSubmit={(e) => { e.preventDefault(); void change(to, (n) => (into ? `Merged ${tag} into ${to} on ${count(n, 'word')}.` : `Renamed ${tag} to ${to} on ${count(n, 'word')}.`)) }}>
        <label>Name<input value={name} autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck={false} onInput={(e) => setName(e.currentTarget.value)} /></label>
        {into && <p><small>{to} is already on {count(into.words, 'word')}. Merging leaves one tag, {to}, on the words of both.</small></p>}
        {/\s|,/.test(to) && <p><small>A tag can't contain a space or comma.</small></p>}
        {error && <p class="error" role="alert">{error}</p>}
        <button class="second" disabled={busy || !to || to === tag || /\s|,/.test(to)}>{into ? `Merge into ${to}` : 'Rename'}</button>
      </form>
      <div class="buttons ends"><button class="quiet" onClick={() => onShow(tag)}>Show words</button>
        <button class="quiet warn" disabled={busy} onClick={() => change(null, (n) => `Removed ${tag} from ${count(n, 'word')}.`)}>Remove tag</button></div>
    </details>
  )
}
