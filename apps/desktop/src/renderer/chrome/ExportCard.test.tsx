import type { LanShareState } from '@picreation/kernel/shared/admin'
import type { Session } from '@picreation/kernel/shared/api'
import type { ShareInfo } from '@picreation/kernel/shared/delivery'
import { IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { SERVER_SAVES_VERSION } from '../../shared/shell'
import { mount } from '../fakeDom'

// The page reads the location at import: the desktop app's window and a browser on this machine reach the kernel at its
// loopback address. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in
// a test.
vi.hoisted(() => {
  vi.stubGlobal('location', { hostname: '127.0.0.1', host: '127.0.0.1:47620', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const OFF: LanShareState = { enabled: false, port: 47630, urls: [], networks: {} }
const ON: LanShareState = { enabled: true, port: 47630, urls: ['http://192.168.1.5:47630/'], networks: {} }
const SHARE: ShareInfo = { id: 'abc', key: 'key', title: '作品', created: 0, views: 0, pictures: [] }
const SWITCH = '允许局域网打开分享链接'

/**
 * The share card over the canvas with one link given out, opened as the settings search opens it, in the desktop app's
 * window with `shell`, else in a browser's page; `owner` names the person who shared the project, on a server.
 */
async function shareCard({ shell, owner, nodes = {} }: { shell?: object; owner?: string; nodes?: object } = {}) {
  vi.resetModules()
  // The card listens on the window for Escape and places itself in the window's size; the address chip's menu too.
  const nothing = () => undefined
  const onWindow: { type: string; listener: (event: object) => void }[] = []
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => onWindow.push({ type, listener }),
    removeEventListener: (type: string, listener: (event: object) => void) => {
      const at = onWindow.findIndex((l) => l.type === type && l.listener === listener)
      if (at !== -1) onWindow.splice(at, 1)
    },
    ...(shell ? { picreationShell: shell } : {}),
  })
  const writeText = vi.fn((_text: string) => Promise.resolve())
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 1000)
  vi.stubGlobal(
    'DOMRect',
    class {
      constructor(x = 0, y = 0, width = 0, height = 0) {
        Object.assign(this, { x, y, width, height })
      }
    },
  )
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', nothing)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = nothing
      disconnect = nothing
    },
  )
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText } })
  const [{ DeliveryHost, openShares }, { Finder }, { Store }, { api }] = await Promise.all([
    import('./ExportCard'),
    import('./settings/Finder'),
    import('../store'),
    import('../bridge'),
  ])
  const list = vi.spyOn(api, 'listShares').mockResolvedValue([SHARE])
  const revoke = vi.spyOn(api, 'revokeShare').mockResolvedValue(undefined)
  vi.spyOn(api, 'on').mockReturnValue(() => undefined)
  const session = {
    runs: [],
    document: { nodes, edges: {} },
    project: { name: '海边', dir: '', ...(owner ? { owner } : {}) },
    preferences: { aiMark: false },
    principal: { scopes: ['view', 'own'] },
    plugins: { plugins: [] },
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(
    <>
      <Finder store={store} sections={[]} own={[]} modified={false} onModified={nothing}>
        {null}
      </Finder>
      <DeliveryHost store={store} />
    </>,
  )
  const copied = async () => {
    await page.click('复制链接')
    return writeText.mock.calls.at(-1)?.[0]
  }
  /** Presses Escape as the window hears it: each listener in the order they were added, until one stops it. */
  const escape = () =>
    page.settle(() => {
      let stopped = false
      const event = { key: 'Escape', stopPropagation: nothing, preventDefault: nothing, stopImmediatePropagation: () => (stopped = true) }
      for (const { type, listener } of [...onWindow]) if (type === 'keydown' && !stopped) listener(event)
    })
  return { page, store, list, revoke, copied, escape, openShares }
}

/** The share card, opened. */
async function opened(options?: Parameters<typeof shareCard>[0]) {
  const card = await shareCard(options)
  await card.page.settle(() => card.openShares(card.store))
  return card
}

it('opens share links to the local network from its switch, and makes links on the network address from then on', async () => {
  const setLanShare = vi.fn((_enabled: boolean) => Promise.resolve(ON))
  const { page, copied } = await opened({ shell: { kernel: 'local', security: { lanShare: () => Promise.resolve(OFF), setLanShare } } })
  expect(await copied()).toBe('http://127.0.0.1:47620/s/abc?k=key')

  await page.click(SWITCH)
  expect(setLanShare).toHaveBeenCalledWith(true)
  expect(await copied()).toBe('http://192.168.1.5:47630/s/abc?k=key')
})

