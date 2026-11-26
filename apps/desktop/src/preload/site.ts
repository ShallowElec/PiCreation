/// <reference lib="dom" />
/**
 * The model sites' preload: the one thing PiCreation adds to a site's page, an 安装到 PiCreation button on a model's
 * page. It hands the site nothing: the button lives in a closed shadow root, and pressing it only tells the shell, which
 * asked the kernel itself what the page's address offers.
 */
import { ipcRenderer } from 'electron'
import { siteChannels } from '../shared/site'

const host = document.createElement('div')
const root = host.attachShadow({ mode: 'closed' })
const button = document.createElement('button')
const LABEL = '安装到 PiCreation'
button.textContent = LABEL
// The app's own colours (Starry's star on void), above whatever the site puts in its corner.
const style = document.createElement('style')
style.textContent = `
  :host { all: initial; position: fixed; right: 24px; bottom: 24px; z-index: 2147483647; }
  button {
    font: 600 14px/1 system-ui, sans-serif; padding: 12px 20px; border: 0; border-radius: 999px; cursor: pointer;
    color: oklch(0.18 0.008 64); background: oklch(0.975 0.014 85); box-shadow: 0 14px 36px oklch(0.07 0.008 60 / 0.55);
  }
  button:hover { background: oklch(0.92 0.03 85); }
  button:disabled { max-width: 420px; line-height: 1.4; text-align: left; cursor: default; background: oklch(0.88 0.06 40); }
  button.note { background: oklch(0.975 0.014 85); }
`
root.append(style, button)

// A script of the site can click it too, but only a person's click counts.
button.addEventListener('click', (event) => {
  if (event.isTrusted) ipcRenderer.send(siteChannels.install)
})

// Appended once there is a body, and again whenever the site's own scripts have taken it out.
const place = () => {
  if (!host.isConnected) document.body.append(host)
}
let reset: ReturnType<typeof setTimeout> | undefined
/** Whether the place is up only for a note, as on a capture page, which has no button: it goes again after the note. */
let noteOnly = false
/** What the place says between notes: the button's label, or why the page could not be looked up. */
let resting = LABEL
/** Shows the button, or its place with `text` saying why the page could not be looked up; hides it for no model. */
const show = (shown: boolean, text = LABEL) => {
  clearTimeout(reset)
  noteOnly = false
  resting = text
  button.textContent = text
  button.disabled = text !== LABEL
  button.classList.remove('note')
  // A page found not to be a model's before its body was there cancels the button still waiting for it.
  document.removeEventListener('DOMContentLoaded', place)
  if (!shown) host.remove()
  else if (document.body) place()
  else document.addEventListener('DOMContentLoaded', place, { once: true })
}
ipcRenderer.on(siteChannels.model, (_event, shown: boolean) => show(shown))
ipcRenderer.on(siteChannels.problem, (_event, problem: string) => show(true, problem))

ipcRenderer.on(siteChannels.note, (_event, note: string) => {
  clearTimeout(reset)
  // A capture page has no button: the note of a download handed over shows in its place for a while, in the button's
  // colours since it is no problem, and a second note before the place goes keeps it a note rather than a button.
  if (noteOnly || !host.isConnected) {
    show(true, note)
    noteOnly = true
    button.classList.add('note')
  } else button.textContent = note
  reset = setTimeout(() => (noteOnly ? show(false) : (button.textContent = resting)), 3000)
})
