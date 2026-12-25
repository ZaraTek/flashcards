import { useEffect, useState } from 'preact/hooks'
import { ai, db, rpc } from './db'
import { Icon } from './icons'

const SERVICES = { anthropic: 'Claude (Anthropic)', openai: 'OpenAI', gemini: 'Google Gemini', openrouter: 'OpenRouter (many models)', custom: 'Another service' }
type Provider = keyof typeof SERVICES
type Saved = { provider: Provider; base_url: string | null; model: string | null; key_hint: string | null; has_key: boolean }

/** Most keys show which service they're from. */
const recognise = (key: string): Provider | null =>
  key.startsWith('sk-ant-') ? 'anthropic' : key.startsWith('sk-or-') ? 'openrouter' : key.startsWith('AIza') ? 'gemini' : key.startsWith('sk-proj-') ? 'openai' : null

export function AiSettings({ onBack }: { onBack: () => void }) {
  const [saved, setSaved] = useState<Saved | null>(null)
  const [ready, setReady] = useState(false)
  const [provider, setProvider] = useState<Provider>('anthropic')
  const [address, setAddress] = useState('')
  const [key, setKey] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [sample, setSample] = useState<Record<string, string> | null>(null)

  async function run(what: string, f: () => Promise<void>) {
    setBusy(what); setError('')
    try { await f() } catch (e) { setError((e as Error).message) }
    setBusy('')
  }
  async function load() {
    const { data, error } = await db.from('ai_settings').select('provider,base_url,model,key_hint,has_key').maybeSingle()
    if (error) throw new Error(/ai_settings/.test(error.message) ? 'Run database/update.sql in Supabase first, then reload this page.' : error.message)
    const s = data as Saved | null
    setSaved(s); setReady(true)
    if (s) { setProvider(s.provider); setAddress(s.base_url ?? ''); setModel(s.model ?? '') }
    return s
  }
  async function listModels(s: Saved) {
    const { models } = await ai<{ models: string[] }>({ action: 'models' })
    setModels(models)
    // A good default where we know one; otherwise the choice is yours.
    if (!s.model && s.provider === 'anthropic' && models.includes('claude-haiku-5-5')) await pick('claude-haiku-5-5', s)
  }
  useEffect(() => { run('load', async () => { const s = await load(); if (s?.has_key) await listModels(s) }) }, [])

  const same = saved?.provider === provider && (saved.base_url ?? '') === address.trim()
  function saveKey(e: SubmitEvent) {
    e.preventDefault()
    run('key', async () => {
      setSample(null); setModels([])
      await rpc('save_ai', { p_provider: provider, p_base_url: provider === 'custom' ? address.trim() : null, p_model: same ? model : '', p_key: key.trim() })
      setKey('')
      const s = await load()
      if (s?.has_key) await listModels(s)
    })
  }
  async function pick(name: string, s = saved!) {
    await rpc('save_ai', { p_provider: s.provider, p_base_url: s.base_url, p_model: name.trim() })
    setModel(name.trim()); setSaved({ ...s, model: name.trim() }); setSample(null)
  }
  const plain = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent

  return (
    <main>
      <header class="bar"><button class="quiet" onClick={onBack}><Icon name="back" />Decks</button><h1>AI settings</h1><span /></header>
      <p class="muted">Use a key from any AI service you like. It's kept in your database, where only your server function can read it, and it's never shown again here.</p>
      {error && <p class="error" role="alert">{error}</p>}
      {!ready && busy && <p class="muted">Loading…</p>}
      {ready && <form class="form" onSubmit={saveKey}>
        <label>API key<input type="password" autocomplete="off" autocapitalize="off" spellcheck={false} value={key} required
          placeholder={saved?.has_key && same ? `Saved${saved.key_hint ? `, ends in ${saved.key_hint}` : ''}` : 'Paste your key'}
          onInput={(e) => { const k = e.currentTarget.value; setKey(k); const p = recognise(k.trim()); if (p) setProvider(p) }} /></label>
        <label>Service<select value={provider} onChange={(e) => setProvider(e.currentTarget.value as Provider)}>
          {Object.entries(SERVICES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        {provider === 'custom' && <label>Address (OpenAI-style API)<input type="url" pattern="https://.*" required placeholder="https://example.com/v1" value={address} onInput={(e) => setAddress(e.currentTarget.value)} /></label>}
        <button disabled={!!busy || !key.trim()}>{busy === 'key' ? 'Checking the key…' : saved?.has_key ? 'Replace key' : 'Save key'}</button>
      </form>}
      {saved?.has_key && same && <div class="form">
        <label>Model<input list="models" value={model} autocapitalize="off" autocomplete="off" spellcheck={false} disabled={!!busy}
          placeholder={busy ? 'Loading models…' : 'Choose or type a model'} onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => { const m = e.currentTarget.value; if (m.trim() !== saved.model) run('model', () => pick(m)) }} /></label>
        <datalist id="models">{models.map((m) => <option key={m} value={m} />)}</datalist>
        <p><small>{models.length ? `${models.length.toLocaleString()} models available with this key. ` : ''}A small, inexpensive one is enough for writing cards.</small></p>
        <p class="row"><button disabled={!!busy || !saved.model} onClick={() => run('test', async () => setSample((await ai<{ fields: Record<string, string> }>({ action: 'test' })).fields))}>
          {busy === 'test' ? 'Writing…' : 'Write a sample'}</button>
          <button class="quiet" disabled={!!busy} onClick={() => run('remove', async () => {
            const { error } = await db.from('ai_settings').delete().eq('provider', saved.provider)
            if (error) throw new Error(error.message)
            setSaved(null); setModel(''); setModels([]); setSample(null)
          })}>Remove key</button></p>
        {sample && <div class="added"><p class="word">serendipity</p>{Object.entries(sample).map(([f, text]) => <p key={f}><small>{f}</small><br />{plain(text)}</p>)}</div>}
      </div>}
    </main>
  )
}
