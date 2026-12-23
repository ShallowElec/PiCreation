// Checks the app `pnpm dist` left unpacked in dist/ on this OS, the way it ships: the kernel on the bundled Node loads
// sharp and looks for the runtimes (CUDA included, which must report no GPU rather than throw), and the packaged
// executable opens its canvas, on Windows with no console window beside it. Exits non-zero naming the step that failed.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'

/** A first start unpacks nothing but may be slow on a cold runner disk; past this, something is stuck. */
const START_TIMEOUT = 60_000
/** An 8×8 orange PNG: small, and a real picture for sharp to decode. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR42mP438CAFTEMLQkAqbNfwTPooMgAAAAASUVORK5CYII=', 'base64')

const dist = fileURLToPath(new URL('../dist', import.meta.url))
const windows = process.platform === 'win32'

/** The packaged executable and its resources folder, as electron-builder lays them out on this OS. */
function packaged() {
  if (process.platform === 'darwin') {
    const out = readdirSync(dist).find((name) => name.startsWith('mac') && existsSync(join(dist, name, 'PiCreation.app')))
    if (!out) throw new Error(`no mac*/PiCreation.app in ${dist}`)
    const contents = join(dist, out, 'PiCreation.app', 'Contents')
    const [executable] = readdirSync(join(contents, 'MacOS'))
    return { executable: join(contents, 'MacOS', executable), resources: join(contents, 'Resources') }
  }
  const unpacked = join(dist, windows ? 'win-unpacked' : 'linux-unpacked')
  const executable = join(unpacked, windows ? 'picreation.exe' : 'picreation')
  if (!existsSync(executable)) throw new Error(`no ${executable}`)
  return { executable, resources: join(unpacked, 'resources') }
}