it('lists every network address under the address chip by its network, and makes links on the one picked', async () => {
  const urls = ['http://192.168.1.5:47630/', 'http://100.64.0.7:47630/']
  const networks = { [urls[0]!]: 'Wi-Fi', [urls[1]!]: 'Tailscale' }
  const lanShare = () => Promise.resolve({ ...ON, urls, networks })
  const { page, copied } = await opened({ shell: { kernel: 'local', security: { lanShare, setLanShare: lanShare } } })
  expect(await copied()).toBe('http://192.168.1.5:47630/s/abc?k=key')

  // A chip reads out as what it shows: the network, then the host and port.
  await page.click('Wi-Fi192.168.1.5:47630')
  const items = () => page.tagged('button').filter((b) => b.role === 'menuitemradio')
  expect(items().map((b) => b['aria-checked'])).toEqual([true, false])
  expect(page.said()).toEqual(expect.arrayContaining(['Wi-Fi192.168.1.5:47630', 'Tailscale100.64.0.7:47630']))
  await page.click('Tailscale100.64.0.7:47630')
  expect(items()).toEqual([])
  expect(await copied()).toBe('http://100.64.0.7:47630/s/abc?k=key')
})

it('closes only the address chip’s menu on Escape, leaving the share card open', async () => {
  const lanShare = () => Promise.resolve({ ...ON, urls: ['http://192.168.1.5:47630/', 'http://100.64.0.7:47630/'] })
  const { page, escape } = await opened({ shell: { kernel: 'local', security: { lanShare, setLanShare: lanShare } } })
  await page.click('192.168.1.5:47630')
  const items = () => page.tagged('button').filter((b) => b.role === 'menuitemradio')
  expect(items()).toHaveLength(2)

  await escape()
  expect([items(), page.said().includes('关闭 Esc')]).toEqual([[], true])
})

it('offers one 复制链接 for a link just made, besides those of the links already given out', async () => {
  const { page, store } = await shareCard({ nodes: { a: picture('a', '灯塔') } })
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'share', { picks: [{ node: 'a' }] }))
  vi.spyOn((await import('../bridge')).api, 'createShare').mockResolvedValue({ ...SHARE, id: 'new' })
  await page.click('创建链接')
  // The links given out, SHARE among them, each keep their own.
  const copies = page.said().filter((name) => name === '复制链接')
  expect([copies.length, page.text().includes('已分享')]).toEqual([2, true])
})

it('marks the switch as the desktop app’s in a browser on this machine', async () => {
  const { page } = await opened()
  const marked = page.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(marked.map((b) => [b['aria-label'], b['data-tip']])).toEqual([[SWITCH, '需桌面版：浏览器不能开放局域网访问']])
})

it('revokes a link given out from the share card once it is confirmed', async () => {
  const { page, revoke } = await opened()
  await page.click('撤销链接')
  expect(revoke).not.toHaveBeenCalled()
  await page.click('确认撤销')
  expect(revoke).toHaveBeenCalledWith('abc')
})

it('tells someone a project was shared with that its owner keeps its share links, asking for none', async () => {
  const { page, store, list } = await shareCard({ owner: '阿明' })
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'share', { picks: [{ node: 'a' }, { node: 'b' }] }))
  const create = page.tagged('button').find((b) => b['aria-description']?.startsWith('仅所有者'))
  expect([create?.['aria-description'], list.mock.calls]).toEqual(['仅所有者：只有所有者「阿明」能分享这个项目', []])
})

it.each([
  ['the share links', '分享', '分享链接导出'],
  ['the switch for the local network', '局域网', `${SWITCH}导出`],
])('the settings search finds %s in the 导出 menu, and opens the share card at them over the canvas', async (_, query, hit) => {
  const { page, store } = await shareCard()
  await page.type('搜索设置', query)
  await page.click(hit)
  expect(store.state.place).toEqual({ place: 'canvas' })
  expect(page.text()).toContain('撤销后链接立即失效')
})

/** Picture `id`, named `name`, imported as `asset`, liked when `liked`. */
const picture = (id: string, name: string, asset = `${'a'.repeat(64)}.png`, liked = false) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name, recipe: null, results: [{ asset, width: 4, height: 3, ...(liked && { liked }) }], current: 0, size: 320 },
})

