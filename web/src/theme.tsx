// Light or dark. Follows the device until the switch is flipped away from it, and again once
// it's flipped back. Kept on this device only. index.html does the same first step before the
// page is drawn, so it never flashes the wrong colours.
import { useEffect, useState } from 'preact/hooks'
import { Icon } from './icons'

const KEY = 'flashcards-theme'
const device = matchMedia('(prefers-color-scheme: dark)')
let chosen: string | null = null
try { chosen = localStorage.getItem(KEY) } catch { /* follow the device */ }

const isDark = () => (chosen === 'light' || chosen === 'dark' ? chosen === 'dark' : device.matches)
function apply() {
  const root = document.documentElement
  root.dataset.theme = isDark() ? 'dark' : 'light'
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim())
}
apply()
device.addEventListener('change', apply)
addEventListener('load', apply) // the bar colour needs the styles, which may arrive later

export function ThemeSwitch() {
  const [dark, setDark] = useState(isDark)
  useEffect(() => {
    const follow = () => setDark(isDark())
    device.addEventListener('change', follow)
    return () => device.removeEventListener('change', follow)
  }, [])
  function flip() {
    const next = !isDark()
    chosen = next === device.matches ? null : next ? 'dark' : 'light'
    apply()
    setDark(next)
    try { if (chosen) localStorage.setItem(KEY, chosen); else localStorage.removeItem(KEY) } catch { /* lasts until the page closes */ }
  }
  return <button type="button" class="flip" role="switch" aria-checked={dark} aria-label="Dark mode" onClick={flip}><span><Icon name={dark ? 'moon' : 'sun'} /></span></button>
}
