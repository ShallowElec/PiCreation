// Captures the built app in named states, one PNG each, for a person to judge the composition at a milestone checkpoint
// (.github/ISSUE_TEMPLATE/checkpoint.yml). It asserts nothing; a state it cannot reach stops it with Playwright's error.
// Run after `pnpm build`: node apps/desktop/scripts/screens.mjs <folder>
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { aimInput, makePicture, newHome, node, openCurrentProject, start, startKernel, startOf, unfoldPlaces } from '../e2e/app.ts'

const [folder] = process.argv.slice(2)
if (!folder) {
  console.error('usage: node apps/desktop/scripts/screens.mjs <folder>')
  process.exit(2)
}
const out = resolve(folder)
mkdirSync(out, { recursive: true })

/** The size the checkpoint judges the desktop at: a wide screen, where holes and lopsided weight show most. */
const WIDTH = 2000
const HEIGHT = 1080
// Longer than the longest move the app makes (a picture developing, 1.8 s), so each shot shows a state at rest; the
// star field twinkles forever, so waiting for two equal frames would never end.
const REST_MS = 2000

async function shot(page, name) {
  await page.waitForTimeout(REST_MS)
  const path = join(out, `${name}.png`)
  await page.screenshot({ path })
  console.log(path)
}

/** The app with `env` over the fake backend, on the empty canvas of its first project, its window at the checkpoint's size. */
async function desktop(env, use) {
  const app = await start(newHome(), env)
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [WIDTH, HEIGHT])
    await window.waitForFunction(([w, h]) => globalThis.innerWidth === w && globalThis.innerHeight === h, [WIDTH, HEIGHT])
    await openCurrentProject(window)
    await use(window)
  } finally {
    await app.close()
  }
}

/** Drags a line from `from`'s port into `to` as its `role`. */
async function link(window, from, to, role) {
  await from.hover()
  await from.locator('.card2d-out').hover()
  await window.mouse.down()
  await aimInput(window, to, role)
  await window.mouse.up()
}

/** Clicks empty canvas, right of the tool rail, so the canvas has the keys and nothing is selected. */
const clearSelection = (window) => window.mouse.click(120, HEIGHT / 2)

// Without the demo backend nothing here can make a picture yet, so the empty canvas shows the ways to start.
await desktop({ PICREATION_FAKE_BACKEND: '' }, async (window) => {
  // What this computer can start with shows once it has been looked at.
  await startOf(window).getByText('正在检测…').waitFor({ state: 'detached' })
  await shot(window, 'onboarding')
})

await desktop({}, async (window) => {
  const lighthouse = node(window, '雾中灯塔')
  const cabin = node(window, '海边的小屋')
  const both = node(window, '灯塔旁的小屋')
  await makePicture(window, [0.25, 0.25], '雾中灯塔')
  await lighthouse.waitFor()
  await makePicture(window, [0.25, 0.65], '海边的小屋')
  await cabin.waitFor()
  await makePicture(window, [0.6, 0.4], '灯塔旁的小屋')
  await both.waitFor()
  await link(window, lighthouse, both, 'reference')
  await link(window, cabin, both, 'control')
  await clearSelection(window)
  await shot(window, 'lines')

  await both.click()
  await window.keyboard.press('Enter')
  const focused = window.locator('.focus-scene.open')
  await focused.locator('.focus-card.main').waitFor()
  await shot(window, 'depth')
  await window.keyboard.press('Escape')
  await focused.waitFor({ state: 'detached' })

  await clearSelection(window)
  await window.keyboard.press('Control+a')
  await window.keyboard.press('c')
  const compare = window.getByRole('dialog', { name: '对比' })
  await compare.waitFor()
  await shot(window, 'compare')
  await window.keyboard.press('Escape')
  await compare.waitFor({ state: 'detached' })

  await clearSelection(window)
  await window.keyboard.press('Control+a')
  await window.keyboard.press('Control+e')
  const exporting = window.getByRole('dialog', { name: '导出图片' })
  await exporting.waitFor()
  await shot(window, 'export')
  await window.keyboard.press('Escape')
  await exporting.waitFor({ state: 'detached' })

  await clearSelection(window)
  await unfoldPlaces(window)
  await window.getByRole('button', { name: '设置', exact: true }).click()
  const settings = window.getByRole('region', { name: '设置' })
  await settings.waitFor()
  await shot(window, 'settings')
  await window.keyboard.press('Escape')
  await settings.waitFor({ state: 'detached' })

  await window.getByRole('button', { name: '项目', exact: true }).click()
  await window.getByRole('main', { name: '项目', exact: true }).locator('.home-grid').waitFor()
  await shot(window, 'projects')
})

// A phone reaches the kernel through its browser; Chrome's phone emulation stands in for one.
const { kernel, url } = await startKernel(newHome())
let browser
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
  await page.goto(url)
  await openCurrentProject(page)
  await makePicture(page, [0.5, 0.35], '雾中灯塔')
  await node(page, '雾中灯塔').waitFor()
  await shot(page, 'phone')
} finally {
  await browser?.close()
  // Exiting removes the kernel's home (newHome), so the kernel must be done writing to it first.
  const exited = new Promise((resolve) => kernel.once('exit', resolve))
  kernel.kill('SIGTERM')
  await exited
}
// The Xvfb that `start` runs on Linux (see e2e/app.ts) keeps the event loop alive; exiting closes its watchdog's pipe, which stops it.
process.exit(0)
