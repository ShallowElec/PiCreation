import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ActivityPage } from '@picreation/kernel/shared/activity'
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { newHome, openCurrentProject, PROBING, start, test } from '../app'
import { measure } from './metrics'

// Keep login outside traces and the environment inherited by Electron and its plugin processes.
const key = process.env['PICREATION_EVAL_KEY']
if (process.env['TEST_WORKER_INDEX'] !== undefined) delete process.env['PICREATION_EVAL_KEY']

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
  readonly live = test.info().project.name === 'live'
  readonly home = newHome()
  readonly checks: { label: string; ok: boolean }[] = []
  readonly turns: object[] = []
  readonly evidence: Record<string, unknown> = {}
  page!: Page
  private app?: ElectronApplication
  private client?: string

  output(name: string) {
    return test.info().outputPath(name)
  }

  async rpc<T>(name: string, ...args: unknown[]): Promise<T> {
    return this.page.evaluate(
      async ({ name, args, client }) => {
        const response = await fetch(`rpc/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(client && { 'x-picreation-client': client }) },
          body: JSON.stringify(args),
        })
        if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
        return (await response.json()) as T
      },
      { name, args, client: this.client },
    )
  }

  async reopen() {
    await this.app?.close()
    this.client = undefined
    this.app = await start(this.home, {
      PICREATION_FAKE_BACKEND: '',
      PICREATION_FAKE_AGENT: this.live ? '' : '1',
      PICREATION_AGENT_REPLAY: this.live ? '' : join(this.home, 'actions.json'),
    })
    this.page = await this.app.firstWindow()
    await this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900))
    await openCurrentProject(this.page)
    return this.page
  }

  private async login() {
    const provider = process.env['PICREATION_EVAL_PROVIDER'] ?? 'deepseek'
    const page = this.page
    await page.keyboard.press('/')
    await page.getByRole('button', { name: '去设置', exact: true }).click()
    const settings = page.getByRole('region', { name: '设置', exact: true })
    await settings.getByLabel('搜索提供商').fill(provider)
    const [request] = await Promise.all([
      page.waitForRequest('**/rpc/agentLogin'),
      settings.getByRole('button', { name: 'API 密钥登录', exact: true }).click(),
    ])
    this.client = request.headers()['x-picreation-client']
    await settings.getByRole('alertdialog').getByLabel('API 密钥').waitFor()
    const { asks } = await this.rpc<Session>('session')
    const ask = asks.find((a) => a.origin.kind === 'login' && a.origin.provider === provider && a.client === this.client)
    if (!ask || ask.fields?.['value']?.type !== 'secret') throw new Error(`Missing API key prompt for ${provider}`)
    await this.rpc('answerAsk', ask.id, { action: 'accept', values: { value: key } })
    await expect(settings.getByText('已登录', { exact: true })).toBeVisible()
    const signedIn = (await this.rpc<AgentState>('agentState')).providers.find((p) => p.id === provider && p.loggedIn === 'api_key')
    const model = process.env['PICREATION_EVAL_MODEL'] ?? signedIn?.latest
    if (!model || !signedIn?.models.includes(model) || provider === 'faux') throw new Error(`No matching live model for ${provider}`)
    await this.rpc('savePreferences', { agent: { provider, model } })
    await settings.getByRole('button', { name: '返回', exact: true }).click()
    await expect(settings).toBeHidden()
  }

  async run(scenario: (t: Trial) => Promise<void>) {
    const info = test.info()
    const mode = this.live ? 'live' : 'replay'
    let ready = false
    let finished = false
    try {
      if (this.live && !key)
        throw new Error(
          'Live creation requires PICREATION_EVAL_KEY; no scripted fallback. Use pnpm eval:creation:replay for offline checks.',
        )
      mkdirSync(join(this.home, 'user-data'))
      writeFileSync(join(this.home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
      await this.reopen()
      if (this.live) await this.login()
      const { app, preferences } = await this.rpc<Session>('session')
      this.evidence['environment'] = { version: app.version, agent: this.live ? preferences.agent : 'scripted', motion: preferences.motion }
      ready = true
      await scenario(this)
      finished = !info.errors.length
    } finally {
      try {
        if (ready && !this.page.isClosed() && !finished) await this.capture('failure')
      } finally {
        const path = this.output('trial.json')
        writeFileSync(
          path,
          JSON.stringify(
            { mode, attempt: info.repeatEachIndex + 1, ready, finished, checks: this.checks, turns: this.turns, ...this.evidence },
            null,
            2,
          ),
        )
        info.attachments.push({ name: 'trial', path, contentType: 'application/json' })
        await this.app?.close()
      }
    }
  }

  check(label: string, ok: boolean) {
    this.checks.push({ label, ok })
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
    const line = page.getByRole('textbox', { name: '让 Agent 做', exact: true })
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
    const record = { label, prompt }
    this.turns.push(record)
    let turn: string | undefined
    let history: ActivityPage | undefined
    try {
      const [response] = await Promise.all([page.waitForResponse('**/rpc/agentPrompt'), line.press('Enter')])
      if (!response.ok()) throw new Error(`Agent refused ${label}: HTTP ${response.status()}`)
      turn = ((await response.json()) as { turn: string }).turn
      let state: AgentState
      await expect
        .poll(
          async () => {
            state = await this.rpc<AgentState>('agentState')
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
    } finally {
      const shown = await screen.evaluate((finish) => finish())
      await screen.dispose()
      Object.assign(record, { shown })
      if (turn) {
        history = await this.rpc<ActivityPage>('activity', { limit: 500 })
        Object.assign(record, measure(history.entries, turn, since))
      }
    }
    if (!history || (history.more && history.entries.at(-1)!.at >= since)) throw new Error('Incomplete turn history')
    if (!this.live) {
      const failures = history.entries
        .filter((e) => e.turn === turn && e.kind === 'tool' && e.outcome !== 'done')
        .map(({ tool, reason, detail }) => ({ tool, reason, detail }))
      expect(failures, `Replay failed in ${label}`).toEqual([])
    }
  }
}
