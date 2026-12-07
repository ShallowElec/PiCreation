/// <reference lib="dom" />
/**
 * The model sites' preload: the one thing PiCreation adds to a site's page, an 安装到 PiCreation button on a model's
 * page and the menu it opens. It hands the site nothing: both live in a closed shadow root, pressing them only tells the
 * shell, which asked the kernel itself what the page's address offers, and the menu's items are ids the shell checks.
 * The menu is drawn here, in the app's colours and inside the page, rather than as a native menu, which is light and
 * can open past the window's edge.
 */
import { ipcRenderer } from 'electron'
import { siteChannels, type SiteMenu, type SiteNote } from '../shared/site'

const host = document.createElement('div')
const root = host.attachShadow({ mode: 'closed' })
const button = document.createElement('button')
const menu = document.createElement('div')
menu.setAttribute('role', 'menu')
menu.hidden = true
const LABEL = '安装到 PiCreation'
button.textContent = LABEL
// The app's own colours (Starry's star on void), above whatever the site puts in its corner.
const style = document.createElement('style')
style.textContent = `
  :host { all: initial; position: fixed; right: 24px; bottom: 24px; z-index: 2147483647; font: 14px/1.4 system-ui, sans-serif; }
  button.install {
    font: 600 14px/1 system-ui, sans-serif; padding: 12px 20px; border: 0; border-radius: 999px; cursor: pointer;
    color: oklch(0.18 0.008 64); background: oklch(0.975 0.014 85); box-shadow: 0 14px 36px oklch(0.07 0.008 60 / 0.55);
  }
  button.install:hover { background: oklch(0.92 0.03 85); }
  button.install:disabled { max-width: 420px; line-height: 1.4; text-align: left; cursor: default; background: oklch(0.88 0.06 40); }
  button.install.busy, button.install.done { background: oklch(0.975 0.014 85); }
  button.install.done::before { content: '✓  '; color: oklch(0.55 0.1 165); }
  [role='menu'] {
    position: absolute; right: 0; bottom: calc(100% + 10px); box-sizing: border-box;
    width: min(560px, calc(100vw - 48px)); max-height: calc(100vh - 110px); overflow: auto; padding: 8px;
    border-radius: 14px; background: oklch(0.18 0.008 64); color: oklch(0.81 0.012 76);
    box-shadow: 0 14px 36px oklch(0.07 0.008 60 / 0.55);
  }
  [role='menu'][hidden] { display: none; }
  .title { padding: 8px 10px 4px; color: oklch(0.96 0.01 80); font-weight: 600; overflow-wrap: anywhere; }
  .heading { padding: 10px 10px 4px; color: oklch(0.54 0.012 70); font-size: 12px; }
  [role='menuitem'] {
    display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 10px; border: 0; border-radius: 8px;
    background: none; color: inherit; font: inherit; text-align: left; cursor: pointer;
  }
  [role='menuitem']:hover, [role='menuitem']:focus-visible { outline: none; background: oklch(0.25 0.008 68); color: oklch(0.96 0.01 80); }
  .label { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .chip { flex: none; padding: 2px 8px; border-radius: 999px; background: oklch(0.25 0.008 68); color: oklch(0.69 0.013 72); font-size: 12px; }
  .chip.have { background: oklch(0.25 0.022 165); color: oklch(0.82 0.05 165); }
`
button.className = 'install'
root.append(style, menu, button)

const closeMenu = () => {
  menu.hidden = true
  menu.replaceChildren()
}

/** Lists what the page offers under its headings; an item picked tells the shell its id and closes the menu. */
function openMenu({ title, sections }: SiteMenu): void {
  const titled = document.createElement('div')
  titled.className = 'title'
  titled.textContent = title
  const items = sections.flatMap(({ heading, items: listed }) => {
    const head = document.createElement('div')
    head.className = 'heading'
    head.textContent = heading
    return [
      head,
      ...listed.map(({ id, label, facts, have }) => {
        const item = document.createElement('button')
        item.setAttribute('role', 'menuitem')
        const name = document.createElement('span')
        name.className = 'label'
        name.textContent = label
        const chips = [...facts, ...(have ? ['已在模型库中'] : [])].map((fact, i) => {
          const chip = document.createElement('span')
          chip.className = have && i === facts.length ? 'chip have' : 'chip'
          chip.textContent = fact
          return chip
        })
        item.append(name, ...chips)
        item.addEventListener('click', (event) => {
          if (!event.isTrusted) return
          closeMenu()
          ipcRenderer.send(siteChannels.pick, id)
        })
        return item
      }),
    ]
  })
  menu.replaceChildren(titled, ...items)
  menu.hidden = false
  menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
}

// A script of the site can click it too, but only a person's click counts.
button.addEventListener('click', (event) => {
  if (!event.isTrusted) return
  if (!menu.hidden) return closeMenu()
  void ipcRenderer.invoke(siteChannels.menu).then((offered: SiteMenu | null) => offered && openMenu(offered))
})
// The menu goes as menus do: on Escape, or a click anywhere else on the page.
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !menu.hidden) closeMenu()
})
document.addEventListener('pointerdown', (event) => {
  if (!menu.hidden && !event.composedPath().includes(host)) closeMenu()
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
  closeMenu()
  noteOnly = false
  resting = text
  button.textContent = text
  button.disabled = text !== LABEL
  button.classList.remove('busy', 'done')
  // A page found not to be a model's before its body was there cancels the button still waiting for it.
  document.removeEventListener('DOMContentLoaded', place)
  if (!shown) host.remove()
  else if (document.body) place()
  else document.addEventListener('DOMContentLoaded', place, { once: true })
}
ipcRenderer.on(siteChannels.model, (_event, shown: boolean) => show(shown))
ipcRenderer.on(siteChannels.problem, (_event, problem: string) => show(true, problem))

/** How long a note that the work is done or failed stays, long enough to be read after the menu closed. */
const NOTE_MS = 4000

ipcRenderer.on(siteChannels.note, (_event, { text, state }: SiteNote) => {
  clearTimeout(reset)
  // A capture page has no button: the note of a download handed over shows in its place for a while, and a second
  // note before the place goes keeps it a note rather than a button.
  if (noteOnly || !host.isConnected) {
    show(true, text)
    noteOnly = true
  } else button.textContent = text
  // Under way it cannot be pressed again, which would hand the same file over twice.
  button.disabled = state === 'busy' || noteOnly
  button.classList.toggle('busy', state === 'busy')
  button.classList.toggle('done', state === 'done')
  if (state === 'busy') return
  reset = setTimeout(() => {
    if (noteOnly) return show(false)
    button.textContent = resting
    button.disabled = resting !== LABEL
    button.classList.remove('done')
  }, NOTE_MS)
})
