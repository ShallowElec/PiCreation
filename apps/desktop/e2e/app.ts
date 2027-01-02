import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  _electron as electron,
  expect,
  test as playwrightTest,
  type ElectronApplication,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test'
import { UNHANDLED } from '@picreation/kernel/faults'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const workspace = fileURLToPath(new URL('../../..', import.meta.url))

/** Apps the running test has launched and not closed yet. */
const open = new Set<ElectronApplication>()
const launches = new WeakMap<TestInfo, number>()

/** A timed-out close is no longer in `open`. Keep its process until we observe an actual exit. */
const running = new Map<ChildProcess, () => string>()

function track(child: ChildProcess, state: () => string) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  running.set(child, state)
  child.once('exit', () => running.delete(child))
}

/**
 * Both Playwright's Electron launcher and `startKernel` start a new process group off Windows, so one signal
 * reaches their plugin hosts too. Only the worker's own children that outlived their tests are left here.
 */
async function kill(child: ChildProcess) {
  const state = running.get(child)
  if (!state || !child.pid) return
  console.error(`Worker stopping a leftover process: ${state()}`)
  const exited = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32') child.kill('SIGKILL')
  else process.kill(-child.pid, 'SIGKILL')
  await exited
}

/**
 * The tests' `test`. It closes the apps a test leaves open, so a test that times out before its own `finally` still
 * saves their traces. If the timeout interrupts a close, the worker cleans up after the test has failed.
 */
export const test = playwrightTest.extend<{ closeLeftoverApps: void }, { stopLeftoverProcesses: void }>({
  closeLeftoverApps: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this pattern; it has none.
    async ({}, use) => {
      await use()
      await Promise.all([...open].map((app) => app.close()))
    },
    { auto: true },
  ],
  stopLeftoverProcesses: [
    // eslint-disable-next-line no-empty-pattern -- as above.
    async ({}, use) => {
      await use()
      await Promise.all([...running.keys()].map(kill))
    },
    { auto: true, scope: 'worker' },
  ],
})

/** What a line of the app's output starts with that holds a native question no test expected. */
const ASKED = '[e2e] asked '

/** Whether the app is being closed by its test. */
type Closing = typeof globalThis & { isClosing?: boolean }

/** What `answerWith` answered, in the app's own process. */
type Answered = typeof globalThis & { answered?: string[] }

/** Answers the app's native questions from now on with their button `label`, which `answered` then lists; one without it is said in the app's output. */
export const answerWith = (app: ElectronApplication, label: string) =>
  app.evaluate(
    ({ dialog }, { label, ASKED }) => {
      const said = globalThis as Answered
      dialog.showMessageBox = (...given: unknown[]) => {
        const { message, detail, buttons = [] } = given.at(-1) as Electron.MessageBoxOptions
        const asked = [message, detail, ...buttons].join(' ')
        ;(said.answered ??= []).push(asked)
        if (!buttons.includes(label)) console.error(ASKED + asked.replaceAll('\n', ' '))
        return Promise.resolve({ response: buttons.indexOf(label), checkboxChecked: false })
      }
    },
    { label, ASKED },
  )

/** The questions `answerWith` answered so far, each with its buttons. */
export const answered = (app: ElectronApplication) => app.evaluate(() => (globalThis as Answered).answered ?? [])

/**
 * Has the app's native questions answered at once by the button that goes on, such as 仍然退出, and said in its output:
 * nobody is there to answer one, and the app would wait until the test's time is up. A test that expects one puts its own
 * answer in place of this (`answerWith`). A notice, with one button, holds up nothing unless the app waits for it
 * (`Sync`). Tests may close the app on a run that never ends, so then the question about that alone is expected.
 */
const answerQuestions = (app: ElectronApplication) =>
  app.evaluate(({ dialog }, ASKED) => {
    const answer = ({ message, detail, buttons = [], cancelId = 0 }: Electron.MessageBoxOptions, isNotice = false): number => {
      if ((globalThis as Closing).isClosing && /^还有 \d+ 个任务正在生成$/.test(message)) return buttons.indexOf('关闭')
      if (!isNotice) console.error(ASKED + [message, detail, ...buttons].join(' ').replaceAll('\n', ' '))
      const goesOn = buttons.findIndex((button) => /^(仍然|退出)/.test(button))
      return goesOn < 0 ? cancelId : goesOn
    }
    // Given the window to ask over first, or none.
    const options = (given: unknown[]) => given.at(-1) as Electron.MessageBoxOptions
    dialog.showMessageBox = (...given: unknown[]) => {
      const asks = options(given)
      return Promise.resolve({ response: answer(asks, (asks.buttons?.length ?? 0) < 2), checkboxChecked: false })
    }
    dialog.showMessageBoxSync = (...given: unknown[]) => answer(options(given))
  }, ASKED)

