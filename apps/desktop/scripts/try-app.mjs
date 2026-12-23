// Throwaway: the packaged app starts, makes a picture and quits; started again, it still has the picture.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'

const dist = fileURLToPath(new URL('../dist', import.meta.url))
const out = readdirSync(dist).find((name) => name.startsWith('mac') && existsSync(join(dist, name, 'PiCreation.app')))
const contents = join(dist, out, 'PiCreation.app', 'Contents')
const [program] = readdirSync(join(contents, 'MacOS'))
const tried = join(process.env.RUNNER_TEMP, 'tried')
mkdirSync(tried, { recursive: true })
const home = mkdtempSync(join(tmpdir(), 'try-app-'))
const say = (text) => console.log(`[try-app] ${text}`)
/** Every process of this computer, by its number; macOS may show only a name in brackets where it hides the arguments. */
const ps = () =>
  new Map(
    execFileSync('ps', ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'etime=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 1 << 28 })
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
      .filter(Boolean)
      .map(([, pid, parent, age, command]) => [Number(pid), { parent: Number(parent), age, command }]),
  )
const show = (all, pids) => pids.map((pid) => `    ${pid} of ${all.get(pid)?.parent}, ${all.get(pid)?.age}: ${all.get(pid)?.command.slice(0, 210)}`).join('\n')
/** `root` and all it started, by their parents. */
function family(all, root) {
  const found = [root]
  for (const pid of found) for (const [child, { parent }] of all) if (parent === pid) found.push(child)
  return found
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const within = (promise, ms, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms / 1000} s`)), ms).unref())])

say(`its kernel runs on Node ${execFileSync(join(contents, 'Resources', 'node', 'bin', 'node'), ['--version'], { encoding: 'utf8' }).trim()}`)
let failed = false
const picture = '雾中灯塔'
for (const start of [1, 2]) {
  let began = performance.now()
  const since = () => `${Math.round(performance.now() - began)} ms`
  const env = { ...process.env, PICREATION_HOME: home, PICREATION_FAKE_BACKEND: '1' }
  const earlier = ps()
  const app = await electron.launch({ executablePath: join(contents, 'MacOS', program), env, timeout: 60_000 })
  const page = await app.firstWindow()
  try {
    await page.getByRole('main', { name: '项目', exact: true }).locator('button[aria-current="true"]').click({ timeout: 60_000 })
    await page.locator('.canvas').waitFor({ timeout: 60_000 })
    say(`start ${start}: the canvas after ${since()}`)
    if (start === 1) {
      const [width, height] = await page.evaluate(() => [innerWidth, innerHeight])
      began = performance.now()
      await page.mouse.dblclick(width * 0.5, height * 0.95)
      await page.locator('.draft-card').waitFor({ timeout: 20_000 })
      await page.keyboard.type(picture)
      await page.keyboard.press('Enter')
    }
    await page.locator(`.node img[alt="${picture}"]`).first().waitFor({ timeout: 60_000 })
    say(`start ${start}: the picture ${start === 1 ? 'made in' : 'there again after'} ${since()}`)
  } catch (error) {
    failed = true
    say(`start ${start} failed: ${error.message}`)
  }
  await page.screenshot({ path: join(tried, `app-${start}.png`) }).catch((error) => say(`no screenshot: ${error.message}`))
  const running = ps()
  const own = family(running, app.process().pid)
  const others = [...running.keys()].filter((pid) => !earlier.has(pid) && !own.includes(pid))
  say(`start ${start}: the app and what it started, ${own.length}:\n${show(running, own)}`)
  say(`start ${start}: others that are new, ${others.length}:\n${show(running, others)}`)
  if (own.length < 4) {
    failed = true
    say(`start ${start}: that cannot be all of it`)
  }
  began = performance.now()
  try {
    await within(app.close(), 60_000, 'quitting')
    say(`start ${start}: quit in ${since()}`)
  } catch (error) {
    failed = true
    say(`start ${start}: ${error.message}`)
  }
  for (const ms of [0, 500, 3000]) {
    await pause(ms)
    const now = ps()
    const left = [...own, ...others].filter(alive)
    const added = [...now.keys()].filter((pid) => !running.has(pid) && !earlier.has(pid))
    say(`start ${start}: ${left.length} of ${own.length + others.length} left after another ${ms} ms${left.length ? `:\n${show(now, left)}` : ''}`)
    if (added.length) say(`start ${start}: new since then:\n${show(now, added)}`)
    if (ms === 3000 && own.some(alive)) failed = true
  }
}
process.exit(failed ? 1 : 0)
