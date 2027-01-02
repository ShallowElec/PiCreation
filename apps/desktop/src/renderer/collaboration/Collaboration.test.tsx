import type { PeerRoom, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import type { Session } from '@picreation/kernel/shared/api'
import type { Api } from '@picreation/kernel/shared/api'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { emptyCut, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { activeVisuals } from '../film/playback'
import { covered } from '../modal'
import { Store } from '../store'
import { CollaborationButton, CollaborationProvider, CollaborationSettings } from './Collaboration'
import type { openPeerLink } from './link'
import { PeerCut } from './PeerCut'
import { PeerAssets } from './PeerMedia'

const clipboard = vi.hoisted(() => ({ writeText: vi.fn(() => Promise.resolve()) }))
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const link = vi.hoisted(() => vi.fn(() => () => undefined))
vi.mock('./link', () => ({ openPeerLink: link }))

const room: PeerRoom = {
  room: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
  owner: true,
  permission: 'view',
  phase: 'waiting',
  invite: 'https://collab.example.com/#invite=one-time',
  code: '384 291',
}

function page(scopes = ['view', 'edit', 'own']) {
  return new Store(
    {
      documentId: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
      runs: [],
      document: { nodes: {}, edges: {} },
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
      preferences: {},
      plugins: { plugins: [], problems: [], allowsUnlisted: false },
      components: [],
      principal: { scopes },
      contributions: { entries: [] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

beforeEach(() => {
  link.mockClear()
  clipboard.writeText.mockClear()
  vi.spyOn(api, 'peerSettings').mockResolvedValue({ available: true, enabled: false })
  vi.spyOn(api, 'peerHost').mockResolvedValue(room)
  vi.spyOn(api, 'peerInspect').mockResolvedValue({
    id: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
    origin: 'https://collab.example.com',
    fingerprint: '3C:52:8A',
  })
  vi.spyOn(api, 'peerCheck').mockResolvedValue({
    id: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
    origin: 'https://collab.example.com',
    fingerprint: '3C:52:8A',
    tls: 'TLS 已核对',
  })
  vi.spyOn(api, 'peerAccept').mockResolvedValue(room)
  vi.spyOn(api, 'peerLeave').mockResolvedValue(undefined)
  vi.spyOn(api, 'peerSubmit').mockResolvedValue(undefined)
  vi.spyOn(api, 'peerDraft').mockResolvedValue(undefined)
})

it('hides collaboration until the local owner enables an available service', async () => {
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  expect(shown.said()).not.toContain('协作')
})

it('shows and copies a saved draft only on request, without joining a room or submitting it', async () => {
  vi.stubGlobal('navigator', { clipboard })
  const value = '  渡轮已经离开。\n'
  const read = vi.spyOn(api, 'peerSavedDrafts').mockResolvedValue({
    drafts: [{ key: 'story:episode-1', value, status: 'sent' }],
    unreadable: false,
  })
  const store = page(['view', 'edit', 'own', 'admin'])
  store.set({ principal: { ...store.state.principal, id: 'owner', kind: 'owner', name: 'Owner' } })
  const shown = mount(
    <CollaborationProvider store={store}>
      <CollaborationSettings store={store} />
    </CollaborationProvider>,
  )
  await shown.settle()
  expect(read).not.toHaveBeenCalled()
  await shown.click('查看本机草稿')
  expect(shown.valueOf('草稿原文')).toBe(value)
  expect(clipboard.writeText).not.toHaveBeenCalled()
  await shown.click('复制草稿')
  expect(clipboard.writeText).toHaveBeenCalledWith(value)
  await shown.click('收起本机草稿')
  expect(shown.tagged('textarea')).toEqual([])
  await shown.click('查看本机草稿')
  await shown.settle(() => store.set({ principal: { ...store.state.principal, account: 'other' } }))
  expect(shown.tagged('textarea')).toEqual([])
  expect(shown.said()).not.toContain('查看本机草稿')
  expect(link).not.toHaveBeenCalled()
  expect(api.peerDraft).not.toHaveBeenCalled()
  expect(api.peerSubmit).not.toHaveBeenCalled()
})

it('offers EasyTier only after its plugin and runtime arrive and saves the local choice in either direction', async () => {
  const store = page()
  const settings = { available: true, enabled: true }
  vi.mocked(api.peerSettings).mockResolvedValue(settings)
  const save = vi
    .spyOn(api, 'peerEasyTier')
    .mockResolvedValueOnce({ ...settings, easyTier: 'enabled' })
    .mockResolvedValueOnce({ ...settings, easyTier: 'available' })
  const shown = mount(
    <CollaborationProvider store={store}>
      <CollaborationSettings store={store} />
    </CollaborationProvider>,
  )
  const toggle = () => shown.tagged('button').find((b) => b['aria-label'] === 'EasyTier 直连')
  await shown.settle()
  expect(toggle()).toHaveProperty('disabled')
  await shown.click('在插件目录安装「EasyTier 直连」')
  expect(store.state.place).toMatchObject({ place: 'plugins', section: 'catalog' })
  const plugin = {
    id: 'picreation.easytier',
    name: 'EasyTier 直连',
    version: '1.0.0',
    dir: 'easytier',
    builtIn: false,
    enabled: true,
    state: 'active' as const,
    settings: [],
    credentials: [],
    processes: [],
  }
  for (const [state, hint] of [
    ['off', '在「已安装」启用「EasyTier 直连」'],
    ['failed', '「EasyTier 直连」启动失败，查看详情'],
  ] as const) {
    await shown.settle(() => store.set({ plugins: { ...store.state.plugins, plugins: [{ ...plugin, state, enabled: state !== 'off' }] } }))
    expect(shown.said()).toContain(hint)
    await shown.click(hint)
    expect(store.state.place).toMatchObject({ place: 'plugins', section: 'plugins', plugin: plugin.id })
  }
  vi.mocked(api.peerSettings).mockResolvedValue({ ...settings, easyTier: 'missing' })
  await shown.settle(() => store.set({ plugins: { ...store.state.plugins, plugins: [plugin] } }))
  expect(toggle()).toHaveProperty('disabled')
  await shown.click('在「引擎与平台」下载 EasyTier Core 组件')
  expect(store.state.place).toMatchObject({ place: 'engines', setting: 'easytier-core' })
  vi.mocked(api.peerSettings).mockResolvedValue({ ...settings, easyTier: 'available' })
  await shown.settle(() =>
    store.set({ components: [{ id: 'easytier-core', owner: plugin.id, name: 'EasyTier', purpose: '直连', state: 'installed' }] }),
  )
  expect(shown.text()).toContain('DreamLife 上海')
  expect(shown.text()).toContain('第三方 STUN')
  expect(shown.text()).toMatch(/公网 IP\s*和端口/)
  expect(toggle()?.['aria-checked']).toBe(false)
  expect(save).not.toHaveBeenCalled()
  await shown.click('EasyTier 直连')
  expect(toggle()?.['aria-checked']).toBe(true)
  await shown.click('EasyTier 直连')
  expect(toggle()?.['aria-checked']).toBe(false)
  expect(save.mock.calls).toEqual([[true], [false]])
})

it('locks the choice in a room and distinguishes EasyTier from a fallback relay', async () => {
  const store = page()
  vi.mocked(api.peerSettings).mockResolvedValue({
    available: true,
    enabled: true,
    origin: 'https://collab.example.com',
    easyTier: 'enabled',
  })
  const shown = mount(
    <CollaborationProvider store={store}>
      <CollaborationButton />
      <CollaborationSettings store={store} />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  expect(shown.tagged('button').find((b) => b['aria-label'] === 'EasyTier 直连')).toHaveProperty('disabled')
  const [, , receive] = link.mock.calls[0] as unknown as Parameters<typeof openPeerLink>
  const approved: PeerUpdate = { state: { ...room, phase: 'approved', easyTier: 'connecting' }, signals: [], outgoing: [] }
  await shown.settle(() => receive(approved, 'connecting'))
  expect(shown.text()).toContain('EasyTier 打洞中')
  const connected = { ...room, phase: 'connected' as const }
  await shown.settle(() => receive({ ...approved, state: { ...connected, easyTier: 'connected' } }, 'direct'))
  expect(shown.text()).toContain('仅查看 · EasyTier 直连')
  await shown.settle(() => receive({ ...approved, state: { ...connected, easyTier: 'fallback' } }, 'relay'))
  expect(shown.text()).toContain('已切回原线路 · 中转')
  expect(shown.text()).not.toContain('仅查看 · EasyTier')
  vi.mocked(api.peerHost).mockResolvedValueOnce({ ...room, room: '2c52d611-5399-4bb2-befa-78b17d409002' })
  await shown.click('添加邀请')
  await shown.click('结束')
  expect(shown.text()).toContain('成员 1')
  await shown.click('收起')
  expect(shown.tagged('button').find((b) => b['aria-label'] === 'EasyTier 直连')).toHaveProperty('disabled')
})

it('still accepts an invitation when this device can no longer create rooms', async () => {
  const store = page()
  vi.mocked(api.peerSettings).mockResolvedValue({
    available: true,
    enabled: true,
    origin: 'https://collab.example.com',
    creatorExpired: true,
  })
  const shown = mount(
    <CollaborationProvider store={store}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  expect(shown.text()).toContain('建房授权已过期')
  expect(shown.text()).not.toContain('邀请协作')
  expect(shown.text()).toContain('加入协作')
  await shown.click('更新授权')
  expect(store.state.place).toMatchObject({ place: 'settings', section: 'general', setting: 'collaboration' })
  expect(shown.text()).not.toContain('加入协作')
})

it('creates a view-only invitation from the owner’s canvas entry', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  expect(api.peerHost).toHaveBeenCalledWith('view')
  expect(link).toHaveBeenCalledWith(api, room, expect.any(Function), expect.any(Function))
  expect(shown.text()).toContain('384 291')
})

it('keeps canvas shortcuts out of the dialog and puts away the room without disconnecting', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  expect(covered()).toBe(true)
  await shown.click('邀请协作')
  await shown.fire('cancel', 'collaboration-dialog')
  expect(shown.text()).not.toContain('成员 1')
  expect(covered()).toBe(false)
  await shown.click('协作')
  expect(shown.text()).toContain('成员 1')
  expect(api.peerHost).toHaveBeenCalledOnce()
  expect(api.peerLeave).not.toHaveBeenCalled()
})

it('cancels a pending exit before letting Escape hide the collaboration dialog', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true })
  vi.mocked(api.peerAccept).mockResolvedValueOnce({ ...room, phase: 'checking', owner: false })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.type('邀请链接', room.invite!)
  await shown.click('核对邀请')
  await shown.click('检查连接')
  await shown.click('确认')
  await shown.click('取消申请')
  expect(shown.said()).toContain('确认退出')
  await shown.fire('cancel', 'collaboration-dialog')
  expect(shown.said()).toContain('取消申请')
  expect(api.peerLeave).not.toHaveBeenCalled()
})

it('keeps separate owner links for each invitation and ends only the selected member', async () => {
  const second = {
    ...room,
    room: '2c52d611-5399-4bb2-befa-78b17d409002',
    code: '791 440',
    invite: 'https://collab.example.com/#invite=two-time',
  }
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  vi.mocked(api.peerHost).mockResolvedValueOnce(room).mockResolvedValueOnce(second)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('添加邀请')
  expect(api.peerHost).toHaveBeenNthCalledWith(1, 'view')
  expect(api.peerHost).toHaveBeenNthCalledWith(2, 'view')
  expect(link).toHaveBeenCalledTimes(2)
  expect(shown.text()).toContain('成员 2')
  const [, , , lost] = link.mock.calls[1] as unknown as Parameters<typeof openPeerLink>
  await shown.settle(() => lost(new KernelError('unavailable', '连接协作服务超时')))
  expect(shown.text()).toContain('连接协作服务超时')
  await shown.click('结束')
  expect(api.peerLeave).toHaveBeenCalledWith(room.room)
})

it('says why a link was lost while the dialog was closed, each time it is opened, and no more once it is made anew', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  vi.mocked(api.peerHost)
    .mockResolvedValueOnce(room)
    .mockResolvedValueOnce({ ...room, room: '2c52d611-5399-4bb2-befa-78b17d409002' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('收起')
  const [, , , lost] = link.mock.calls[0] as unknown as Parameters<typeof openPeerLink>
  await shown.settle(() => lost(new KernelError('unavailable', '连接协作服务超时', { detail: 'ETIMEDOUT' })))
  const said = []
  for (let times = 0; times < 2; times++) {
    await shown.click('协作')
    said.push([shown.text().includes('连接协作服务超时'), shown.said().includes('详情')])
    await shown.click('收起')
  }
  expect(said).toEqual([
    [true, true],
    [true, true],
  ])
  await shown.click('协作')
  await shown.click('重新协作')
  expect(shown.text()).not.toContain('连接协作服务超时')
})

it('requires the owner to type the member short code before approval and keeps a failed request available', async () => {
  const request = 'ccad730c-f07b-4939-b31f-f7d248e0e823'
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  vi.mocked(api.peerHost).mockResolvedValueOnce({ ...room, phase: 'checking', request })
  vi.spyOn(api, 'peerApprove').mockRejectedValueOnce(new KernelError('unavailable', '连接协作服务超时')).mockResolvedValue(undefined)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('核对')
  expect(api.peerApprove).not.toHaveBeenCalled()
  await shown.type('成员核对码', '384 290')
  await shown.click('同意')
  expect(api.peerApprove).not.toHaveBeenCalled()
  await shown.type('成员核对码', '384 291')
  await shown.click('同意')
  await shown.settle()
  expect(shown.text()).toContain('连接协作服务超时')
  await shown.click('同意')
  expect(api.peerApprove).toHaveBeenNthCalledWith(2, room.room, request)
})

it('copies the owner invitation without exposing the room code as an approval action', async () => {
  vi.stubGlobal('navigator', { clipboard })
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('复制')
  expect(clipboard.writeText).toHaveBeenCalledWith(room.invite)
})

it('requires invitation identity check before joining', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  expect(shown.said()).not.toContain('邀请协作')
  await shown.type('邀请链接', 'https://collab.example.com/#invite=one-time')
  await shown.click('核对邀请')
  await shown.settle()
  expect([shown.valueOf('邀请链接'), shown.text()]).toEqual(['', expect.stringContaining('3C:52:8A')])
  await shown.click('检查连接')
  await shown.settle()
  await shown.click('确认')
  expect(api.peerAccept).toHaveBeenCalledWith('d71f8790-7d78-4b4d-bcd1-1d554789dbb7')
})

it('shows a safe check error, drops the previous invitation and hides unexpected details', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  const inspect = async () => {
    await shown.type('邀请链接', 'https://collab.example.com/#invite=one-time')
    await shown.click('核对邀请')
    await shown.settle()
  }
  await inspect()
  vi.mocked(api.peerCheck).mockRejectedValueOnce(new KernelError('unavailable', '连接协作服务超时'))
  await shown.click('检查连接')
  await shown.settle()
  expect(shown.text()).toContain('连接协作服务超时')
  vi.mocked(api.peerInspect).mockRejectedValueOnce(new KernelError('invalid', '邀请无效或已过期'))
  await inspect()
  expect(shown.text()).toContain('邀请无效或已过期')
  expect(shown.text()).not.toContain('3C:52:8A')
  vi.mocked(api.peerInspect).mockRejectedValueOnce(new Error('private endpoint'))
  await inspect()
  expect(shown.text()).not.toContain('private endpoint')
})

it('does not show collaboration controls to a non-owner', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const shown = mount(
    <CollaborationProvider store={page(['view', 'edit'])}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  expect(shown.said()).not.toContain('协作')
})

it('leaves the peer room when the open project changes', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const store = page()
  const shown = mount(
    <CollaborationProvider store={store}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.settle(() => store.set({ documentId: '0c0f501d-4d3b-4c29-9de1-d67d531282b2' }))
  expect(api.peerLeave).toHaveBeenCalledWith(room.room)
})

it('only submits a conflict with overwrite after its explicit confirmation', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  link.mockImplementationOnce(((_api: Api, initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    onUpdate(
      {
        state: { ...initial, owner: false, permission: 'edit' },
        signals: [],
        outgoing: [],
        draft: { key: 'scene', value: '雨停了。', status: 'conflict' },
        document: {
          project: '海边灯塔',
          document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
          rev: 1,
          name: '第一场',
          items: [{ key: 'scene', kind: 'script', name: '剧本', value: '海雾漫过堤岸。' }],
        },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.settle()
  await shown.click('覆盖项目版本')
  expect(api.peerSubmit).not.toHaveBeenCalled()
  await shown.click('确认覆盖项目版本')
  expect(api.peerSubmit).toHaveBeenCalledWith(room.room, true, 1)
})

it('offers no field for a script the owner’s app cannot read, and no way to write over it', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  link.mockImplementationOnce(((_api: Api, initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    onUpdate(
      {
        state: { ...initial, owner: false, permission: 'edit' },
        signals: [],
        outgoing: [],
        draft: { key: 'scene', value: '雨停了。', status: 'conflict' },
        document: {
          project: '海边灯塔',
          document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
          rev: 1,
          name: '第一场',
          items: [{ key: 'scene', kind: 'script', name: '「第 1 集」的剧本', value: '', closed: true }],
        },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  for (const view of ['剧本', '分镜']) {
    await shown.click(view)
    expect(shown.text()).toContain('无法读取「第 1 集」的剧本')
    expect(shown.tagged('textarea').map((field) => field['aria-label'])).toEqual(['我的修改', '项目版本'])
  }
  await shown.click('覆盖项目版本')
  expect(shown.said()).not.toContain('确认覆盖项目版本')
})

it('keeps the storyboard editable when only the shared script is too large', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  const [, , receive] = link.mock.calls[0] as unknown as Parameters<typeof openPeerLink>
  const update: PeerUpdate = {
    state: { ...room, owner: false, permission: 'edit', phase: 'connected' },
    signals: [],
    outgoing: [],
    document: {
      project: '海边灯塔',
      document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
      rev: 1,
      name: '第一场',
      items: [
        { key: 'scene', kind: 'script', name: '剧本（内容过大，协作只读）', value: '', closed: true },
        { key: 'shot', kind: 'shot', name: '镜头 1', value: '落潮' },
      ],
    },
  }
  await shown.settle(() => receive(update, 'direct'))
  await shown.click('分镜')
  await shown.type('镜头 1', '涨潮')
  expect(api.peerDraft).toHaveBeenCalledWith(room.room, 'shot', '涨潮')
})

it('keeps a typed draft through a stale poll and shows the member’s short code', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  let update: ((value: PeerUpdate, connection: 'direct') => void) | undefined
  link.mockImplementationOnce(((_api: Api, initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    update = onUpdate
    onUpdate(
      {
        state: { ...initial, owner: false, permission: 'edit', phase: 'connected', code: '384 291' },
        signals: [],
        outgoing: [],
        document: {
          project: '海边灯塔',
          document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
          rev: 1,
          name: '第一场',
          items: [{ key: 'scene', kind: 'script', name: '剧本', value: '海雾漫过堤岸。' }],
        },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('剧本')
  await shown.type('剧本', '雨停了。')
  await shown.click('分镜')
  await shown.click('剧本')
  await shown.settle()
  expect(api.peerDraft).toHaveBeenLastCalledWith(room.room, 'scene', '雨停了。')
  const stale: PeerUpdate = {
    state: { ...room, owner: false, permission: 'edit', phase: 'connected', code: '384 291' },
    signals: [],
    outgoing: [],
    document: {
      project: '海边灯塔',
      document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
      rev: 1,
      name: '第一场',
      items: [{ key: 'scene', kind: 'script', name: '剧本', value: '海雾漫过堤岸。' }],
    },
  }
  await shown.settle(() => update?.(stale, 'direct'))
  expect([shown.valueOf('剧本'), shown.text().includes('请向发起人读出核对码：384 291'), shown.said().includes('同意')]).toEqual([
    '雨停了。',
    true,
    false,
  ])
})

it('keeps a shared view-only project read-only', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    onUpdate(
      {
        state: { ...room, owner: false, permission: 'view', phase: 'connected' },
        signals: [],
        outgoing: [],
        document: {
          project: 'e75de12b-3430-4020-b3e4-7e5f120076f7',
          document: room.room,
          rev: 1,
          name: '第一场',
          items: [{ key: 'scene', kind: 'script', name: '剧本', value: '起风了。' }],
        },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  expect(shown.text()).toContain('第一场')
  expect(shown.text()).not.toContain('e75de12b-3430-4020-b3e4-7e5f120076f7')
  expect(shown.tagged('textarea')).toContainEqual(expect.objectContaining({ 'aria-label': '剧本' }))
  await shown.click('画布')
  expect(shown.text()).toContain('没有画布卡片')
  await shown.click('剧本')
  await shown.type('剧本', '不应写入')

  expect(api.peerDraft).not.toHaveBeenCalled()
})

it('names each missing source once and offers a preview only when the monitor can show the overlay', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const voice = { asset: 'a'.repeat(64) + '.mp3', kind: 'audio' as const, name: '父亲的录音' }
  const photo = { asset: 'c'.repeat(64) + '.png', kind: 'image' as const, name: '合影' }
  const cut = emptyCut('first')
  cut.overlays = [
    {
      ...{ id: 'photo', lane: 1, start: 24, frames: 48, source: photo, name: photo.name, inFrame: 0, speed: 1 },
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 0,
    },
  ]
  for (const start of [0, 24])
    cut.sounds.push({
      id: String(start),
      start,
      frames: 24,
      track: 'dialogue',
      source: voice,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    })
  const initial: PeerUpdate = {
    state: { ...room, owner: false, phase: 'connected' },
    signals: [],
    outgoing: [],
    availableMedia: [],
    document: {
      project: '短片',
      document: room.room,
      rev: 1,
      name: '渡轮',
      media: [voice, photo, { ...voice, asset: 'b'.repeat(64) + '.mp3', name: '备选' }],
      items: [{ key: 'cut:first', kind: 'cut', name: cut.name, value: JSON.stringify(cut) }],
    },
  }
  let receive!: (next: PeerUpdate) => void
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, conn: 'direct') => void) => {
    receive = (next) => onUpdate(next, 'direct')
    receive(initial)
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  expect(shown.text()).toContain('00:00:03:00')
  expect(shown.text()).toContain('缺少 2 个素材')
  expect(shown.text()).toContain('待获取：合影、父亲的录音')
  const received = { ...initial, availableMedia: [photo.asset] }
  await shown.settle(() => receive(received))
  expect(shown.text()).toContain('缺少 1 个素材')
  expect(shown.text()).toContain('待获取：父亲的录音')
  await shown.settle(() => receive({ ...received, transfer: { asset: voice.asset, state: 'ready', done: 1, total: 1 } }))
  expect(shown.text()).not.toContain('缺少')
  const visible = activeVisuals(playedCut(cut), 71).some(({ clip }) => clip.source?.asset === photo.asset)
  const open = shown.tagged('button').find((button) => button.class === 'peer-open')!
  expect('disabled' in open).toBe(!visible)
  expect(shown.text()).toContain(visible ? '查看剪辑' : '当前版本无法预览此剪辑')
})

it.each(['audio tail', 'caption tail', 'overlay'])('plays a shared cut through its %s once assets arrive', async (part) => {
  const photo = { asset: 'c'.repeat(64) + '.png', kind: 'image' as const, name: '合影' }
  const voice = { asset: 'a'.repeat(64) + '.mp3', kind: 'audio' as const, name: '录音' }
  const title = { ...photo, asset: 'b'.repeat(64) + '.png', name: '片尾' }
  const clip = {
    id: 'main',
    source: photo,
    name: photo.name,
    inFrame: 0,
    frames: 24,
    speed: 1,
    volume: 0,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
  } as const
  const cut: Cut = { ...emptyCut('first'), clips: [clip] }
  if (part === 'overlay') cut.overlays = [{ ...clip, id: 'top', source: title, name: title.name, lane: 1, start: 12, frames: 36 }]
  else if (part === 'caption tail') cut.captions.push({ id: 'line', text: '再见', start: 24, frames: 24 })
  else cut.sounds.push({ id: 'end', source: voice, track: 'dialogue', inFrame: 0, start: 24, frames: 24, volume: 1, fadeIn: 0, fadeOut: 0 })
  const item = { key: 'cut:first', kind: 'cut' as const, name: cut.name, value: JSON.stringify(cut) }
  const card = (...ready: string[]) => (
    <PeerAssets.Provider value={{ ready: new Set(ready) }}>
      <PeerCut item={item} value={item.value} editable={false} onChange={vi.fn()} onFocus={vi.fn()} />
    </PeerAssets.Provider>
  )
  const shown = mount(card(voice.asset, title.asset))
  expect(shown.text()).toContain('待获取：合影')
  await shown.fire('click', 'peer-open')
  expect(shown.text()).toContain('缺少 1 个素材，请返回协作获取素材')
  shown.show(card(voice.asset, title.asset, photo.asset))
  expect(shown.text()).not.toContain('缺少')
  expect(shown.text()).toContain('00:00:00:00 / 00:00:02:00')
  const paint = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1)
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  await shown.click('播放')
  await shown.settle(() => paint.mock.lastCall![0](2500))
  expect(shown.text()).toContain('00:00:01:12 / 00:00:02:00')
  expect(shown.said()).toContain('暂停')
  const visible = {
    overlay: shown.tagged('img').some((img) => img.class === 'film-monitor-picture' && img.src === `assets/${title.asset}`),
    'caption tail': !!shown.styleOf('film-monitor-captions'),
    'audio tail': shown.tagged('audio').some((audio) => audio.src === `assets/${voice.asset}`),
  }
  expect(visible).toHaveProperty(part, true)
  await shown.settle(() => paint.mock.lastCall![0](3000))
  expect(shown.text()).toContain('00:00:02:00 / 00:00:02:00')
  expect(shown.said()).toContain('播放')
})

it('shows a recovered-draft prompt after rejoining receives a persisted draft', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const member: PeerRoom = { ...room, owner: false, permission: 'edit', phase: 'paused' }
  const resumed: PeerRoom = { ...member, room: '07d3b46a-9fee-44e3-8d91-311c5dc3e60f', phase: 'connected' }
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'paused') => void) => {
    onUpdate({ state: member, signals: [], outgoing: [], draft: { key: 'story', value: '本地草稿', status: 'draft' } }, 'paused')
    return () => undefined
  }) as typeof link)
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    onUpdate(
      {
        state: resumed,
        signals: [],
        outgoing: [],
        document: { project: '海边灯塔', document: room.room, rev: 1, name: '第一场', items: [] },
        draft: { key: 'story', value: '本地草稿', status: 'draft' },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  vi.mocked(api.peerAccept).mockResolvedValueOnce({ ...resumed, phase: 'checking' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('重新协作')
  await shown.type('邀请链接', 'https://collab.example.com/#invite=new')
  await shown.click('核对邀请')
  await shown.click('检查连接')
  await shown.click('确认')
  await shown.settle()

  expect(shown.text()).toContain('已恢复本机草稿')
  expect(shown.text()).toContain('可继续编辑或放弃草稿')
})

it('stays in the room with an unsaved edit if the local draft failed to persist', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  vi.mocked(api.peerDraft).mockRejectedValueOnce(new Error('disk full'))
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    onUpdate(
      {
        state: { ...room, owner: false, permission: 'edit', phase: 'connected' },
        signals: [],
        outgoing: [],
        document: {
          project: '海边灯塔',
          document: room.room,
          rev: 1,
          name: '第一场',
          items: [{ key: 'scene', kind: 'script', name: '剧本', value: '起风了。' }],
        },
      },
      'direct',
    )
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('剧本')
  await shown.type('剧本', '渡轮靠岸。')
  await shown.click('返回本机')
  await shown.click('确认退出')
  await shown.settle()
  expect(shown.valueOf('剧本')).toBe('渡轮靠岸。')
  expect(shown.text()).toContain('草稿保存失败')
  expect(api.peerLeave).not.toHaveBeenCalled()
})

it('shows where the local draft is during reapproval without revealing it in a new room', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const member: PeerRoom = { ...room, owner: false, permission: 'edit', phase: 'paused' }
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'paused') => void) => {
    onUpdate(
      {
        state: member,
        signals: [],
        outgoing: [],
        draft: { key: 'story', value: '本地未发布的片段', status: 'draft' },
      },
      'paused',
    )
    return () => undefined
  }) as typeof link)
  vi.mocked(api.peerAccept).mockResolvedValueOnce({ ...member, room: '07d3b46a-9fee-44e3-8d91-311c5dc3e60f', phase: 'checking' })
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('重新协作')
  await shown.settle()
  expect(shown.text()).toContain('草稿已保存在本机')
  await shown.type('邀请链接', 'https://collab.example.com/#invite=new')
  await shown.click('核对邀请')
  await shown.click('检查连接')
  await shown.click('确认')
  await shown.settle()
  expect(shown.text()).toContain('等待同意')
  expect(shown.text()).toContain('草稿已保存在本机')
  expect(shown.text()).not.toContain('本地未发布的片段')
})

it('unlocks the next edit after the owner confirms the previous draft', async () => {
  vi.mocked(api.peerSettings).mockResolvedValue({ available: true, enabled: true, origin: 'https://collab.example.com' })
  const state: PeerRoom = { ...room, owner: false, permission: 'edit', phase: 'connected' }
  const snapshot = (rev: number, value: string): PeerUpdate => ({
    state,
    signals: [],
    outgoing: [],
    document: {
      project: '海边灯塔',
      document: room.room,
      rev,
      name: '第一场',
      items: [{ key: 'scene', kind: 'script', name: '剧本', value }],
    },
  })
  let update: ((value: PeerUpdate, connection: 'direct') => void) | undefined
  link.mockImplementationOnce(((_api: Api, _initial: PeerRoom, onUpdate: (value: PeerUpdate, connection: 'direct') => void) => {
    update = onUpdate
    onUpdate(snapshot(1, '起风了。'), 'direct')
    return () => undefined
  }) as typeof link)
  const shown = mount(
    <CollaborationProvider store={page()}>
      <CollaborationButton />
    </CollaborationProvider>,
  )
  await shown.settle()
  await shown.click('协作')
  await shown.click('邀请协作')
  await shown.click('剧本')
  await shown.type('剧本', '雨停了。')
  await shown.click('提交')
  await shown.settle()
  expect(shown.text()).toContain('已发送')
  await shown.settle(() => update?.(snapshot(2, '雨停了。'), 'direct'))
  expect(shown.text()).not.toContain('已发送')
  await shown.type('剧本', '渡轮靠岸。')
  await shown.settle()
  expect(api.peerDraft).toHaveBeenLastCalledWith(room.room, 'scene', '渡轮靠岸。')
})
