import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ActivityPage } from '@picreation/kernel/shared/activity'
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { newHome, openCurrentProject, PROBING, start, test, trackUntraced } from '../app'
import { startAttempt, writeEvidence, type Progress } from './evidence'
import { liveModel, loginTarget, signIn, type LiveModel } from './login'
import { measure } from './metrics'

// Keep login outside traces and the environment inherited by Electron and its plugin processes.
const key = process.env['PICREATION_EVAL_KEY']
if (process.env['TEST_WORKER_INDEX'] !== undefined) delete process.env['PICREATION_EVAL_KEY']

// A serial worker can reuse the app's own vault without copying credentials or borrowing a personal profile.
let signedIn: { home: string; target: LiveModel } | undefined

/** Between scenarios only, after Electron exits. Leave the encrypted vault and Chromium's key material in place. */
function archiveScenario(home: string, data: string): boolean {
  const previous = readdirSync(data).filter((file) => !['credentials.bin', 'credentials.keychain', 'Local State'].includes(file))
  if (!previous.length) return true
  if (previous.includes('kernel.json')) throw new Error('The previous kernel has not released the profile')
  if (previous.includes('machines.json')) {
    const { machines } = JSON.parse(readFileSync(join(data, 'machines.json'), 'utf8')) as {
      machines: Pick<MachineInfo, 'billed' | 'session'>[]
    }
    // An explicit decision to quit with a rental running is not permission to forget it.
    if (machines.some((m) => m.billed && m.session)) return false
  }
  // Never put a profile in a project's tree or in the report. newHome cleans up the whole worker at exit.
  const archive = mkdtempSync(join(home, 'previous-'))
  for (const file of previous) renameSync(join(data, file), join(archive, file))
  return true
}

export function prepareScenario(home: string, live: boolean) {
  const data = join(home, 'user-data')
  try {
    mkdirSync(data, { recursive: true })
    if (!live || archiveScenario(home, data)) {
      // Without a fresh root the kernel can reopen the default project even when lastProject is absent.
      const projects = live ? mkdtempSync(join(home, 'scenario-')) : undefined
      writeFileSync(join(data, 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING, projects }))
      return
    }
  } catch {
    // Filesystem errors and malformed records can disclose the profile or worker addresses.
    throw new Error('Could not isolate the temporary evaluation profile. Check the previous run and available disk space.')
  }
  throw new Error('A previous rental may still be billing. Verify release with the provider and confirm it in the app before continuing.')
}

/** Record what the window actually showed, independently of tool events and of the assistant's reply. */
async function watch(page: Page, since: number) {
  return page.evaluateHandle((since) => {
    const shown: { ms: number; workspace: string; status: string }[] = []
    let frame = 0
    const sample = () => {
      frame = 0
      const workspace =
        document.querySelector('main[aria-label]')?.getAttribute('aria-label') ?? (document.querySelector('.canvas') ? '画布' : '')
      const status = Array.from(document.querySelectorAll<HTMLElement>('.agent-status, .at-work-button, .creation-glance'))
        .filter((el) => el.offsetWidth && el.offsetHeight)
        .map((el) => el.innerText.trim())
        .join(' · ')
      const last = shown.at(-1)
      if (workspace !== last?.workspace || status !== last.status) shown.push({ ms: Date.now() - since, workspace, status })
    }
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(sample)
    })
    observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label'],
    })
    sample()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      sample()
      return shown
    }
  }, since)
}

export class Trial {
  private readonly info = test.info()
  readonly live = this.info.project.name === 'live'
  readonly home = this.live && signedIn ? signedIn.home : newHome()
  readonly checks: { label: string; ok: boolean }[] = []
  readonly turns: object[] = []
  readonly evidence: Record<string, unknown> = {}
  page!: Page
  private app?: ElectronApplication
  private readonly path = this.info.outputPath('trial.json')
  private readonly lifecycle: object[] = []
  private readonly failures: { step: string; error: unknown }[] = []
  private ready = false
  private finished = false
  private publish?: (progress: Progress) => void

  // The worker may disappear before finally runs. Never ask the renderer for a checkpoint.
  private checkpoint(progress?: Progress) {
    try {
      writeEvidence(
        this.path,
        {
          mode: this.live ? 'live' : 'replay',
          scenario: this.info.title,
          attempt: this.info.repeatEachIndex + 1,
          workerPid: process.pid,
          updatedAt: Date.now(),
          ready: this.ready,
          finished: this.finished,
          checks: this.checks,
          turns: this.turns,
          lifecycle: this.lifecycle,
          failures: this.failures.map(({ step, error }) => ({
            step,
            name: error instanceof Error ? error.name : undefined,
            message: this.ready && error instanceof Error ? error.message : undefined,
          })),
          ...this.evidence,
        },
        key,
      )
      if (progress) this.publish?.(progress)
    } catch (error) {
      this.failures.push({ step: 'checkpoint', error })
    }
  }