/**
 * Playwright's `trace` option records only the browser contexts it creates itself, not an Electron app's, so each app
 * records its own trace and saves it into the test's results as it closes. `preserveOutput` in the config keeps the
 * file only when the test fails. The context is gone once the app has closed, so tracing stops just before.
 */
async function record(app: ElectronApplication, home: string) {
  const testInfo = test.info()
  const count = (launches.get(testInfo) ?? 0) + 1
  launches.set(testInfo, count)
  const path = testInfo.outputPath(`electron-trace-${count}.zip`)
  const context = app.context()
  let phase = 'starting trace'
  const published = join(home, 'user-data', 'kernel.json')
  // isClosed() is true as soon as Playwright starts closing. The event and the kernel's removal of
  // kernel.json are separate milestones, both observable after the trace ends.
  let contextClosed = false
  context.once('close', () => {
    contextClosed = true
  })
  // The kernel's output joins the app's; one that takes long to stop says there what it waits for.
  let output = ''
  const [unhandled, asked]: [string[], string[]] = [[], []]
  for (const input of [app.process().stdout, app.process().stderr])
    if (input)
      createInterface({ input }).on('line', (line) => {
        output = `${output}${line}\n`.slice(-2000)
        if (line.includes(UNHANDLED)) unhandled.push(line)
        if (line.startsWith(ASKED)) asked.push(line.slice(ASKED.length))
      })
  track(
    app.process(),
    () =>
      `Electron #${count}, ${phase}, context closed: ${contextClosed}, windows: ${app.windows().length}, kernel published: ${existsSync(published)}, its last output:\n${output}`,
  )
  await answerQuestions(app)
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true, title: testInfo.title })
  phase = 'running'
  open.add(app)
  const close = app.close.bind(app)
  const child = app.process()
  app.close = async () => {
    open.delete(app)
    phase = 'saving trace'
    // An app that quit or crashed by itself, maybe only now, has no context left to stop tracing in.
    if (!context.isClosed())
      await context.tracing
        .stop({ path })
        .then(() => app.evaluate(() => void ((globalThis as Closing).isClosing = true)))
        .catch((error: unknown) => {
          if (!context.isClosed() && child.exitCode === null) throw error
        })
    phase = 'waiting for quit'
    await close()
    phase = 'close returned'
    // The app goes on after these, as it should; a test does not. Soft, so that it hides no failure of the test itself.
    expect.soft(unhandled).toEqual([])
    expect.soft(asked, 'native questions the test did not expect').toEqual([])
  }
}

/** The backends that look for an engine on this machine or ask the network, which a first run in a test turns off. */
export const PROBING = [
  'picreation.a1111',
  'picreation.backend-diffusers',
  'picreation.diffusion-servers',
  'picreation.backend-moss',
  'picreation.backend-onnx',
  'picreation.backend-sdcpp',
  'picreation.comfyui',
]

const cleanup: (() => void)[] = []
process.on('exit', () => cleanup.forEach((remove) => remove()))

/** A fresh folder, removed at exit unless an interrupted trial still needs it for recovery. */
export function newHome(keep?: (home: string) => boolean): string {
  const home = mkdtempSync(join(tmpdir(), 'picreation-e2e-'))
  cleanup.push(() => {
    if (!keep?.(home)) rmSync(home, { recursive: true, force: true })
  })
  return home
}

let xServer: Promise<string> | undefined

/**
 * An X server of this worker's own, on Linux, so no window opens on the desktop. Workers that share one display share
 * its pointer and clipboard: a window another worker maps over ours takes the pointer away (a late `pointerout` that
 * sends the next paste to the middle of the window instead of where the pointer was), and any test's copy replaces the
 * clipboard another is about to read.
 */
