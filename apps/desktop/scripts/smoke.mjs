// Checks the app `pnpm dist` left unpacked in dist/ on this OS, the way it ships: the kernel on the bundled Node loads
// sharp and looks for the runtimes (CUDA included, which must report no GPU rather than throw), and the packaged
// executable opens its canvas, on Windows with no console window beside it. On macOS the FFmpeg that comes with the app
// also makes a film with every encoder an export may use. Exits non-zero naming the step that failed.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
import { VIDEO_ENCODERS } from '../../../packages/kernel/src/film/encoders.ts'

/** A first start unpacks nothing but may be slow on a cold runner disk; past this, something is stuck. */
const START_TIMEOUT = 60_000
/** An 8×8 orange PNG: small, and a real picture for sharp to decode. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR42mP438CAFTEMLQkAqbNfwTPooMgAAAAASUVORK5CYII=', 'base64')

/** Half a second each and as long as each other: without glyphs for them, both would be nothing or the same row of boxes. */
const CAPTIONS = `1
00:00:00,000 --> 00:00:00,500
春眠不觉晓

2
00:00:00,500 --> 00:00:01,000
处处闻啼鸟
`

/** What the FFmpeg the app comes with must have: without one of them films lose a format, their sound, or both. */
const ENCODERS = ['h264_videotoolbox', 'libsvtav1', 'libvpx-vp9', 'aac', 'libopus']

const dist = fileURLToPath(new URL('../dist', import.meta.url))
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'

/** The packaged executable and its resources folder, as electron-builder lays them out on this OS. */
function packaged() {
  if (mac) {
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

/**
 * Makes a second of film with its captions burnt in by each encoder an export may use that the FFmpeg in `folder` has,
 * reads it back, and returns the encoders' names.
 */
async function makeFilms(folder, home) {
  const run = (program, args, options) => promisify(execFile)(join(folder, program), ['-v', 'error', ...args], { cwd: home, ...options })
  const { stdout: about } = await run('ffmpeg', ['-version'])
  if (/--enable-(gpl|nonfree)/.test(about)) throw new Error(`its licence is not one the app may ship:\n${about}`)
  const { stdout: list } = await run('ffmpeg', ['-encoders'])
  // The names alone: `aac_at` calls itself aac in its description.
  const names = Array.from(list.matchAll(/^ [VAS]\S{5} +(\S+)/gm), ([, name]) => name)
  const missing = ENCODERS.filter((name) => !names.includes(name))
  if (missing.length) throw new Error(`it has no ${missing.join(', ')}`)
  const encoders = Object.entries(VIDEO_ENCODERS).flatMap(([format, all]) => all.map((encoder) => ({ ...encoder, format })))
  const has = encoders.filter(({ name }) => names.includes(name))
  await writeFile(join(home, 'captions.srt'), CAPTIONS)
  const [width, height, fps] = [1280, 720, 24]
  const plain = ['-f', 'lavfi', '-i', `color=navy:s=${width}x${height}:r=${fps}:d=1`]
  const captioned = ['-vf', "subtitles=captions.srt:force_style='Fontsize=12.7,Bold=1,Outline=1'"]
  for (const [n, { name, codec, args, format }] of has.entries()) {
    const film = `${n}-${name}.${format}`
    // Where there is hardware, -allow_sw takes it, and Apple's encoder in software would go untried.
    const forced = args.map((arg) => (arg === '-allow_sw' ? '-require_sw' : arg))
    await run('ffmpeg', [...plain, ...captioned, '-c:v', name, ...forced, film])
    const shown = ['-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json']
    const { streams, format: file } = JSON.parse((await run('ffprobe', [...shown, film])).stdout)
    const read = `${streams[0].codec_name} ${streams[0].width}x${streams[0].height} ${Number(file.duration).toFixed(1)} s`
    const asked = `${codec.toLowerCase().replace('.', '')} ${width}x${height} 1.0 s`
    if (read !== asked) throw new Error(`${film} is ${read}, not ${asked}`)
    const raw = ['-pix_fmt', 'gray', '-f', 'rawvideo', '-']
    const { stdout: grey } = await run('ffmpeg', ['-i', film, ...raw], { encoding: 'buffer', maxBuffer: Infinity })
    const frame = (n) => grey.subarray(n * width * height, (n + 1) * width * height)
    const later = frame(fps * 0.75)
    const differ = frame(fps * 0.25).filter((value, i) => Math.abs(value - later[i]) > 64).length
    if (differ < 500) throw new Error(`${film} does not show its captions: only ${differ} pixels differ between the two`)
  }
  return has.map(({ name }) => name)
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

  if (mac) {
    const encoders = await step('make films with the FFmpeg the app comes with', () => makeFilms(join(resources, 'ffmpeg'), home))
    console.log(`[smoke] encoders: ${encoders.join(', ')}`)
  }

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
  await step('open the current project from the packaged app’s home page', async () => {
    const before = windows ? onScreen() : []
    const app = await electron.launch({ executablePath: executable, env, timeout: START_TIMEOUT })
    try {
      const window = await app.firstWindow()
      const home = window.getByRole('main', { name: '项目', exact: true })
      await home.locator('button[aria-current="true"]').click({ timeout: START_TIMEOUT })
      await window.locator('.canvas').waitFor({ timeout: START_TIMEOUT })
      if (mac) {
        const state = await window.evaluate(async () => {
          const ask = (call) => fetch(`/rpc/${call}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
          await ask('componentCheck')
          const { components } = await (await ask('session')).json()
          return components.find(({ id }) => id === 'ffmpeg').state
        })
        if (state !== 'bundled') throw new Error(`the FFmpeg the app came with is not the one it uses: ${state}`)
      }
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