it('the settings search opens the share card for the picture selected on the canvas, as ⋯ › 分享链接 does', async () => {
  const { page, store } = await shareCard({ nodes: { a: picture('a', '灯塔') } })
  await page.settle(() => store.set({ selected: new Set(['a']) }))
  await page.type('搜索设置', '分享')
  await page.click('分享链接导出')
  expect(page.said()).toContain('创建链接')
})

/** The export card over the canvas for two pictures, in a browser's page. */
async function exportCard() {
  const card = await shareCard()
  const { openDelivery } = await import('./ExportCard')
  await card.page.settle(() => openDelivery(card.store, 'export', { picks: [{ node: 'a' }, { node: 'b' }] }))
  return card
}

it('explains that only the composite is exported and offers no standalone recipe for a layer stack', async () => {
  const a = picture('a', '灯塔')
  const layers = [{ asset: asset(2), name: '灯塔', x: 0, y: 0, scale: 1, opacity: 1, visible: false }]
  const params = { ...a.params, results: [{ ...a.params.results[0], layers }] }
  const { page, store } = await shareCard({ nodes: { a: { ...a, params } } })
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'export', ['a']))
  expect(page.text()).toContain('要保留生成参数、原始素材、图层和追踪数据，请导出项目')
  expect(page.tagged('button').find((b) => b['aria-label'] === '包含生成参数')).toHaveProperty('disabled')
})

it('packs the zip once however often its button is pressed while it packs', async () => {
  const { page } = await exportCard()
  const { api } = await import('../bridge')
  const prepare = vi.spyOn(api, 'prepareDownload').mockReturnValue(new Promise(() => undefined))
  await page.click('下载')
  await page.click('下载')
  expect(prepare).toHaveBeenCalledOnce()
})

it('shows the file name a custom rule makes as it is typed', async () => {
  const { page } = await exportCard()
  await page.click('自定义')
  await page.type('命名规则', '{n}-海边')
  expect(page.text()).toContain('例如：01-海边.png')
})

/** The desktop app's own window, with share links open to the local network or not, and as `turned` once switched. */
const desktop = (lan: LanShareState, turned = lan) => ({
  kernel: 'local',
  security: { lanShare: () => Promise.resolve(lan), setLanShare: () => Promise.resolve(turned) },
})

/** Picture asset `n`. */
const asset = (n: number) => `${String(n).repeat(64)}.png`

/** The share card in the desktop app's window for pictures 灯塔 and 港口, with a link to them made and copied. */
async function copiedLink(lan: LanShareState, turned = lan) {
  const nodes = { a: picture('a', '灯塔', asset(1)), b: picture('b', '港口', asset(2)) }
  const card = await shareCard({ shell: desktop(lan, turned), nodes })
  // No link given out before, so the card's one 复制链接 is the new link's.
  card.list.mockResolvedValue([])
  const [{ openDelivery }, { api }] = await Promise.all([import('./ExportCard'), import('../bridge')])
  await card.page.settle(() => openDelivery(card.store, 'share', { picks: [{ node: 'a' }, { node: 'b' }] }))
  const pictures = [1, 2].map((n) => ({ name: '', asset: asset(n), likes: [] }))
  vi.spyOn(api, 'createShare').mockResolvedValue({ ...SHARE, id: 'new', pictures })
  await card.page.click('创建链接')
  await card.copied()
  return card
}

it.each([
  ['仅本机：只有这台电脑能打开链接', OFF],
  ['同一网络中的设备能打开', ON],
])('marks how far a link made in the desktop app reaches: %s', async (reach, lan) => {
  const { page } = await copiedLink(lan)
  expect(page.tagged('span').flatMap((s) => (s['data-tip'] ? [s['data-tip']] : []))).toEqual([reach])
})

it.each([
  ['warns that a link opening on this computer alone is no use to anyone it is sent to', OFF, true],
  ['says nothing of a link the local network opens', ON, false],
])('on copying a link, %s', async (_, lan, warned) => {
  const { page } = await copiedLink(lan)
  expect(page.text().includes('这个链接只能在这台电脑上打开')).toBe(warned)
})

it('turns the share card to a contact sheet of the same pictures from its warning', async () => {
  const { page } = await copiedLink(OFF)
  await page.click('拼图')
  expect([page.headings()[0], page.text().includes('链接中的图片2 张')]).toEqual(['拼图', true])
})

it('takes the warning of a link opening on this computer alone away once the local network may open links', async () => {
  const { page } = await copiedLink(OFF, ON)
  const warned = () => page.text().includes('这个链接只能在这台电脑上打开')
  const before = warned()
  await page.click(SWITCH)
  expect([before, warned()]).toEqual([true, false])
})