function display(): Promise<string> {
  xServer ??= new Promise((resolve, reject) => {
    // Without -noreset, Xvfb resets when its last client disconnects, and an app that connects during the reset fails
    // with "Missing X server or $DISPLAY". A worker launches its next app right after the previous one disconnected.
    const server = spawn('Xvfb', ['-displayfd', '1', '-noreset', '-nolisten', 'tcp', '-screen', '0', '640x480x24'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // The watchdog's stdin closes however this worker ends, even when a signal kills it, and it then stops the server.
    spawn('sh', ['-c', 'read -r _; kill "$0"', String(server.pid)], { stdio: ['pipe', 'ignore', 'ignore'] })
    let errors = ''
    server.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()))
    server.once('error', reject)
    server.once('exit', (code) => reject(new Error(`Xvfb exited with ${code} before it was ready:\n${errors}`)))
    server.stdout.once('data', (chunk: Buffer) => resolve(`:${chunk.toString().trim()}`))
  })
  return xServer
}

/** Electron follows these to a Wayland compositor, which the worker's X server does not provide. */
const WAYLAND = ['XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'ELECTRON_OZONE_PLATFORM_HINT']

/**
 * Where a test's kernel reads the plugin catalog: a file in its home that is not there unless the test writes it, so no
 * test asks the published catalog on the network.
 */
export const catalogIn = (home: string) => join(home, 'plugin-catalog', 'catalog.json')

async function appEnv(home: string, interactive = false) {
  const base = { ...process.env }
  delete base['PICREATION_EVAL_KEY']
  delete base['PICREATION_CREATION_OAUTH']
  if (process.platform === 'linux' && !interactive) {
    for (const name of WAYLAND) delete base[name]
    base['DISPLAY'] = await display()
  }
  return {
    ...base,
    PICREATION_HOME: home,
    PICREATION_MOCK_STEP_MS: '0',
    PICREATION_FAKE_BACKEND: '1',
    PICREATION_PLUGIN_CATALOG: catalogIn(home),
  }
}

/**
 * Starts the built app with its own home and the fake backend, which finishes runs at once unless `env` says otherwise.
 * It records no trace, so scripts outside a test can use it too; tests use `launch`.
 */
export async function start(home = newHome(), env: Record<string, string> = {}, interactive = false) {
  return electron.launch({ args: [appDir], env: { ...(await appEnv(home, interactive)), ...env } })
}

/** Keep the timeout fixtures for creation trials without tracing login or copying the app's output. */
export function trackUntraced(app: ElectronApplication, closing: () => void) {
  open.add(app)
  const child = app.process()
  track(child, () => `Electron pid ${child.pid}, context closed: ${app.context().isClosed()}, windows: ${app.windows().length}`)
  const close = app.close.bind(app)
  app.close = async () => {
    if (!open.delete(app)) return
    closing()
    await close()
  }
}

/**
 * Starts the app on `home` while another runs there, and resolves with what it exits with. Not through Playwright, which
 * takes an app that ends at once for one that failed to launch; on Linux without the sandbox, as Playwright does.
 */
export async function startAgain(home: string): Promise<number | null> {
  const binary = createRequire(import.meta.url)('electron') as string
  const args = [...(process.platform === 'linux' ? ['--no-sandbox'] : []), appDir]
  const again = spawn(binary, args, { env: await appEnv(home), stdio: 'inherit', detached: process.platform !== 'win32' })
  track(again, () => 'an app started again')
  const [code] = (await once(again, 'exit')) as [number | null]
  return code
}

/** `start`, recording a trace that the test keeps if it fails. */
export async function launchAtStart(home = newHome(), env: Record<string, string> = {}) {
  const app = await start(home, env)
  await record(app, home)
  return app
}

/** What an empty canvas starts with (Starters.tsx). */
export const startOf = (page: Page) => page.getByRole('region', { name: '开始', exact: true })

/**
 * Gives the canvas the keys on a project just opened empty, whose field for the first picture's words takes them as it
 * comes, once the engines and platforms have started.
 */
async function canvasKeys(page: Page): Promise<void> {
  const field = startOf(page).getByRole('textbox', { name: '提示词', exact: true })
  await field.waitFor()
  await expect(field).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(field).not.toBeFocused()
}

/**
 * Goes from the project page into the open project as a returning owner does: by its row, or, not listed while it is
 * empty and never named, by 新建项目. The canvas has the keys then, as most tests press its own.
 */
export async function openCurrentProject(page: Page): Promise<void> {
  const home = page.getByRole('main', { name: '项目', exact: true })
  // Not to be pressed before the projects are read.
  await home.locator('.home-create:enabled').waitFor()
  const name = await page.evaluate(async () => {
    const res = await fetch('/rpc/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
    return ((await res.json()) as { project: { name: string } }).project.name
  })
  const card = home.getByRole('button', { name: `打开「${name}」`, exact: true })
  await ((await card.count()) > 0 ? card : home.getByRole('button', { name: '新建项目', exact: true })).click()
  // It opens on the page it was left on.
  await page
    .locator('.canvas')
    .or(page.getByRole('main', { name: /^(剧本|分镜|剪辑)$/ }))
    .first()
    .waitFor()
  if (!(await page.locator('.canvas').count()))
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '画布', exact: true }).click()
  await page.locator('.canvas').waitFor()
  await startOf(page).or(page.locator('[data-node], .frame')).first().waitFor()
  if (await startOf(page).count()) await canvasKeys(page)
}

