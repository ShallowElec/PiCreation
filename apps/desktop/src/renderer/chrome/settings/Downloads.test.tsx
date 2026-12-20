import type { Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import type { ServerDownload, ServerRequest } from '@picreation/kernel/shared/calls/worker'
import type { DownloadGroup, DownloadPart, DownloadStage } from '@picreation/kernel/shared/models'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { CANVAS } from '../../places/places'
import { Store } from '../../store'
import { DownloadList, DownloadRow } from './Downloads'
import { OFFERED } from './Models'

// The section reads the page's window and location at import, which unit tests do not have: this is the page in a
// browser on the kernel's machine. React checks the window for a focused iframe on each commit, and `act` warns unless
// told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))

const part = (state: DownloadStage, rest: Partial<DownloadPart> = {}): DownloadPart => ({
  id: rest.name ?? 'flux.safetensors',
  name: 'flux.safetensors',
  state,
  bytes: 1e9,
  size: 4e9,
  ...rest,
})

const download = (state: DownloadStage, rest: Partial<DownloadGroup> = {}): DownloadGroup => ({
  id: 'd',
  name: 'FLUX.1 dev',
  state,
  parts: [part(state)],
  bytes: 1e9,
  size: 4e9,
  ...rest,
})

/** What a rendered row says: the words of its status pill, its badge, the names of its icon buttons, and its other words. */
const said = (g: DownloadGroup) => {
  const html = renderToStaticMarkup(<DownloadRow g={g} />)
  return {
    status: /class="ui-chip ui-status[^"]*">(?:<span[^>]*><\/span>)?([^<]+)</.exec(html)?.[1],
    buttons: [...html.matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]),
    badge: /class="ui-count[^"]*">([^<]+)</.exec(html)?.[1],
    text: html.replace(/<[^>]+>/g, ' '),
  }
}

it.each<[string, DownloadGroup, string | undefined, string[], string[]]>([
  [
    'under way: its figures, pausing and cancelling',
    download('running', { bytesPerSecond: 5.6e7, etaSeconds: 130, source: 'hf-mirror' }),
    undefined,
    ['暂停', '取消'],
    ['1.0 / 4.0 GB', '2 分 10 秒', '56 MB/s', 'hf-mirror'],
  ],
  ['started, before a source delivers: connecting', download('running', { bytes: 0 }), '连接中', ['暂停', '取消'], []],
  ['first in line: no moving it up', download('queued', { position: 1 }), '排队中', ['暂停', '取消'], []],
  ['behind others: moving it up', download('queued', { position: 2 }), '排队中', ['暂停', '优先下载', '取消'], []],
  ['paused: resuming', download('paused'), '已暂停', ['继续', '取消'], []],
  ['uploading: only immediate cancellation', download('running', { upload: true }), '连接中', ['取消'], []],
  ['checking its bytes: only cancelling', download('verifying'), '校验中', ['取消'], []],
  [
    'failed: why, and retrying from another source',
    download('failed', { problem: '下载的文件校验不对（SHA-256 不符），已删掉，请重新下载', source: 'ModelScope' }),
    '失败',
    ['取消'],
    ['SHA-256 不符', '换源重试', 'ModelScope'],
  ],
  ['done: its size, and nothing to stop', download('done', { bytes: 4e9 }), '已完成', [], ['4.0 GB']],
  [
    'done in a folder: showing it there, which a browser marks as the desktop app’s',
    download('done', { path: '/m/flux' }),
    '已完成',
    ['在文件夹中显示'],
    [],
  ],
])('a download %s', (_, g, status, buttons, words) => {
  const row = said(g)
  expect(row.status).toBe(status)
  expect(row.buttons).toEqual(buttons)
  for (const word of words) expect(row.text).toContain(word)
})

it('counts the first tens of megabytes of a download of a few gigabytes up from nothing, its size as 模型库 gives it', () => {
  expect(said(download('running', { bytes: 30e6, size: 1.76e9 })).text).toContain('30 MB / 1.8 GB')
})

