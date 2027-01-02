import type { Session } from '@picreation/kernel/shared/api'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'

// The page reads the location at import. React checks the window for a focused iframe on each commit, and `act` warns
// unless told it runs in a test. Whether the window has a shell is up to each case, before it loads the page's modules.
vi.hoisted(() => {
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const shell = {
  reveal: vi.fn((_path: string) => Promise.resolve()),
  checkUpdates: vi.fn(() => Promise.resolve()),
  previous: () => Promise.resolve(null),
  localPort: () => Promise.resolve({ port: 47800, asked: 47800, listening: 47800 }),
  versions: { electron: '1', chromium: '1' },
}

/** What `render` draws in a browser's page or, with `desktop`, in the desktop app's. */
async function page(render: () => Promise<ReactNode>, desktop: boolean) {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, ...(desktop ? { picreationShell: shell } : {}) })
  const { mount } = await import('../fakeDom')
  const shown = mount(await render())
  await shown.settle()
  return shown
}

/** The 通用 section's 关于 with nothing to update yet. */
async function about() {
  const [{ About }, { Store }] = await Promise.all([import('./settings/About'), import('../store')])
  const session = {
    runs: [],
    principal: { scopes: ['view', 'own', 'admin'] },
    preferences: {},
    app: { name: 'PiCreation', version: '1.0.0' },
  }
  return <About store={new Store(session as unknown as Session, { state: 'idle' })} />
}

const reveal = async (props: { link?: string; tip?: string } = {}) => {
  const { Reveal } = await import('./Reveal')
  return <Reveal path="/projects/灯塔" {...props} />
}

const revealed = () => expect(shell.reveal).toHaveBeenCalledWith('/projects/灯塔')
const needs = /^需桌面版：/

it.each<[string, () => Promise<ReactNode>, string, RegExp, () => void]>([
  ['在文件夹中显示 as an icon button', () => reveal(), '在文件夹中显示', needs, revealed],
  ['在文件夹中显示 as a link', () => reveal({ link: 'link' }), '在文件夹中显示', needs, revealed],
  [
    "a model's location, its path the tip",
    () => reveal({ tip: '/projects/灯塔' }),
    '/projects/灯塔',
    /^\/projects\/灯塔；需桌面版：浏览器无法打开文件夹$/,
    revealed,
  ],
  ['检查更新 in 关于', about, '检查更新', needs, () => expect(shell.checkUpdates).toHaveBeenCalled()],
])('a desktop-only control is marked in a browser and works in the desktop app: %s', async (_, render, name, tip, done) => {
  const browser = await page(render, false)
  const marked = browser.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(browser.said()).toContain(name)
  expect(marked).toHaveLength(1)
  expect(marked[0]?.['data-tip']).toMatch(tip)
  expect(marked[0]?.['aria-description']).toMatch(/^需桌面版：[^；]*$/)

  const desktop = await page(render, true)
  expect(desktop.tagged('button').some((b) => b['aria-disabled'])).toBe(false)
  await desktop.click(name)
  done()
})

it.each([
  ['as an icon button', {}, '不支持：文件在服务器上'],
  ['as a model’s location', { tip: '/srv/models/flux.safetensors' }, '/srv/models/flux.safetensors；不支持：文件在服务器上'],
])(
  '在文件夹中显示 in a desktop window on a server is marked as on the server, not as needing the desktop app: %s',
  async (_, props, tip) => {
    vi.resetModules()
    vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server' } })
    const { mount } = await import('../fakeDom')
    const server = mount(await reveal(props))
    const marked = server.tagged('button').filter((b) => b['aria-disabled'] === 'true')
    expect(marked).toHaveLength(1)
    expect(marked[0]?.['data-tip']).toBe(tip)
  },
)

it("本机连接's port is marked in a browser and is a field in the desktop app", async () => {
  const connection = async () => {
    const { LocalConnection } = await import('./settings/LocalConnection')
    return <LocalConnection />
  }

  const browser = await page(connection, false)
  const marked = browser.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(marked.map((b) => [b['aria-label'], b['data-tip']])).toEqual([['本机端口', '需桌面版：命令行启动时用 --port 指定']])

  const desktop = await page(connection, true)
  expect(desktop.tagged('button')).toEqual([])
  expect(desktop.tagged('input').map((i) => i['aria-label'])).toEqual(['本机端口'])
})

it('检查更新 in a desktop window on a server is marked as not checked there, not as needing the desktop app', async () => {
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server' } })
  const { mount } = await import('../fakeDom')
  const server = mount(await about())
  const marked = server.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(marked.map((b) => [b['aria-label'], b['data-tip']])).toEqual([['检查更新', '不支持：连着服务器时不检查更新，回到本机再检查']])
})

it('a browser on a server marks 检查更新 and 在文件夹中显示 as the desktop window there does, not as needing the desktop app', async () => {
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  const [{ mount }, { OnServer }, { Store }, { About }, { Reveal }] = await Promise.all([
    import('../fakeDom'),
    import('../ui/labels'),
    import('../store'),
    import('./settings/About'),
    import('./Reveal'),
  ])
  const session = { runs: [], principal: { scopes: ['view', 'own'] }, preferences: {}, app: { name: 'PiCreation', version: '1.0.0' } }
  const store = new Store({ ...session, server: { name: '机房', role: 'member' } } as unknown as Session, { state: 'idle' })
  const shown = mount(
    <OnServer value>
      <About store={store} />
      <Reveal path="./projects/灯塔" />
    </OnServer>,
  )
  const marked = shown.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(marked.map((b) => b['data-tip'])).toEqual(['不支持：连着服务器时不检查更新', '不支持：文件在服务器上'])
})

it.each([
  ['in a browser', {}],
  ['in a desktop window', { picreationShell: { kernel: 'server' } }],
])("a server's page leaves this computer's 本机连接 and 远程访问 out of 通用 %s", async (_, given) => {
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, ...given })
  const [{ mount }, { General }, { Store }] = await Promise.all([import('../fakeDom'), import('./settings/General'), import('../store')])
  const session = {
    runs: [],
    principal: { scopes: ['view', 'own', 'admin'] },
    preferences: {},
    app: { name: 'PiCreation', version: '1.0.0' },
    project: { dir: '/projects/灯塔' },
    models: { models: [], folders: [], found: [] },
    plugins: { plugins: [], problems: [], allowsUnlisted: false },
    server: { name: '机房', role: 'owner' },
  }
  const general = mount(<General store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await general.settle()
  expect(general.text()).toContain('软件更新')
  expect(['本机连接', '允许其他设备访问', '生成配对码', '启用协作'].filter((shown) => general.text().includes(shown))).toEqual([])
})