/**
 * Opens the sample board from the project page, which offers it while it has nothing to list. An empty canvas offers it
 * too, but only where nothing can make a picture.
 */
export async function openSample(page: Page): Promise<void> {
  await openProjects(page)
  await page.getByRole('main', { name: '项目', exact: true }).getByRole('button', { name: '打开示例', exact: true }).click()
}

/** Most tests start on the current canvas. Project-list tests exercise startup directly. */
export async function launch(home = newHome(), env: Record<string, string> = {}) {
  const app = await launchAtStart(home, env)
  await openCurrentProject(await app.firstWindow())
  return app
}

/** Starts the built kernel from the command line, serving the built page, and resolves with the address it prints. */
export function startKernel(home: string, args: string[] = []): Promise<{ kernel: ChildProcess; url: string }> {
  const kernel = spawn(
    process.execPath,
    [
      join(workspace, 'packages/kernel/dist/cli.js'),
      ...['--data', join(home, 'user-data'), '--projects', join(home, 'projects')],
      ...['--web', join(workspace, 'apps/desktop/out/renderer'), '--builtin-plugins', join(workspace, 'plugins'), '--fake-backend'],
      ...['--plugin-catalog', catalogIn(home)],
      ...args,
    ],
    // On Windows a detached kernel would open a console window of its own.
    { env: { ...process.env, PICREATION_MOCK_STEP_MS: '0' }, stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' },
  )
  track(kernel, () => 'standalone kernel')
  return new Promise((resolve, reject) => {
    kernel.stdout?.on('data', (chunk: Buffer) => {
      const url = chunk.toString().match(/on (http:\/\/\S+\?token=\S+)/)?.[1]
      if (url) resolve({ kernel, url })
    })
    kernel.once('exit', (code) => reject(new Error(`the kernel exited with ${code}`)))
  })
}

/**
 * Makes a token of a person of `role` for the kernel `startKernel` runs in `home`, through its command line as its owner
 * would, and returns it.
 */
export function personToken(home: string, role: 'editor' | 'viewer'): string {
  const cli = join(workspace, 'packages/kernel/dist/cli.js')
  const args = ['tokens', 'create', '--data', join(home, 'user-data'), '--name', '访客', '--role', role, '--expires', '1d']
  return execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }).trim()
}

/**
 * Double-clicks empty canvas at a share of the window, which opens a new picture's card there. A picture still selected
 * has its toolbar, and 更多参数 if open, over the canvas, so it is let go of first: the click lands on canvas. On
 * an empty canvas a share that falls on what it starts with is taken just clear of that (`clearOfStart`).
 */
export async function draftAt(window: Page, at: [number, number]) {
  await window.locator('.canvas').waitFor()
  const selected = window.locator('.node.selected, .frame.selected')
  if (await selected.count()) {
    // An open card takes the first Escape.
    if (await window.locator('.node .card2d-body.open').count()) await window.keyboard.press('Escape')
    await window.keyboard.press('Escape')
    await expect(selected).toHaveCount(0)
  }
  const size = await window.evaluate(() => [innerWidth, innerHeight])
  const point = await clearOfStart(window, { x: (size[0] ?? 0) * at[0], y: (size[1] ?? 0) * at[1] })
  await window.mouse.dblclick(point.x, point.y)
}

/** How far from a part of the start panel a press still counts as on it, in px: what rounding the boxes can move them by. */
const NEAR = 2

/**
 * `point`, or, where it falls on a part of the empty canvas's start panel that would take the press, the first picture's
 * field with what is under it or one of the pictures below, the nearest point straight above or below that is clear: the
 * heading and the room between the parts let presses through to the canvas. It moves no further than it must, as what the
 * picture made there meets later depends on where it is. Where the parts lie depends on the window, so they are measured,
 * once they have risen into place; what a small window's panel cuts off takes no press.
 */
