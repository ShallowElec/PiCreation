import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import type { Locator, Page } from '@playwright/test'

type Method = AgentProvider['auth'][number]
type Target = { provider?: string; method?: Method; model?: string }
export type LiveModel = Required<Target>

/** A key always has exactly one destination. Without one, the person can choose in the app. */
export function loginTarget(env: NodeJS.ProcessEnv, hasKey: boolean): Target {
  const provider = env['PICREATION_EVAL_PROVIDER']?.trim() ?? (hasKey ? 'deepseek' : undefined)
  const method = env['PICREATION_EVAL_AUTH']?.trim() ?? (hasKey ? 'api_key' : undefined)
  const model = env['PICREATION_EVAL_MODEL']?.trim()
  if (provider === '' || provider === 'faux') throw new Error('Choose a live PICREATION_EVAL_PROVIDER')
  if (method !== undefined && method !== 'api_key' && method !== 'oauth') throw new Error('PICREATION_EVAL_AUTH must be api_key or oauth')
  if (hasKey && method !== 'api_key') throw new Error('Unset PICREATION_EVAL_KEY for account login')
  return { provider, method, model }
}

/** Never substitute a different account, authentication method or model, including after a restart. */
export function liveModel(providers: readonly AgentProvider[], target: Target): LiveModel {
  const selected = providers.find((p) => p.id === target.provider)
  if (
    !selected ||
    selected.id === 'faux' ||
    selected.refused ||
    !selected.loggedIn ||
    selected.loggedIn !== target.method ||
    !selected.auth.includes(selected.loggedIn)
  )
    throw new Error('The requested provider is not signed in with the selected login method')
  const model = target.model ?? selected.latest
  if (!model || !selected.models.includes(model)) throw new Error(`No matching live model for ${selected.id}; set PICREATION_EVAL_MODEL`)
  return { provider: selected.id, method: selected.loggedIn, model }
}

type Rpc = <T>(name: string, ...args: unknown[]) => Promise<T>
const interactive = 'For multi-step login unset PICREATION_EVAL_KEY and complete the prompts in Settings.'

async function choose(page: Page, settings: Locator, providers: AgentProvider[], target: Target) {
  if (!target.provider) return
  const p = providers.find(({ id }) => id === target.provider)
  if (!p) throw new Error('PICREATION_EVAL_PROVIDER is not available in this installation')
  const method = target.method ?? (p.auth.length === 1 ? p.auth[0] : undefined)
  if (method && !p.auth.includes(method)) throw new Error(`${p.id} does not support ${method} login`)
  await settings.getByRole('button', { name: '选择登录提供商', exact: true }).click()
  await page.getByLabel('搜索提供商', { exact: true }).fill(p.id)
  await page.locator(`[data-provider-id="${p.id}"]`).click()
  if (method)
    await settings
      .locator(`[data-login-provider="${p.id}"]`)
      .getByRole('button', { name: method === 'oauth' ? '账号登录' : 'API 密钥登录', exact: true })
      .click()
}

// Keep the key out of keystrokes and locators. Never answer a question from another provider, page or workflow.
async function answerKey(page: Page, settings: Locator, provider: string, client: string, key: string) {
  const dialog = settings.getByRole('alertdialog')
  await dialog.waitFor()
  const answered = await page.evaluate(
    async ({ provider, client, key }) => {
      const headers = { 'content-type': 'application/json', 'x-picreation-client': client }
      const state = await fetch('rpc/session', { method: 'POST', headers, body: '[]' })
      if (!state.ok) return false
      const { asks } = (await state.json()) as Session
      const ask = asks.find((a) => a.origin.kind === 'login' && a.origin.provider === provider && a.client === client)
      if (ask?.fields?.['value']?.type !== 'secret') return false
      const answer = { action: 'accept', values: { value: key } }
      return (await fetch('rpc/answerAsk', { method: 'POST', headers, body: JSON.stringify([ask.id, answer]) })).ok
    },
    { provider, client, key },
  )
  if (!answered) throw new Error(interactive)
}

/** Leave all OAuth steps, choices and extra fields with Pi's normal, page-bound login interaction. */
export async function signIn(page: Page, rpc: Rpc, target: Target, key?: string): Promise<LiveModel> {
  await page.keyboard.press('/')
  await page.getByRole('button', { name: '去设置', exact: true }).click()
  const settings = page.getByRole('region', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '选择登录提供商', exact: true }).waitFor()
  const { providers } = await rpc<AgentState>('agentState')
  const timeout = key ? 30_000 : 10 * 60_000
  const login = async () => {
    const [request] = await Promise.all([page.waitForRequest('**/rpc/agentLogin', { timeout }), choose(page, settings, providers, target)])
    // Only agentLogin has this shape. Never inspect answerAsk traffic, browser links or tokens.
    const [provider, method] = request.postDataJSON() as [string, Method]
    const p = providers.find((candidate) => candidate.id === provider)
    if (
      !p ||
      p.id === 'faux' ||
      !p.auth.includes(method) ||
      (target.provider && target.provider !== provider) ||
      (target.method && target.method !== method)
    )
      throw new Error('Login did not match the requested live provider and method')
    let result = request.response()
    if (key) {
      const client = request.headers()['x-picreation-client']
      if (!client || provider !== target.provider || method !== 'api_key') throw new Error('Unbound API key prompt')
      await answerKey(page, settings, provider, client, key)
      const extra = settings.getByRole('alertdialog').filter({ hasNot: page.getByLabel('API 密钥', { exact: true }) })
      result = Promise.race([
        result,
        extra.waitFor({ timeout }).then(() => {
          throw new Error(interactive)
        }),
      ])
    }
    if (!(await result)?.ok()) throw new Error(`Login cancelled or refused by ${p.name}`)
    return liveModel((await rpc<AgentState>('agentState')).providers, { provider, method, model: target.model })
  }
  const left = settings.waitFor({ state: 'hidden', timeout }).then(
    () => {
      throw new Error('Login cancelled by leaving Settings')
    },
    () => {
      throw new Error(key ? `API key login did not finish. ${interactive}` : 'The login window closed or the login expired')
    },
  )
  const selected = await Promise.race([login(), left])
  await settings.getByRole('button', { name: '返回', exact: true }).click()
  await settings.waitFor({ state: 'hidden' })
  return selected
}