async function step(name, run) {
  try {
    const result = await run()
    console.log(`[smoke] ok: ${name}`)
    return result
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/** Starts the kernel the way the app does, on the bundled Node; resolves with its address and token once it listens. */
function startKernel(resources, home) {
  const node = join(resources, 'node', windows ? 'node.exe' : join('bin', 'node'))
  const args = [
    join(resources, 'kernel', 'dist', 'cli.js'),
    ...['--data', join(home, 'data'), '--projects', join(home, 'projects')],
    ...['--builtin-plugins', join(resources, 'plugins'), '--fake-backend'],
  ]
  const kernel = spawn(node, args, { stdio: ['ignore', 'pipe', 'inherit'] })
  const ready = new Promise((resolve, reject) => {
    let out = ''
    kernel.stdout.on('data', (chunk) => {
      process.stdout.write(chunk)
      out += chunk.toString()
      const url = out.match(/ on (http:\/\/\S+\?token=\S+)/)?.[1]
      if (url) resolve(new URL(url))
    })
    kernel.once('error', reject)
    kernel.once('exit', (code, signal) => reject(new Error(`the kernel exited with ${code ?? signal}`)))
    setTimeout(() => reject(new Error(`the kernel printed no address within ${START_TIMEOUT / 1000} s`)), START_TIMEOUT).unref()
  })
  return { kernel, ready }
}

/** A request to the kernel with its token; the answer must be ok, and comes back as its body's bytes. */
async function call(address, path, init = {}) {
  const res = await fetch(new URL(path, address.origin), {
    ...init,
    headers: { authorization: `Bearer ${address.searchParams.get('token')}`, ...init.headers },
    signal: AbortSignal.timeout(START_TIMEOUT),
  })
  const body = Buffer.from(await res.arrayBuffer())
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${body.toString('utf8')}`)
  return body
}

/** An X server of its own on Linux, so the app's window never opens on the desktop of whoever runs this. */
async function xServer() {
  const server = spawn('Xvfb', ['-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '1280x800x24'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const display = await new Promise((resolve, reject) => {
    let out = ''
    server.stdout.on('data', (chunk) => {
      out += chunk.toString()
      // The display number ends with a newline; a first chunk may hold only part of it.
      if (out.includes('\n')) resolve(`:${out.trim()}`)
    })
    server.once('error', reject)
    server.once('exit', (code) => reject(new Error(`Xvfb exited with ${code}`)))
  })
  return { display, stop: () => server.kill() }
}

/** The windows on Windows' screen, each as its handle and class; not by program, as one terminal shows many consoles. */
function onScreen() {
  const list = [
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
    '$all = [Windows.Automation.Condition]::TrueCondition',
    '[Windows.Automation.AutomationElement]::RootElement.FindAll("Children", $all).Current |',
    'ForEach-Object { "$($_.NativeWindowHandle) $($_.ClassName)" }',
  ].join('\n')
  return execFileSync('powershell', ['-NoProfile', '-Command', list], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
}

const cleanups = []
try {
  const { executable, resources } = await step('find the packaged app', packaged)
  const home = await mkdtemp(join(tmpdir(), 'picreation-smoke-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))

  const { kernel, ready } = startKernel(resources, home)
  // Waited for, so the kernel lets go of the folder before it is removed.
  cleanups.push(
    () =>
      new Promise((resolve) => {
        if (kernel.exitCode !== null || kernel.signalCode !== null) return resolve()
        kernel.once('exit', resolve)
        kernel.kill()
      }),
  )
  const address = await step('start the kernel on the bundled Node', () => ready)
  await step('GET /hello', async () => {
    const hello = await fetch(new URL('/hello', address.origin)).then((res) => res.json())
    if (hello.app !== 'PiCreation') throw new Error(`unexpected answer ${JSON.stringify(hello)}`)
  })
  // A thumbnail is the first thing sharp makes, so this is where a sharp that cannot load under this Node shows.
  await step('import a PNG and make its thumbnail with sharp', async () => {
    const { id } = JSON.parse((await call(address, '/assets', { method: 'POST', body: PNG })).toString('utf8'))
    const thumb = await call(address, `/thumbs/256/${id}`)
    if (thumb.subarray(8, 12).toString('latin1') !== 'WEBP') throw new Error('the thumbnail is not a WebP')
  })
  await step('look for the runtimes and list them', async () => {
    const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' }
    await call(address, '/rpc/componentCheck', post)
    const { components } = JSON.parse((await call(address, '/rpc/session', post)).toString('utf8'))
    if (!Array.isArray(components) || !components.length) throw new Error(`no components in ${JSON.stringify(components)}`)
    console.log(`[smoke] components: ${components.map((c) => `${c.id} ${c.state}`).join(', ')}`)
  })

  const env = { ...process.env, PICREATION_HOME: join(home, 'app'), PICREATION_FAKE_BACKEND: '1' }
  if (process.platform === 'linux') {
    const x = await step('start Xvfb', xServer)
    cleanups.push(x.stop)
    env.DISPLAY = x.display
    // Electron follows these to a Wayland compositor instead of the X server.
    for (const name of ['XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'ELECTRON_OZONE_PLATFORM_HINT']) delete env[name]
  }
  await step('start a new project from the packaged app’s project page', async () => {
    const before = windows ? onScreen() : []
    const app = await electron.launch({ executablePath: executable, env, timeout: START_TIMEOUT })
    try {
      const window = await app.firstWindow()
      const home = window.getByRole('main', { name: '项目', exact: true })
      await home.getByRole('button', { name: '新建项目', exact: true }).click({ timeout: START_TIMEOUT })
      await window.locator('.canvas').waitFor({ timeout: START_TIMEOUT })
      if (windows) {
        const opened = onScreen().filter((other) => !before.includes(other))
        if (!/^\d+ Chrome_WidgetWin_1$/.test(opened.join())) throw new Error(`not the app’s window alone opened: ${opened.join(', ')}`)
      }
    } finally {
      await app.close()
    }
  })
  console.log('[smoke] the packaged app works')
} catch (error) {
  console.error(`[smoke] failed: ${error.message}`)
  process.exitCode = 1
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup()
}
