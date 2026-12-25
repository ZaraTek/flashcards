// Private audio and images: fetched with the login, kept in memory, and got ready ahead of time.
import { db } from './db'

const KEEP = 80
const files = new Map<string, Promise<string | null>>()

async function load(names: string[]): Promise<Map<string, string | null>> {
  const { data, error } = await db.rpc('media_paths', { p_names: names })
  if (error) throw new Error(error.message)
  const paths = new Map((data as { filename: string; path: string }[]).map((m) => [m.filename, m.path]))
  return new Map(await Promise.all(names.map(async (name): Promise<[string, string | null]> => {
    const path = paths.get(name)
    if (!path) return [name, null] // not in the collection
    const file = await db.storage.from('flashcards-media').download(path)
    if (file.error) throw new Error(file.error.message)
    return [name, URL.createObjectURL(file.data)]
  })))
}

export function prepare(names: string[]) {
  const want = [...new Set(names)].filter((n) => !files.has(n))
  if (!want.length) return
  const all = load(want)
  for (const n of want) {
    const file = all.then((m) => m.get(n) ?? null)
    files.set(n, file)
    file.catch(() => files.delete(n)) // so the next request tries again
  }
  for (const [n, f] of files) {
    if (files.size <= KEEP) break
    if (names.includes(n)) continue
    files.delete(n)
    f.then((url) => url && URL.revokeObjectURL(url), () => {})
  }
}
export function mediaUrl(name: string): Promise<string | null> {
  prepare([name])
  return files.get(name)!
}

// One player for everything: iPhones only let an element play by itself once a tap has started it.
const player = new Audio()
let turn = 0
const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA=='
export function unlockAudio() {
  player.src = SILENCE
  player.play().catch(() => {})
}
export function stopAudio() { turn++; player.pause() }

/** Play sounds one after another. Resolves to an error message, or null. */
export async function playAll(names: string[]): Promise<string | null> {
  const mine = ++turn
  player.pause()
  for (const name of names) {
    let url: string | null
    try { url = await mediaUrl(name) } catch { return mine === turn ? "Couldn't load the audio." : null }
    if (mine !== turn) return null
    if (!url) return 'This audio file is missing.'
    player.src = url
    try { await player.play() } catch (e) {
      if (mine !== turn) return null
      return (e as Error).name === 'NotAllowedError' ? 'Tap Replay to hear the audio.' : "Couldn't play the audio."
    }
    await new Promise<void>((done) => { player.onended = player.onpause = player.onerror = () => done() })
    if (mine !== turn) return null
  }
  return null
}
