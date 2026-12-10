import type { Session } from '@picreation/kernel/shared/api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { LocalPort } from '../../../shared/shell'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { PlaceBackContext } from '../../places/stepIn'
import { Store } from '../../store'
import { ConfigPort, ExternalAgents } from './ExternalAgents'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
const createToken = vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return vi.fn()
})
// The desktop app's window, whose shell makes tokens after its native confirmation.
vi.mock(import('../../shell'), async (original) => ({
  ...(await original()),
  shell: { security: { createToken }, localPort: () => new Promise(() => undefined) } as never,
}))
const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))

/**
 * 外部 Agent in the desktop app, with no token given out yet, a step into its place, whose head's 返回 is the last of
 * `backs` the page gave it.
 */
async function section(backs: (() => void)[] = []) {
  vi.spyOn(api, 'devices').mockResolvedValue([])
  const session = { document: { nodes: {}, edges: {} }, runs: [], plugins: { plugins: [] }, preferences: {}, principal: { scopes: [] } }
  const shown = mount(
    <PlaceBackContext value={(go) => (backs.push(go), () => undefined)}>
      <ExternalAgents store={new Store(session as unknown as Session, { state: 'idle' })} />
    </PlaceBackContext>,
  )
  await shown.settle()
  return shown
}

it('whether the client may be asked to confirm is a switch', async () => {
  const shown = await section()
  expect(shown.tagged('button').find((a) => a['aria-label'] === '客户端确认')?.role).toBe('switch')
})

it('a token is not asked for until it has a name', async () => {
  const shown = await section()
  await shown.click('创建访问令牌')
  expect(createToken).not.toHaveBeenCalled()
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  expect(createToken).toHaveBeenCalledWith(expect.objectContaining({ name: 'Claude Code' }))
})

it('the place’s 返回 on a token just made keeps the token on screen and says to copy it before 完成', async () => {
  createToken.mockResolvedValue({ token: 'pc-shown-once' })
  const backs: (() => void)[] = []
  const shown = await section(backs)
  await shown.type('令牌名称', 'Claude Code')
  await shown.click('创建访问令牌')
  await shown.settle(() => backs.at(-1)?.())
  expect(toasted).toHaveBeenCalledWith('访问令牌只显示这一次，复制后点「完成」')
  expect(shown.text()).toContain('pc-shown-once')
})

it.each<[string, LocalPort | null, boolean]>([
  ['in a browser, nothing', null, false],
  ['on the port asked for, nothing', { port: 47620, asked: 47620, listening: 47620 }, false],
  ['on the next free port, that its port is this launch’s only', { port: 47620, asked: 47620, listening: 47621 }, true],
  ['on the next free port the user just set as the port, nothing', { port: 47621, asked: 47620, listening: 47621 }, false],
])('says of an HTTP config’s port, %s', (_, local, warned) => {
  const html = renderToStaticMarkup(<ConfigPort local={local} />)
  expect(html.includes('端口 47620 被占用')).toBe(warned)
  expect(html.includes('临时端口 47621，应用恢复 47620 后需改回')).toBe(warned)
})
