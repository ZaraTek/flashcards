// Turns a note and its Anki card design into safe HTML plus a list of sounds.
// Scripts in Anki designs never run; the one deck that relied on them has its
// designs redrawn below.
import type { Card } from './session.ts'

export type Side = { html: string; sounds: string[] }
/** `sentences` are recordings on the back that wait for a button; `sounds` play by themselves. */
export type Face = { front: Side; back: Side; sentences: string[]; countdown: boolean }

const word = '<p class="word">{{Turkish Word}}{{#Etymology}} <small class="ety ety-{{Etymology}}">[{{Etymology}}.]</small>{{/Etymology}}</p>'
const extras = (third: string) => `
  {{#Notes}}<details><summary>Notes</summary>{{Notes}}</details>{{/Notes}}
  {{#First Exs}}<details><summary>Examples</summary><p>{{First Exs}}{{Audio 1}}</p><p>{{Second Exs}}{{Audio 2}}</p></details>{{/First Exs}}
  {{#First Tra}}<details><summary>Translations</summary><p>{{First Tra}}</p><p>{{Second Tra}}</p>${third}</details>{{/First Tra}}`
const dictionary = '<details><summary>Dictionary</summary><p class="lookup">{{First Exs}} {{Second Exs}} {{Third Exs}}</p></details>'
const TURKISH = [
  { front: word, back: `{{FrontSide}}{{#IPA}}<p class="ipa">/{{IPA}}/</p>{{/IPA}}<hr>{{Audio}}
      <p><span class="pos">{{Part of Speech}}.</span> <span class="meaning">{{Meaning}}</span></p>${extras('')}` },
  { front: '<p>{{#Tags}}<span class="pos">{{Tags}}.</span> {{/Tags}}<span class="meaning">{{Meaning}}</span></p>',
    back: `<p><span class="pos">{{Part of Speech}}.</span> <span class="meaning">{{Meaning}}</span></p><hr>{{Audio}}
      ${word}{{#IPA}}<p class="ipa">/{{IPA}}/</p>{{/IPA}}${extras('<p>{{Third Tra}}</p>')}` },
  { front: '<p class="ask">Think of possible English translations for:</p><div class="box"><p>{{First Exs}}</p><p>{{Second Exs}}</p></div>{{Audio 1}}{{Audio 2}}',
    back: `{{FrontSide}}<hr><p>{{First Tra}}</p><p>{{Second Tra}}</p><p>{{Third Tra}}</p>
      <p class="ask">If you got the overall answer right, choose Good or Easy.</p>${dictionary}` },
  { front: '<p class="ask">Think of possible Turkish translations for:</p><div class="box"><p>{{First Tra}}</p><p>{{Second Tra}}</p><p>{{Third Tra}}</p></div>',
    back: `{{FrontSide}}<hr><p>{{First Exs}}{{Audio 1}}</p><p>{{Second Exs}}{{Audio 2}}</p>
      <p class="ask">If you got most of it right, choose Good or Easy.</p>${dictionary}` },
]

function fill(design: string, values: Record<string, string>): string {
  // Sections first, inside out: {{#Field}} shows if filled in, {{^Field}} if empty.
  const section = /\{\{([#^])([^{}]+)\}\}((?:(?!\{\{[#^])[\s\S])*?)\{\{\/\2\}\}/
  for (let m; (m = section.exec(design));) {
    const filled = !!(values[m[2].trim()] ?? '').replace(/<br\s*\/?>|&nbsp;|\s/g, '')
    design = design.slice(0, m.index) + (filled === (m[1] === '#') ? m[3] : '') + design.slice(m.index + m[0].length)
  }
  return design.replace(/\{\{([^{}]+)\}\}/g, (_, tag: string) => {
    const parts = tag.trim().split(':'), value = values[parts.at(-1)!.trim()] ?? ''
    if (parts.length > 1 && parts[0] === 'text') return value.replace(/<[^>]*>/g, ' ')
    if (parts.length > 1 && parts[0] === 'hint') return value && `<details><summary>${parts.at(-1)}</summary>${value}</details>`
    return value
  })
}

function takeSounds(html: string): Side {
  const sounds: string[] = []
  return { html: html.replace(/\[sound:([^\]]+)\]/g, (_, f: string) => { sounds.push(decode(f)); return '' }), sounds }
}
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')

export function face(card: Pick<Card, 'fields' | 'tags' | 'deck' | 'note_type' | 'template' | 'template_ord'>): Face {
  const own = card.note_type === 'Turkish Vocabulary' && 'First Exs' in card.fields ? TURKISH[card.template_ord] : undefined
  const design = own ?? card.template
  const values = { ...card.fields, Tags: card.tags.join(' '), Deck: card.deck, Subdeck: card.deck.split('::').at(-1)!,
    Type: card.note_type, Card: card.template?.name ?? '' }
  const front = takeSounds(fill(design.front, values))
  const back = takeSounds(fill(design.back, { ...values, FrontSide: front.html }))
  const spoken = own ? takeSounds((card.fields['Audio 1'] ?? '') + (card.fields['Audio 2'] ?? '')).sounds : []
  const sentences = back.sounds.filter((s) => spoken.includes(s))
  back.sounds = back.sounds.filter((s) => !spoken.includes(s))
  return { front, back, sentences, countdown: !!own && card.template_ord >= 2 }
}

/** For the edit form: line breaks as real lines, unless the field already mixes both. */
export const toText = (html: string) => (html.includes('\n') ? html : html.replace(/<br\s*\/?>/g, '\n'))
export const toHtml = (text: string, original: string) => (original.includes('\n') ? text : text.replace(/\r?\n/g, '<br>'))