async function clearOfStart(window: Page, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const parts = await window.locator('.starters').evaluateAll(async (panels) => {
    await Promise.all(panels.flatMap((s) => s.getAnimations()).map((a) => a.finished))
    return panels.flatMap((s) => {
      const shown = s.getBoundingClientRect()
      return [...s.querySelectorAll('.start-ask, .start-picture')].flatMap((part) => {
        const r = part.getBoundingClientRect()
        const [top, bottom] = [Math.max(r.top, shown.top), Math.min(r.bottom, shown.bottom)]
        return top < bottom ? [{ left: r.left, right: r.right, top, bottom }] : []
      })
    })
  })
  const taken = (y: number) =>
    parts.some((b) => point.x > b.left - NEAR && point.x < b.right + NEAR && y > b.top - NEAR && y < b.bottom + NEAR)
  if (!taken(point.y)) return point
  // The topmost part's top is always clear above, so there is a height to take.
  const clear = parts.flatMap((b) => [b.top - NEAR - 1, b.bottom + NEAR + 1]).filter((y) => !taken(y))
  const y = clear.reduce((best, y) => (Math.abs(y - point.y) < Math.abs(best - point.y) ? y : best))
  return { x: point.x, y }
}

/**
 * Double-clicks empty canvas at a share of the window and writes a description in the new picture's card, and returns once
 * the card has become a picture, selected: the next call's guard then sees it.
 */
export async function makePicture(window: Page, at: [number, number], prompt: string) {
  await draftAt(window, at)
  await window.keyboard.type(prompt)
  await window.keyboard.press('Enter')
  await expect(window.locator('.draft-card')).toHaveCount(0)
  await expect(window.locator('.node.selected')).toBeVisible()
}

/** Split the script without asking an agent to write shots. */
export async function splitLines(page: Page) {
  await page.getByRole('main', { name: '剧本' }).getByRole('button', { name: '拆成分镜', exact: true }).click()
  await page.getByRole('menuitem', { name: '按行拆', exact: true }).click()
}

/** Opens the one picture selected, `card`, for its prompt and controls, by its line: closed, that and its run button are all it shows. */
export async function openCard(card: Locator) {
  await card.locator('button.card2d-prompt').click()
  await expect(card.locator('.card2d-controls')).toBeVisible()
}

/** Sets how many pictures the new one being written makes a run, in its card's ⚙. */
export async function askFor(window: Page, count: 2 | 3 | 4) {
  const draft = window.locator('.draft-card')
  await draft.locator('[data-tip="更多设置"]').click()
  await window.getByRole('menuitemradio', { name: `${count} 张`, exact: true }).click()
  await expect(draft.locator('[data-tip="数量"]')).toHaveText(`${count} 张`)
}

/** Opens 更多参数 of what is selected by ⚙ on its toolbar, unless it is open already. Waits until it stands. */
export async function openParams(window: Page) {
  const panel = window.getByRole('complementary', { name: '更多参数' })
  if (!(await panel.count()))
    await window
      .locator('.toolbar2d')
      .getByRole('button', { name: /^更多参数/ })
      .click()
  await expect(panel).toBeVisible()
  // Until it stands, a point measured on it is where it slides past, at first outside the window.
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined))
  return panel
}

/**
 * Makes the new picture or video being written once it says beside its button that it costs `price`: one pressed before that was
 * not shown its price, so it stops without being paid for.
 */
export async function makeAt(window: Page, price: string) {
  await expect(window.locator('.draft-card .card2d-foot')).toContainText(price)
  await window.keyboard.press('Enter')
}

// Only the main picture names a card. Editing swaps the canvas media for the editor's pile.
export const node = (window: Page, name: string) =>
  window.locator('.node', { has: window.locator(`:is(.card2d-media, .pile .card) img[alt="${name}"]`) })

/** Select the picture to reveal its unused output, then pick up a line from it. */
export async function startWire(window: Page, source: Locator) {
  await source.locator('.card2d-media').click()
  await source.locator('.card2d-out').hover()
  await window.mouse.down()
}

/** The canvas captures a line's pointer. Enter the card first, then aim at the named area it reveals. */
export async function aimInput(window: Page, card: Locator, role: 'reference' | 'init' | 'control' | 'first' | 'last' | 'prompt') {
  const move = async (el: Locator) => {
    const box = await el.boundingBox()
    if (!box) throw new Error('missing input target: ' + role)
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 })
  }
  await move(card.locator('.card2d-media'))
  const zone = card.locator(`.drop-zone[data-port-in="${role}"]`)
  await expect(zone).toBeVisible()
  await move(zone)
  await expect(zone).toHaveClass(/\btarget\b/)
}

