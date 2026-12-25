import { createClient } from '@supabase/supabase-js'
import { studyDay } from './study'
import type { Api, Card, Queue } from './session'

export const db = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_KEY, {
  db: { schema: 'flashcards' },
  // The project is shared, so keep this login apart from the other app's in the browser.
  auth: { storageKey: 'flashcards-auth' },
})

export async function rpc<T>(name: string, args: object = {}): Promise<T> {
  const { data, error } = await db.rpc(name, args)
  if (error?.code === 'PGRST202') throw new Error('Run database/update.sql in Supabase first, then reload this page.')
  if (error) throw new Error(error.message)
  return data as T
}

/** Today's study day, by the owner's time zone and rollover hour. */
export async function studyToday(): Promise<string> {
  const { data, error } = await db.from('settings').select('timezone,rollover_hour').maybeSingle()
  if (error) throw new Error(error.message)
  return studyDay(new Date(), data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, data?.rollover_hour ?? 4)
}

// Supabase picks a random name unless one is typed in before deploying, so it can be set.
const AI_FUNCTION = import.meta.env.VITE_AI_FUNCTION || 'flashcards-ai'

/** Ask the server function, which is the only place the AI key is used. */
export async function ai<T>(body: object): Promise<T> {
  const { data, error, response } = await db.functions.invoke(AI_FUNCTION, { body })
  if (!error) return data as T
  // A missing function also fails the browser's own check beforehand, which leaves no response to read.
  if (response?.status === 404 || (!response && navigator.onLine)) {
    throw new Error(`Couldn't reach the "${AI_FUNCTION}" function. Check that it's deployed in Supabase under exactly that name.`)
  }
  const why = await response?.json().catch(() => null)
  throw new Error(why?.error ?? why?.message ?? 'Couldn\'t reach the server. Check your connection.')
}

export const reviewApi = (deck: number): Api => ({
  queue: (p_today) => rpc<Queue>('study_queue', { p_deck: deck, p_today }),
  cards: (p_ids) => rpc<Card[]>('review_cards', { p_ids }),
  answer: (p_request, card, p_after, p_review) =>
    rpc('answer_card', { p_request, p_card: card.id, p_reps: card.reps, p_after, p_review }),
  undo: (p_request) => rpc('undo_answer', { p_request }),
  suspend: (p_card, p_suspended) => rpc('set_suspended', { p_card, p_suspended }),
  edit: (p_note, p_fields) => rpc('edit_note', { p_note, p_fields }),
})