it.each([
  ['a contact sheet of its pictures', '拼图', '链接中的图片3 张'],
  ['the liked pictures among them', '导出喜欢的图片', '链接中喜欢的图片1 张'],
])('offers in the warning of a link given out before %s, not of the pictures the card has', async (_, way, shown) => {
  // The card has 灯塔 and 港口; the link given out before shows 灯塔, 码头 and 渔船, of which 码头 is liked, as 港口 is.
  const nodes = {
    a: picture('a', '灯塔', asset(1)),
    b: picture('b', '港口', asset(2), true),
    c: picture('c', '码头', asset(3), true),
    d: picture('d', '渔船', asset(4)),
  }
  const before: ShareInfo = { ...SHARE, pictures: [1, 3, 4].map((n) => ({ name: '', asset: asset(n), likes: [] })) }
  const { page, store, list } = await shareCard({ shell: desktop(OFF), nodes })
  list.mockResolvedValue([before])
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'share', { picks: [{ node: 'a' }, { node: 'b' }] }))
  await page.click('复制链接')
  await page.click(way)
  expect(page.text()).toContain(shown)
})

/**
 * A desktop window on a server, opened by a desktop app whose shell is at `version`, having saved a download from that
 * server on this computer before when `before`.
 */
const onServer = (
  version: number,
  before = true,
  saveDownload = vi.fn((_path: string, _again: boolean) => Promise.resolve('灯塔.png')),
) => ({
  kernel: 'server',
  version,
  hasSaveFolder: () => Promise.resolve(before),
  saveDownload,
})

it.each([
  ['export', 'the desktop app', desktop(OFF), ['保存到上次的文件夹', '保存…']],
  ['sheet', 'the desktop app', desktop(OFF), ['保存到上次的文件夹', '保存…']],
  ['export', 'a browser', undefined, ['下载', '保存到上次的文件夹', '保存…']],
  ['sheet', 'a browser', undefined, ['下载', '保存到上次的文件夹', '保存…']],
  ['export', 'a desktop window on a server', onServer(SERVER_SAVES_VERSION), ['保存到上次的文件夹', '保存…']],
  ['sheet', 'a desktop window on a server', onServer(SERVER_SAVES_VERSION), ['保存到上次的文件夹', '保存…']],
  ['export', 'a desktop window on a server it saved nothing from yet', onServer(SERVER_SAVES_VERSION, false), ['保存…']],
  ['export', 'a desktop window on a server from an app that cannot save there', onServer(SERVER_SAVES_VERSION - 1), ['下载']],
] as const)('the %s card in %s offers the same ways out', async (kind, _, shell, ways) => {
  const card = await shareCard(shell ? { shell } : {})
  // The person's own folder on the kernel's machine, which a desktop window on a server never saves into.
  await card.page.settle(() => card.store.set({ preferences: { ...card.store.state.preferences, exportFolder: '/home/阿明/交付' } }))
  const { openDelivery } = await import('./ExportCard')
  await card.page.settle(() => openDelivery(card.store, kind, { picks: [{ node: 'a' }, { node: 'b' }] }))
  expect(card.page.said().filter((name) => ['下载', '保存到上次的文件夹', '保存…'].includes(name))).toEqual(ways)
})

it.each([
  ['保存…', false],
  ['保存到上次的文件夹', true],
])('a desktop window on a server saves a picture on this computer from %s, by its download’s path on the server', async (way, again) => {
  const saveDownload = vi.fn((_path: string, _again: boolean) => Promise.resolve('灯塔.png'))
  const card = await shareCard({ shell: onServer(SERVER_SAVES_VERSION, true, saveDownload) })
  // The page's base is its project's on the server, where the kernel readies the download.
  Object.assign(document, { baseURI: 'https://gpu.example.com/p/0123456789abcdef/' })
  const path = '/p/0123456789abcdef/export/0b1c2d3e-4f50-4617-8899-aabbccddeeff/%E7%81%AF%E5%A1%94.png'
  const [{ openDelivery }, { api }] = await Promise.all([import('./ExportCard'), import('../bridge')])
  vi.spyOn(api, 'prepareDownload').mockResolvedValue(path)
  await card.page.settle(() => openDelivery(card.store, 'export', { picks: [{ node: 'a' }] }))

  await card.page.click(way)
  expect([saveDownload.mock.calls, card.page.text().includes('已保存灯塔.png')]).toEqual([[[path, again]], true])
})