/**
 * Puts the pointer on the middle of the line from card `from` into card `to`, where its tag shows. The canvas looks for
 * a line only when the pointer moves, so this waits until the line's ends stand still: after an undo the camera pans
 * to clear the selection, and a point taken mid-pan misses the line.
 */
export async function hoverWire(window: Page, from: Locator, to: Locator) {
  const ends = async () => [await from.locator('.card2d-out').boundingBox(), await to.locator('[data-edge-end]').boundingBox()] as const
  let last = ''
  await expect
    .poll(async () => {
      const now = JSON.stringify(await ends())
      const still = now === last
      last = now
      return still
    })
    .toBe(true)
  const [a, b] = await ends()
  if (!a || !b) throw new Error('no line between the two')
  await window.mouse.move((a.x + a.width / 2 + b.x + b.width / 2) / 2, (a.y + a.height / 2 + b.y + b.height / 2) / 2)
}

/** The picture of the card `node` finds, which takes the box the document gives the node; the card adds its title and prompt. */
export const media = (window: Page, name: string) => node(window, name).locator('.card2d-media')

/** The canvas's camera, from the world's transform: where the world's origin is on screen, and the zoom. */
export const cameraOf = (window: Page) =>
  window.locator('.world').evaluate((world: HTMLElement) => {
    const [x = 0, y = 0, z = 1] = (/translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(world.style.transform) ?? []).slice(1).map(Number)
    return { x, y, z }
  })

/**
 * The camera once it stands still: the world's transform the same over two animation frames. Two looks some time apart
 * are not enough, since a busy machine may draw no frame between them, and the zoom moves on only when a frame is drawn.
 */
export async function stillCamera(window: Page) {
  await window.locator('.world').evaluate(
    (world: HTMLElement) =>
      new Promise<void>((resolve) => {
        let at = world.style.transform
        let same = 0
        const frame = () => {
          same = world.style.transform === at ? same + 1 : 0
          at = world.style.transform
          if (same >= 2) resolve()
          else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }),
  )
  return cameraOf(window)
}

/**
 * Brings the sidebar in, by a click on ☰ or a finger's tap, and waits until it stands: a press on an entry that still
 * slides may land beside it. On the project page and in a place it stands already.
 */
export async function openSidebar(page: Page, press: 'click' | 'tap' = 'click') {
  const sidebar = page.locator('.sidebar')
  const menu = page.getByRole('button', { name: '菜单', exact: true })
  await menu.or(page.locator('.sidebar.stands')).first().waitFor()
  if (!(await sidebar.evaluate((el) => el.classList.contains('shown')))) await menu[press]()
  await expect(sidebar).toHaveClass(/\bshown\b/)
  await sidebar.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined))
}

/** Goes to the page of all projects, by 首页 in the sidebar. */
export async function openProjects(page: Page) {
  await openSidebar(page)
  await page.locator('.sidebar').getByRole('button', { name: '首页', exact: true }).click()
}

/**
 * The options for a wait on a picture whose run was queued behind another's. Runs go one at a time, so it lands after
 * both; on a loaded machine one fake run takes 2–2.6 s, and two outlast the 5 s an expect waits by default.
 */
export const TWO_RUNS = { timeout: 10_000 }

/**
 * Puts back on `app`'s clipboard the recipe file 复制参数 copied with each picture `size` px square, as text, which a
 * paste takes in as a recipe file too. 复制参数 keeps the file in the HTML beside the settings' text, and writes the
 * clipboard once: Ctrl+C writes it again with the picture's PNG whenever that is read, which could undo the change.
 */
export async function resizeCopiedRecipes(app: ElectronApplication, size: number) {
  await app.evaluate(async ({ clipboard }, size) => {
    const [item] = (await clipboard.read()).filter((i) => i.types.includes('text/html'))
    const html = item ? await (await item.getType('text/html')).text() : ''
    const found = /data-picreation-recipes="([^"]*)"/.exec(html)?.[1] ?? ''
    const file = JSON.parse(decodeURIComponent(found)) as { pictures: { recipe: object }[] }
    for (const p of file.pictures) Object.assign(p.recipe, { width: size, height: size })
    await clipboard.writeText(JSON.stringify(file))
  }, size)
}
