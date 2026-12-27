/** Exercise the real login surface without starting a model request or following an authorization link. */
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import { expect } from '@playwright/test'
import { openCurrentProject, start, test, trackUntraced } from './app'
import { liveModel, loginTarget, signIn } from './creation/login'
import { prepareScenario, Trial } from './creation/trial'

async function launch(trial = new Trial()) {
  prepareScenario(trial.home, true)
  return reopen(trial)
}

async function reopen(trial: Trial) {
  const app = await start(trial.home, { PICREATION_FAKE_AGENT: '' })
  trackUntraced(app, () => undefined)
  trial.page = await app.firstWindow()
  await openCurrentProject(trial.page)
  return { trial, app }
}

test('the evaluation can cancel Codex before browser or device authorization without logging in elsewhere', async () => {
  const { trial: t } = await launch()
  const pending = signIn(t.page, t.rpc.bind(t), { provider: 'openai-codex', method: 'oauth' })
  const cancelled = expect(pending).rejects.toThrow(/cancelled/)
  const ask = t.page.getByRole('alertdialog', { name: '登录 OpenAI Codex' })
  await expect(ask.getByText('登录方式', { exact: true })).toBeVisible()
  await expect(ask.getByRole('radio', { name: '浏览器登录' })).toBeVisible()
  await ask.getByRole('radio', { name: '设备码登录' }).click()
  await expect(ask.getByRole('radio', { name: '设备码登录' })).toBeChecked()
  await expect(t.page.locator('[data-login-provider]')).toHaveCount(1)
  await ask.getByRole('button', { name: /取消/ }).click()
  await cancelled
  const state = await t.rpc<AgentState>('agentState')
  expect(state.providers.filter((p) => p.login || p.loggedIn)).toEqual([])
  expect(state.running).toEqual([])
})

test('the Codex link can be copied without submitting the callback or closing the login card', async () => {
  const { trial: t, app } = await launch()
  const login = signIn(t.page, t.rpc.bind(t), { provider: 'openai-codex', method: 'oauth' })
  const cancelled = expect(login).rejects.toThrow(/cancelled/)
  const ask = t.page.getByRole('alertdialog', { name: '登录 OpenAI Codex' })
  await ask.getByRole('radio', { name: '浏览器登录' }).click()
  await ask.getByRole('button', { name: '继续' }).click()
  const copy = ask.getByRole('button', { name: '复制 OAuth 链接' })
  await copy.press('Enter')
  await expect
    .poll(() =>
      app.evaluate(async ({ clipboard }) => {
        const url = URL.parse(await clipboard.readText())
        return url?.protocol === 'https:' && url.searchParams.has('state') && url.searchParams.has('redirect_uri')
      }),
    )
    .toBe(true)
  await expect(ask.getByRole('textbox', { name: '跳转后的网址或授权码' })).toHaveValue('')
  await expect(ask.getByRole('link')).toHaveCount(0)
  await ask.getByRole('button', { name: /取消/ }).click()
  await cancelled
})

async function keyTrial() {
  const { trial, app: first } = await launch()
  // An unnamed, empty project has no card to reopen.
  await trial.rpc('renameProject', '离线登录检查')
  const previous = (await trial.rpc<Session>('session')).project.dir
  const target = loginTarget({ PICREATION_EVAL_PROVIDER: 'deepseek' }, true)
  const model = await signIn(trial.page, trial.rpc.bind(trial), target, 'offline-test-input')
  expect(model).toMatchObject({ provider: 'deepseek', method: 'api_key' })
  await first.close()
  return { trial, previous, model }
}

test('an unattended evaluation can reopen its API key login within the same scenario', async () => {
  const { trial, previous, model } = await keyTrial()
  await reopen(trial)
  expect((await trial.rpc<Session>('session')).project.dir).toBe(previous)
  const state = await trial.rpc<AgentState>('agentState')
  expect(liveModel(state.providers, model)).toEqual(model)
  expect(state.receipts).toEqual([])
})

test('a new scenario needs the key again for exactly the chosen provider', async () => {
  const { trial, previous, model } = await keyTrial()
  await launch(trial)
  expect((await trial.rpc<Session>('session')).project.dir).not.toBe(previous)
  const state = await trial.rpc<AgentState>('agentState')
  expect(state.providers.filter((p) => p.loggedIn)).toEqual([])
  expect(state.receipts).toEqual([])
  expect(await signIn(trial.page, trial.rpc.bind(trial), model, 'offline-test-input')).toEqual(model)
})

test('unattended key login stops instead of filling an additional account field', async () => {
  const { trial: t } = await launch()
  const target = loginTarget({ PICREATION_EVAL_PROVIDER: 'cloudflare-workers-ai' }, true)
  await expect(signIn(t.page, t.rpc.bind(t), target, 'offline-test-input')).rejects.toThrow(/multi-step/)
  await expect(t.page.getByRole('alertdialog').getByRole('textbox', { name: 'Cloudflare 账号 ID' })).toHaveValue('')
})

test('manual login can select a provider and complete its key and account fields in the existing settings panel', async () => {
  const { trial: t } = await launch()
  const page = t.page
  const signedIn = signIn(page, t.rpc.bind(t), {})
  await page.getByRole('button', { name: '选择登录提供商', exact: true }).click()
  const search = page.getByLabel('搜索提供商', { exact: true })
  await search.fill('cloudflare-workers-ai')
  await search.press('Enter')
  await expect(page.locator('[data-login-provider="cloudflare-workers-ai"]')).toBeVisible()
  await page.getByRole('button', { name: 'API 密钥登录', exact: true }).click()
  const ask = page.getByRole('alertdialog')
  await ask.getByLabel('API 密钥', { exact: true }).fill('offline-test-input')
  await ask.getByRole('button', { name: /继续/ }).click()
  await ask.getByRole('textbox', { name: 'Cloudflare 账号 ID' }).fill('offline-account')
  await ask.getByRole('button', { name: /继续/ }).click()
  await expect(signedIn).resolves.toMatchObject({ provider: 'cloudflare-workers-ai', method: 'api_key' })
})
