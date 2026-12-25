// Light, dark, or whatever the device uses. Kept on this device only. index.html does the
// same first step before the page is drawn, so it never flashes the wrong colours.
export const THEMES = [['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']] as const
export type Theme = (typeof THEMES)[number][0]

const KEY = 'flashcards-theme'
const device = matchMedia('(prefers-color-scheme: dark)')
let chosen: Theme = 'auto'
try { const saved = localStorage.getItem(KEY); if (saved === 'light' || saved === 'dark') chosen = saved } catch { /* follow the device */ }

function apply() {
  const root = document.documentElement
  root.dataset.theme = chosen === 'auto' ? (device.matches ? 'dark' : 'light') : chosen
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim())
}
apply()
device.addEventListener('change', apply)
addEventListener('load', apply) // the bar colour needs the styles, which may arrive later

export const theme = () => chosen
export function setTheme(t: Theme) {
  chosen = t
  apply()
  try { if (t === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, t) } catch { /* lasts until the page closes */ }
}
