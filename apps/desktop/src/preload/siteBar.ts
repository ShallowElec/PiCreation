/// <reference lib="dom" />
/**
 * The bar above a model site's page: back, forward, reload (stop while loading), the page's address, which takes a
 * typed one, and close, as any browser has. The page it fills is empty: the shell gives it nothing else, and it can
 * only ask the shell, which checks where an address may go, to do one of these.
 */
import { ipcRenderer } from 'electron'
import { siteBarChannels, type SiteBarState, type SiteNavigation } from '../shared/siteBar'

/** The paths of the app's own icons (`renderer/icons.tsx`: ArrowBack, ArrowForward, Again, Close). */
const ICONS: Record<SiteNavigation, string> = {
  back: 'M19 12H5m6-6-6 6 6 6',
  forward: 'M5 12h14m-6-6 6 6-6 6',
  reload: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.5H15',
  stop: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
  close: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
}
const NAMES: Record<SiteNavigation, string> = { back: '后退', forward: '前进', reload: '重新加载', stop: '停止加载', close: '关闭窗口' }

const style = document.createElement('style')
style.textContent = `
  html, body { margin: 0; height: 100%; overflow: hidden; background: #14110e; color: oklch(0.81 0.012 76); }
  body { display: flex; align-items: center; gap: 2px; padding: 0 8px; font: 13px/1 system-ui, sans-serif; user-select: none; }
  button {
    display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 8px;
    background: none; color: inherit; cursor: pointer;
  }
  button:hover:not(:disabled), button:focus-visible { outline: none; background: oklch(0.25 0.008 68); color: oklch(0.96 0.01 80); }
  button:disabled { opacity: 0.38; cursor: default; }
  svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  input {
    flex: 1; min-width: 0; height: 30px; margin: 0 6px; padding: 0 12px; border: 0; border-radius: 999px; outline: none;
    background: oklch(0.212 0.008 66); color: oklch(0.96 0.01 80); font: inherit;
  }
  input:focus { background: oklch(0.25 0.008 68); }
`

function iconButton(action: SiteNavigation): HTMLButtonElement {
  const button = document.createElement('button')
  button.title = NAMES[action]
  button.setAttribute('aria-label', NAMES[action])
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', ICONS[action])
  svg.append(path)
  button.append(svg)
  button.addEventListener('click', () => ipcRenderer.send(siteBarChannels.navigate, button.dataset['action']))
  button.dataset['action'] = action
  return button
}

const back = iconButton('back')
const forward = iconButton('forward')
const reload = iconButton('reload')
const close = iconButton('close')
const address = document.createElement('input')
address.setAttribute('aria-label', '地址')
address.spellcheck = false
back.disabled = forward.disabled = true

/** The page's address, which the field shows unless the person is typing another. */
let at = ''
address.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) ipcRenderer.send(siteBarChannels.navigate, { address: address.value })
  // Gone or given up, the address shows where the page is again, until the page tells where it went.
  if ((event.key === 'Enter' && !event.isComposing) || event.key === 'Escape') address.blur()
})
address.addEventListener('focus', () => address.select())
address.addEventListener('blur', () => (address.value = at))

ipcRenderer.on(siteBarChannels.state, (_event, state: SiteBarState) => {
  at = state.url
  if (document.activeElement !== address) address.value = at
  back.disabled = !state.back
  forward.disabled = !state.forward
  // One button that reloads, or stops a load under way, as in a browser.
  const action: SiteNavigation = state.loading ? 'stop' : 'reload'
  reload.dataset['action'] = action
  reload.title = NAMES[action]
  reload.setAttribute('aria-label', NAMES[action])
  reload.querySelector('path')?.setAttribute('d', ICONS[action])
})
ipcRenderer.on(siteBarChannels.address, () => address.focus())

document.addEventListener('DOMContentLoaded', () => {
  document.head.append(style)
  document.body.append(back, forward, reload, address, close)
})