it.each([
  ['connecting', download('running', { bytes: 0 })],
  ['waiting in line', download('queued', { position: 2 })],
])('a download %s keeps the places of its time left and speed, so its row does not jump once they come', (_, g) => {
  const { text } = said(g)
  for (const figure of ['剩余 — ', '速度 — ']) expect(text.replace(/\s+/g, ' ')).toContain(figure)
})

it.each([1, 3])('shows a download %i in line by its place as a badge beside its status', (position) => {
  expect(said(download('queued', { position })).badge).toBe(String(position))
})

it('names each file of a download in parts by its kind, with how far it is', () => {
  const parts = [
    part('done', { name: 'wan.safetensors', kind: 'video' }),
    part('running', { name: 'umt5.safetensors', kind: 'text-encoder', bytes: 4.6e8, size: 1e9 }),
    part('queued', { name: 'wan-vae.safetensors', kind: 'vae', bytes: 0 }),
  ]
  const { text } = said(download('running', { kind: 'video', parts }))
  for (const legend of ['视频模型 已完成', '文本编码器 46%', 'VAE 排队']) expect(text).toContain(legend)
})

it.each([
  ['named as the page has heard of it', { id: 'm-aaaaaaaaaa', name: '机房', state: { state: 'connected' } }, '下载到机房'],
  ['not heard of yet as a remote machine', undefined, '下载到远程机器'],
] as [string, MachineInfo | undefined, string][])('a download onto a remote machine names its machine, %s', (_, machine, says) => {
  const html = renderToStaticMarkup(<DownloadRow g={download('running', { machine: 'm-aaaaaaaaaa' })} machine={machine} />)
  expect(html.replace(/<[^>]+>/g, '')).toContain(says)
})

/** The calls the kernel was sent for download `d`, by name, once the row's 取消 was pressed and then its notice did `then`. */
async function cancelled(state: DownloadStage, then: 'undo' | 'lapse') {
  const sent: string[] = []
  for (const name of ['cancelSoonDownload', 'undoCancelSoonDownload'] as const)
    vi.spyOn(api, name).mockImplementation((id: string) => (sent.push(`${name} ${id}`), Promise.resolve()))
  toasted.mockClear()
  const page = mount(<DownloadRow g={download(state, { source: 'hf-mirror' })} />)
  await page.click('取消')
  await page.settle()
  const row = { said: page.said(), status: page.text().includes('已取消') }
  const [text, , action] = toasted.mock.calls.at(-1) as [string, number, { label: string; run(): void; lapse(): void }]
  if (then === 'undo') action.run()
  else action.lapse()
  await page.settle()
  return { row, notice: `${text} ${action.label}`, sent, after: page.said() }
}

it.each<[string, DownloadStage, 'undo' | 'lapse', string[], string[]]>([
  [
    'stops a running download at once, and 撤销 restores it',
    'running',
    'undo',
    ['cancelSoonDownload d', 'undoCancelSoonDownload d'],
    ['暂停', '取消'],
  ],
  ['leaves deletion to the kernel once the notice goes without 撤销', 'running', 'lapse', ['cancelSoonDownload d'], ['暂停', '取消']],
  [
    'leaves a paused download as it was on 撤销, as nothing set it going',
    'paused',
    'undo',
    ['cancelSoonDownload d', 'undoCancelSoonDownload d'],
    ['继续', '取消'],
  ],
])('cancelling a download at once %s', async (_, state, then, sent, after) => {
  expect(await cancelled(state, then)).toEqual({ row: { said: [], status: true }, notice: '已取消下载 撤销', sent, after })
})

it('does not say a download was cancelled when the kernel refuses it', async () => {
  vi.spyOn(api, 'cancelSoonDownload').mockRejectedValue(new Error('refused'))
  toasted.mockClear()
  const page = mount(<DownloadRow g={download('running')} />)
  await page.click('取消')
  await page.settle()
  expect(page.text()).not.toContain('已取消')
  expect(toasted.mock.calls.map(([text]) => text)).not.toContain('已取消下载')
})

it('cancels an upload immediately without offering an undo', async () => {
  const cancel = vi.spyOn(act.downloads, 'cancelUpload').mockResolvedValue(undefined)
  toasted.mockClear()
  const page = mount(<DownloadRow g={download('running', { id: 'upload-d', upload: true })} />)
  await page.click('取消')
  expect(cancel).toHaveBeenCalledWith('upload-d')
  expect(toasted).not.toHaveBeenCalled()
})