it.each([
  ['keeps it for the next time', ['view', 'own'], [[{ aiMark: true }]]],
  ['keeps it while the page is open for someone with nothing of their own there', ['view'], []],
] as const)('exports with 「AI 生成」 once AI 标识 is on, changes nothing in the project, and %s', async (_, scopes, saves) => {
  const { page, store } = await exportCard()
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: [...scopes] } }))
  const [{ openDelivery }, { api }] = await Promise.all([import('./ExportCard'), import('../bridge')])
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const execute = vi.spyOn(api, 'execute')
  const prepare = vi.spyOn(api, 'prepareDownload').mockReturnValue(new Promise(() => undefined))
  const on = () => page.tagged('button').find((b) => b['aria-label'] === 'AI 标识')?.['aria-checked']
  expect(on()).toBe(false)
  await page.click('AI 标识')
  await page.click('下载')
  expect(prepare).toHaveBeenCalledWith('zip', expect.objectContaining({ mark: true }))
  await page.settle(() => openDelivery(store, 'sheet', { picks: [{ node: 'a' }, { node: 'b' }] }))
  expect([on(), save.mock.calls, execute.mock.calls]).toEqual([true, saves, []])
})

it('says that AI 标识 shows on pictures alone when a video is among what it exports', async () => {
  const clip = picture('b', '海浪', `${'b'.repeat(64)}.mp4`)
  Object.assign(clip.params.results[0]!, { kind: 'video' })
  const { page, store } = await shareCard({ nodes: { a: picture('a', '灯塔'), b: clip } })
  const { openDelivery } = await import('./ExportCard')
  const tip = () => page.tagged('button').find((b) => b['aria-label'] === 'AI 标识')?.['data-tip']
  await page.settle(() => openDelivery(store, 'export', { picks: [{ node: 'a' }] }))
  const alone = tip()
  await page.settle(() => openDelivery(store, 'export', { picks: [{ node: 'a' }, { node: 'b' }] }))
  expect([alone, tip()]).toEqual([undefined, '仅图片'])
})

it('says how many of the files it saved went without the AI label, and why, until AI 标识 changes', async () => {
  const card = await shareCard({ shell: desktop(OFF) })
  const folder = '/home/阿明/交付'
  await card.page.settle(() => card.store.set({ preferences: { ...card.store.state.preferences, exportFolder: folder } }))
  const [{ openDelivery }, { api }] = await Promise.all([import('./ExportCard'), import('../bridge')])
  vi.spyOn(api, 'exportPictures').mockResolvedValue({ files: 2, bytes: 2000, folder, unlabelled: 1 })
  await card.page.settle(() => openDelivery(card.store, 'export', { picks: [{ node: 'a' }, { node: 'b' }] }))
  await card.page.click('保存到上次的文件夹')
  const said = () => card.page.text().includes('1 个文件未写入 AI 标识：不支持的文件结构')
  const before = said()
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  await card.page.click('AI 标识')
  expect([before, said()]).toEqual([true, false])
})

it('says the sheet preview failed when it could not be made, rather than that it is coming', async () => {
  const card = await shareCard()
  const [{ openDelivery }, { api }] = await Promise.all([import('./ExportCard'), import('../bridge')])
  vi.spyOn(api, 'prepareDownload').mockRejectedValue(new Error('磁盘已满'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await card.page.settle(() => openDelivery(card.store, 'sheet', { picks: [{ node: 'a' }, { node: 'b' }] }))
    await card.page.settle(() => vi.advanceTimersByTime(250))
  } finally {
    vi.useRealTimers()
  }
  expect([card.page.text().includes('预览生成失败'), card.page.text().includes('正在生成预览')]).toEqual([true, false])
})

it.each([
  ['one picture by its name', [{ node: 'a' }], '灯塔'],
  ['several by their project’s', [{ node: 'a' }, { node: 'b' }], '海边'],
])('titles the link to %s', async (_, picks, title) => {
  const { page, store } = await shareCard({ nodes: { a: picture('a', '灯塔'), b: picture('b', '港口') } })
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'share', { picks }))
  const create = vi.spyOn((await import('../bridge')).api, 'createShare').mockReturnValue(new Promise(() => undefined))
  await page.click('创建链接')
  expect(create).toHaveBeenCalledWith(picks, title)
})