  /** A failed observation fails the trial too, but must never replace an earlier error. */
  async collect<T>(step: string, read: () => Promise<T>) {
    try {
      return await read()
    } catch (error) {
      this.failures.push({ step, error })
      return undefined
    }
  }

  private requireSuccess() {
    const first = this.failures[0]
    if (!first) return
    const { error } = first
    if (key && error instanceof Error && (error.message.includes(key) || error.stack?.includes(key))) {
      const safe = new Error(error.message.replaceAll(key, '[redacted]'))
      if (error.stack) safe.stack = error.stack.replaceAll(key, '[redacted]')
      throw safe
    }
    if (key && typeof error === 'string') throw new Error(error.replaceAll(key, '[redacted]'))
    throw error
  }

  output(name: string) {
    return this.info.outputPath(name)
  }

  async rpc<T>(name: string, ...args: unknown[]): Promise<T> {
    return this.page.evaluate(
      async ({ name, args }) => {
        const response = await fetch(`rpc/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args),
        })
        if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
        return (await response.json()) as T
      },
      { name, args },
    )
  }

  async reopen() {
    await this.app?.close()
    this.app = await start(
      this.home,
      {
        PICREATION_FAKE_BACKEND: '',
        PICREATION_FAKE_AGENT: this.live ? '' : '1',
        PICREATION_AGENT_REPLAY: this.live ? '' : join(this.home, 'actions.json'),
      },
      this.live && !key && !signedIn,
    )
    const app = this.app
    const child = app.process()
    const context = app.context()
    let page = app.windows()[0]
    const record = (event: string) => {
      this.lifecycle.push({
        event,
        at: Date.now(),
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        contextClosed: context.isClosed(),
        windows: app.windows().length,
        windowClosed: page?.isClosed(),
      })
      this.checkpoint()
    }
    trackUntraced(app, () => record('close-requested'))
    child.once('exit', () => record('process-exit'))
    context.once('close', () => record('context-closed'))
    app.once('close', () => record('app-closed'))
    record('launched')
    page = await app.firstWindow()
    this.page = page
    page.once('close', () => record('window-closed'))
    page.once('crash', () => record('window-crashed'))
    record('window-opened')
    await this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900))
    await openCurrentProject(this.page)
    return this.page
  }

  private async login() {
    const target = signedIn
      ? liveModel((await this.rpc<AgentState>('agentState')).providers, signedIn.target)
      : await signIn(this.page, this.rpc.bind(this), loginTarget(process.env, !!key), key).catch(() => {
          // The provider or browser error can include the account or callback URL.
          throw new Error('Live login cancelled or failed. Check the provider and model. For multi-step login unset PICREATION_EVAL_KEY.')
        })
    const { provider, model, method } = target
    await this.rpc('savePreferences', { agent: { provider, model } })
    signedIn = { home: this.home, target }
    this.evidence['login'] = { provider, model, method }
  }

  async run(scenario: (t: Trial) => Promise<void>) {
    if (this.info.retry) throw new Error('Refusing an automatic retry of a creation trial')
    this.publish = startAttempt(this.info, this.path)
    this.checkpoint({ status: 'unfinished', ready: false })
    this.requireSuccess()
    this.info.attachments.push({ name: 'trial', path: this.path, contentType: 'application/json' })
    try {
      if (this.live && !key && !signedIn) {
        if (process.platform === 'linux' && !process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY'])
          throw new Error('Interactive Pi login needs a desktop. Use PICREATION_EVAL_KEY for unattended API key login.')
        console.log('请在评测窗口的「设置 › Agent」中登录。成功后将自动开始真实创作评测，可能产生费用。取消登录或关闭窗口即可中止。')
      }
      prepareScenario(this.home, this.live)
      await this.reopen()
      if (this.live) await this.login()
      const { app, preferences } = await this.rpc<Session>('session')
      if (this.live && (preferences.agent.provider !== signedIn?.target.provider || preferences.agent.model !== signedIn?.target.model))
        throw new Error('The app did not select the requested live provider and model')
      this.evidence['environment'] = { version: app.version, agent: this.live ? preferences.agent : 'scripted', motion: preferences.motion }
      this.ready = true
      this.checkpoint({ ready: true })
      this.requireSuccess()
      await scenario(this)
      this.finished = !this.info.errors.length && !this.failures.length
    } catch (error) {
      if (this.failures[0]?.error !== error) this.failures.unshift({ step: this.ready ? 'scenario' : 'setup', error })
    }
    this.checkpoint()
    if (this.ready && !this.page.isClosed() && !this.finished) await this.collect('screenshot', () => this.capture('failure'))
    const app = this.app
    if (app) await this.collect('close', () => app.close())
    this.checkpoint({ status: !this.ready ? 'setup-error' : this.finished && !this.failures.length ? 'passed' : 'failed' })
    this.requireSuccess()
  }

  check(label: string, ok: boolean) {
    this.checks.push({ label, ok })
    this.checkpoint()
    expect.soft(ok, label).toBe(true)
  }

  async capture(label: string) {
    await this.page.screenshot({ path: this.output(`${label}.png`) })
  }

  /** Visibility in the viewport alone cannot exclude a floating sheet covering the edit. Never scroll the target into view. */
  async visible(target: Locator) {
    return target.evaluate((el) => {
      const r = el.getBoundingClientRect()
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || r.width < 1 || r.height < 1) return false
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return false
      return [
        [0.5, 0.5],
        [0.1, 0.2],
        [0.9, 0.8],
      ].every(([x, y]) => el.contains(document.elementFromPoint(r.left + x! * r.width, r.top + y! * r.height)))
    })
  }

  async turn(label: string, prompt: string, calls: [string, object][]) {
    const page = this.page
    // Following an edit across pages folds the old line. It is still visible, but inert until it unmounts.
    const line = page.locator('.agent-line:not([inert])').getByRole('textbox', { name: '让 Agent 做', exact: true })
    if (!(await line.isVisible())) {
      // An empty canvas gives the first picture's prompt focus. A slash there is text, not a shortcut.
      const button = page.getByRole('button', { name: '问小派 /', exact: true })
      if (await button.isVisible()) await button.click()
      else await page.keyboard.press('/')
    }
    if (!this.live) writeFileSync(join(this.home, 'actions.json'), JSON.stringify(calls))
    await line.fill(prompt)
    const since = Date.now()
    const screen = await watch(page, since)
    const record = { label, prompt, startedAt: since }
    this.turns.push(record)
    // Until the response is durably recorded, a lost window or runner cannot tell whether Enter reached the kernel.
    this.checkpoint({ submission: 'uncertain' })
    this.requireSuccess()
    let turn: string | undefined
    let history: ActivityPage | undefined
    try {
      const [response] = await Promise.all([page.waitForResponse('**/rpc/agentPrompt'), line.press('Enter')])
      if (!response.ok()) throw new Error(`Agent refused ${label}: HTTP ${response.status()}`)
      turn = ((await response.json()) as { turn: string }).turn
      if (!turn) throw new Error(`Missing turn id for ${label}`)
      Object.assign(record, { turn })
      this.checkpoint({ submission: 'submitted', submitted: this.turns.length })
      let lastProgress = 0
      let state: AgentState
      await expect
        .poll(
          async () => {
            state = await this.rpc<AgentState>('agentState')
            const now = Date.now()
            if (now - lastProgress >= 5000) {
              const active = state.running.find((r) => r.turn === turn)
              if (active) {
                Object.assign(record, {
                  lastStatus: active.status,
                  elapsedMs: now - since,
                  estimatedCost: this.live ? active.spent : undefined,
                })
                this.checkpoint()
                lastProgress = now
              }
            }
            return state.receipts.some((r) => r.turn === turn) || (await page.locator('.at-work-ask, .ask').first().isVisible())
          },
          { timeout: this.live ? 240_000 : 30_000 },
        )
        .toBe(true)
      const receipt = state!.receipts.find((r) => r.turn === turn)
      const outcome = receipt?.outcome ?? 'needs-input'
      Object.assign(record, {
        outcome,
        failure: receipt?.failure,
        estimatedCost: this.live ? receipt?.total : undefined,
        elapsedMs: Date.now() - since,
      })
      expect(outcome, label).toBe('done')
    } catch (error) {
      this.failures.push({ step: 'turn', error })
    }
    this.checkpoint()
    if (!page.isClosed()) {
      const shown = await this.collect('window', () => screen.evaluate((finish) => finish()))
      Object.assign(record, { shown })
      await this.collect('dispose', () => screen.dispose())
    }
    if (turn && !page.isClosed()) {
      const id = turn
      history = await this.collect('activity', async () => {
        const activity = await this.rpc<ActivityPage>('activity', { limit: 500 })
        Object.assign(record, measure(activity.entries, id, since))
        return activity
      })
    }
    this.checkpoint()
    this.requireSuccess()
    if (!history || (history.more && history.entries.at(-1)!.at >= since)) throw new Error('Incomplete turn history')
    const observed = history.entries.filter((e) => e.turn === turn && e.kind === 'tool')
    if (!this.live) {
      const failures = observed.filter((e) => e.outcome !== 'done').map(({ tool, reason, detail }) => ({ tool, reason, detail }))
      expect(failures, `Replay failed in ${label}`).toEqual([])
    }
    return observed
  }
}