/** The 下载 tab with nothing downloading. */
function emptyQueue() {
  const session = { runs: [], downloads: { downloads: [] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  return { store, page: mount(<DownloadList store={store} />) }
}

it('opens 网络 in settings from a link that says so, as how downloads reach the network lives there alone', async () => {
  const { store, page } = emptyQueue()
  expect(page.text()).toContain('网络设置')
  await page.click('网络设置')
  expect(store.state.place).toEqual({ place: 'settings', section: 'network', from: CANVAS })
})

it('offers no 清除已结束 when the only download was cancelled, which the list does not show', () => {
  const session = { runs: [], downloads: { downloads: [download('cancelled')] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const page = mount(<DownloadList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect([page.text().includes('没有下载任务'), page.said().includes('清除已结束')]).toEqual([true, false])
})

it('with nothing downloading, says what the tab is for and leads to the recommended models', async () => {
  const { store, page } = emptyQueue()
  expect(page.text()).toContain('没有下载任务')
  await page.click('浏览推荐模型')
  expect(store.state.place).toEqual({ ...OFFERED, from: CANVAS })
})

/** The 下载 tab on a server whose view lists `downloads` and `requests`, for a page of `account`, its owner's with `admin`. */
function onServer({
  downloads = [],
  requests = [],
  account = 'm',
  admin = false,
  own = [],
}: {
  downloads?: ServerDownload[]
  requests?: ServerRequest[]
  account?: string
  admin?: boolean
  own?: DownloadGroup[]
}) {
  const view = {
    gpus: [],
    busy: false,
    queued: 0,
    positions: [],
    disk: { free: 1, size: 2 },
    downloads,
    requests,
    waiting: 0,
    anyone: false,
  }
  const session = {
    runs: [],
    downloads: { downloads: own },
    principal: { scopes: admin ? ['view', 'own', 'admin'] : ['view', 'own'], account },
    serverState: { online: true, view },
  }
  return mount(<DownloadList store={new Store(session as unknown as Session, { state: 'idle' })} />)
}

it('on a server, shows a member the server’s downloads with how far each is and whose, and nothing to do to another’s', () => {
  const page = onServer({ downloads: [{ id: 'd', name: 'flux.safetensors', size: 4e9, received: 1e9, state: 'running', account: '甲' }] })
  for (const word of ['flux.safetensors', '1.0 / 4.0 GB', '甲']) expect(page.text()).toContain(word)
  expect(page.said()).toEqual([])
})

it('shows a member their own approved download as the owner sees it, with no 请求者, and cancels it, which they may not pause', async () => {
  const cancel = vi.spyOn(act.downloads, 'cancel').mockReturnValue(undefined)
  const mine = { account: 'm', bytesPerSecond: 5.6e7, etaSeconds: 130, source: 'hf-mirror' }
  const page = onServer({ downloads: [{ id: 'r1', name: 'flux', size: 4e9, received: 1e9, state: 'running', account: '小林', mine }] })
  expect(['2 分 10 秒', '56 MB/s', 'hf-mirror'].map((word) => page.text().includes(word))).toEqual([true, true, true])
  expect(page.text()).not.toContain('请求者')
  await page.click('取消')
  expect(cancel).toHaveBeenCalledWith('r1', expect.any(Function))
})

it('tells a member the owner cancelled their download, rather than dropping its row', () => {
  const mine = { account: 'm', cancelledByOwner: true as const }
  const page = onServer({ downloads: [{ id: 'r1', name: 'flux', size: 4e9, received: 1e9, state: 'cancelled', mine }] })
  expect(page.text()).toContain('已被所有者取消')
})

it('shows another person’s download on a shared project’s page as theirs: whose, with no source and nothing to cancel', () => {
  const mine = { account: 'm', bytesPerSecond: 5.6e7, etaSeconds: 130, source: 'hf-mirror' }
  const page = onServer({
    account: 'n',
    downloads: [
      { id: 'r1', name: 'flux', size: 4e9, received: 1e9, state: 'running', account: '小林', mine },
      {
        id: 'r2',
        name: 'sdxl',
        size: 4e9,
        received: 1e9,
        state: 'cancelled',
        account: '小林',
        mine: { account: 'm', cancelledByOwner: true },
      },
    ],
  })
  expect(['小林', 'hf-mirror', '56 MB/s', 'sdxl'].map((word) => page.text().includes(word))).toEqual([true, false, false, false])
  expect(page.said()).toEqual([])
})

it.each([
  ['withdraws a request still waiting', undefined, '撤回请求'],
  ['clears a declined request', 1, '清除'],
])('on a server, a member %s of theirs', async (_, declinedAt, button) => {
  const withdraw = vi.spyOn(act.downloads, 'withdraw').mockResolvedValue(undefined)
  const request = { id: 'q1', account: { id: 'm', name: '小林' }, name: 'flux', at: 0, pickle: false }
  const page = onServer({ requests: [{ ...request, ...(declinedAt === undefined ? {} : { declinedAt }) }] })
  await page.click(button)
  expect(withdraw).toHaveBeenCalledWith('q1')
})

it.each([
  ['waiting', '等待批准', undefined],
  ['declined', '已拒绝', 1],
])('on a server, a member’s %s workflow request reads 「%s」 marked as a workflow, and offers no withdrawal', (_, state, declinedAt) => {
  const request = { id: 'w1', account: { id: 'm', name: '小林' }, name: '线稿上色', at: 0, pickle: false, workflow: true as const }
  const page = onServer({ requests: [{ ...request, ...(declinedAt === undefined ? {} : { declinedAt }) }] })
  expect([page.text().includes(`线稿上色工作流${state}`), page.said().includes('撤回请求')]).toEqual([true, false])
})

it('lists each of the server’s downloads once on its owner’s page, naming the member a download is for and not the owner', () => {
  const page = onServer({
    admin: true,
    account: 'o',
    own: [download('running', { id: 'a', name: '小林的' }), download('running', { id: 'b', name: '我的' })],
    downloads: [
      { id: 'a', name: '小林的', size: 4e9, received: 1e9, state: 'running', account: '小林' },
      { id: 'b', name: '我的', size: 4e9, received: 1e9, state: 'running' },
    ],
  })
  expect([page.text().split('小林的').length - 1, page.text().split('我的').length - 1]).toEqual([1, 1])
  expect(page.text().split('请求者').length - 1).toBe(1)
})

it('the disk bar says what each part fills and how big the disk is', async () => {
  vi.spyOn(act.downloads, 'disk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const session = { runs: [], downloads: { downloads: [download('running')] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const page = mount(<DownloadList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  for (const word of ['已用 400.0 GB', '待下载 3.0 GB', '共 500.0 GB']) expect(page.text()).toContain(word)
})

it('the disk bar counts nothing to come for a failed download, which waits for a retry', async () => {
  vi.spyOn(act.downloads, 'disk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const session = { runs: [], downloads: { downloads: [download('failed')] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const page = mount(<DownloadList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  expect([page.text().includes('待下载'), page.text().includes('剩余 100.0 GB')]).toEqual([false, true])
})

it.each<[string, DownloadGroup[], string]>([
  ['coming in', [download('running', { bytesPerSecond: 5.6e7, source: 'hf-mirror' })], '56 MB/s'],
  ['started, before a source delivers', [download('running', { bytes: 0 })], '连接中'],
  ['all checking their bytes', [download('verifying')], '校验中'],
  ['all paused, keeping its place above the rows', [download('paused')], '已暂停'],
  ['stalled between samples', [download('running', { source: 'hf-mirror' })], '0 KB/s'],
  ['checking one, connecting another', [download('verifying', { id: 'v' }), download('running', { id: 'c' })], '连接中'],
])('the speed of all downloads says what it is when %s', (_, downloads, says) => {
  vi.spyOn(act.downloads, 'disk').mockResolvedValue(null)
  const session = { runs: [], downloads: { downloads }, principal: { scopes: ['view', 'own', 'admin'] } }
  const page = mount(<DownloadList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect(page.text()).toContain(`总速度${says}`)
})