it('places a card clear of an inspector at the right', async () => {
  const { placeCard } = await import('./ExportCard')
  const { intersects } = await import('@picreation/kernel/shared/layout')
  const panel = { x: 1220, y: 0, w: 380, h: 1000 }
  const size = { w: 510, h: 480 }
  const { at } = placeCard({ x: 1300, y: 500, w: 32, h: 32 }, size, { w: 1600, h: 1000 }, panel, 16)
  const top = 'top' in at ? at.top : 1000 - at.bottom - size.h
  expect(intersects({ x: at.left, y: top, ...size }, panel)).toBe(false)
})

it('covers a sheet along the bottom of a short window rather than shrink a card that fits the window above it', async () => {
  const { placeCard } = await import('./ExportCard')
  const sheet = { x: 0, y: 352, w: 860, h: 288 }
  const { at } = placeCard({ x: 430, y: 600, w: 0, h: 0 }, { w: 510, h: 500 }, { w: 860, h: 640 }, sheet, 16)
  expect(at.maxHeight).toBeGreaterThanOrEqual(500)
})

it('keeps the share card clear of where the inspector rests while the canvas still slides home', async () => {
  const card = await shareCard({ nodes: { a: picture('a', '灯塔') } })
  await card.page.settle(() => card.store.set({ selected: new Set(['a']) }))
  // The settings search sends the canvas home as it opens the card: the inspector is drawn a window's width to the left.
  const inspector = {
    getBoundingClientRect: () => ({ x: -380, y: 60, width: 380, height: 880 }),
    offsetLeft: 1220,
    offsetTop: 60,
    offsetWidth: 380,
    offsetHeight: 880,
  }
  document.querySelectorAll = ((selector: string) => (selector.includes('inspector') ? [inspector] : [])) as never
  await card.page.settle(() => card.openShares(card.store))
  expect(parseFloat(String(card.page.styleOf('deliver-card')?.maxHeight))).toBeGreaterThan(480)
})

it('offers the recording’s real format when review exports an older audio result from a picture stack', async () => {
  const a = picture('a', '脚步', asset(1))
  const sound = { kind: 'audio', asset: asset(2).replace('png', 'wav'), width: 1024, height: 256, duration: 1.75 }
  const params = { ...a.params, results: [...a.params.results, sound] }
  const { page, store } = await shareCard({ nodes: { a: { ...a, params } } })
  const { openDelivery } = await import('./ExportCard')
  await page.settle(() => openDelivery(store, 'export', { picks: [{ node: 'a', result: 1 }] }))
  expect(page.text()).toContain('导出音频所选音频1 段')
  expect(page.text()).toContain('原音频1.75 秒')
  expect(page.text()).toContain('脚步.wav')
  expect(page.text()).not.toContain('JPEG')
  expect(page.said()).toContain('下载')
})

it.each([
  ['the picture as made', false, undefined, '导出图片所选图片1 张', '内容原图4 × 3'],
  ['what its step made of it', true, undefined, '导出图片所选图片1 张', '内容抠图8 × 6'],
  ['the state its page looks at', true, { step: null, asset: asset(1) }, '导出图片所选图片1 张', '内容原图4 × 3'],
  ['a video', false, 'video' as const, '导出视频所选图片1 张', '内容原视频4 × 3'],
])('names the state of one picture that is exported, and its size: %s', async (_, edited, state, title, says) => {
  const { callOf } = await import('@picreation/kernel/shared/steps')
  const a = picture('a', '灯塔', asset(1))
  const step = { id: 's', on: true, kind: 'test.steps:cut', version: 1, settings: {} }
  const made = { asset: asset(2), width: 8, height: 6, made: { input: asset(1), step: callOf(step) } }
  const video = { results: [{ asset: asset(1).replace('png', 'mp4'), kind: 'video', width: 4, height: 3 }] }
  const params = { ...a.params, ...(edited && { steps: [step], outputs: { s: made } }), ...(state === 'video' && video) }
  const { page, store } = await shareCard({ nodes: { a: { ...a, params } } })
  const { openDelivery } = await import('./ExportCard')
  const entry = { kind: 'editSteps', plugin: 'test.steps', id: 'cut', enabled: true, data: { name: '抠图' } }
  await page.settle(() => store.set({ contributions: { entries: [entry] } as unknown as typeof store.state.contributions }))
  await page.settle(() => openDelivery(store, 'export', typeof state === 'object' ? { picks: [{ node: 'a', state }] } : ['a']))
  expect(page.text()).toContain(title)
  expect(page.text()).toContain(says)
})
