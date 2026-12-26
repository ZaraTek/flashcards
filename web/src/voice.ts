// Speech to text, done by the browser. Not every browser has it, and an iPhone may refuse it to a page
// opened from the Home Screen, so there's always the microphone on the keyboard instead.
type Heard = { results: ArrayLike<ArrayLike<{ transcript: string }>> }
type Recognizer = {
  lang: string; interimResults: boolean; start(): void; stop(): void; abort(): void
  onresult: ((e: Heard) => void) | null; onerror: ((e: { error: string }) => void) | null; onend: (() => void) | null
}
const KEYBOARD = "Speaking isn't available here. Tap the Word box and use the microphone on your keyboard instead."
const PROBLEMS: Record<string, string> = {
  'not-allowed': "The microphone is blocked. Allow it for this page in your browser's settings, or use the microphone on your keyboard.",
  'service-not-allowed': KEYBOARD,
  'language-not-supported': "This browser can't listen in that language. Use the microphone on your keyboard instead.",
  'audio-capture': 'No microphone was found.',
  network: "Couldn't reach the browser's speech service. Check your connection.",
}

/** Listens until a pause or stop(). Then calls done once, with the words, or with a problem to show. Nothing follows cancel(). */
export function listen(lang: string, onText: (text: string) => void, done: (text: string, problem?: string) => void) {
  let text = '', problem: string | undefined, over = false
  const finish = () => {
    if (over) return
    over = true
    done(text, problem ?? (text ? undefined : "Didn't hear anything. Try again."))
  }
  const w = window as unknown as Record<string, (new () => Recognizer) | undefined>
  const Speech = w.SpeechRecognition ?? w.webkitSpeechRecognition
  let r: Recognizer | undefined
  try {
    if (!Speech) throw new Error('missing')
    r = new Speech()
    r.lang = lang
    r.interimResults = true
    // Safari doesn't always mark a result as final, so the latest one counts, whatever it says.
    r.onresult = (e) => {
      if (over) return
      text = Array.from(e.results, (x) => x[0].transcript.trim()).join(' ').trim()
      onText(text)
    }
    r.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') problem = PROBLEMS[e.error] ?? "Couldn't listen. Try again."; finish() }
    r.onend = finish
    r.start()
  } catch { problem = KEYBOARD; finish() }
  return {
    // Some browsers never say they've ended, so don't wait for long.
    stop() { r?.stop(); setTimeout(() => { if (!over) { r?.abort(); finish() } }, 1500) },
    cancel() { over = true; r?.abort() },
  }
}
