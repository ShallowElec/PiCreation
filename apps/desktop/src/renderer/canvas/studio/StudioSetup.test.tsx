import type { BackendInfo, EnvInfo } from '@picreation/kernel/shared/api'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { studioAccepts, studioTitle, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { LibraryItem, StudioKind } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AskCard } from '../../ask/AskCard'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { jump } from '../../places/places'
import { useStore, type Store } from '../../store'
import { studioChoices } from './actions'
import { StudioDialog } from './fields'
import { StudioAsks, StudioInstall, StudioSetup } from './StudioSetup'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
beforeEach(() => {
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const image: StudioMedia = { kind: 'image', width: 512, height: 320, asset: 'a'.repeat(64) + '.png' }
const video: StudioMedia = { ...image, kind: 'video', asset: 'b'.repeat(64) + '.mp4', duration: 3, fps: 24 }
const licence = { name: 'S-Lab', commercial: false, terms: '仅限非商用研究，请确认授权。', url: 'https://example.org/terms' }

function source(kind: StudioKind) {
  const speech = kind === 'voice' || kind === 'align'
  const backend = speech ? 'audio-cpp' : `workshop-${kind}`
  const id = kind === 'voice' ? 'qwen3-voice-design' : kind === 'align' ? 'qwen3-forced-aligner' : `weights-${kind}`
  const plugin = speech ? 'audio' : 'workshop'
  const item: LibraryItem = {
    id,
    kind: 'model',
    name: `${kind} 模型`,
    state: 'available',
    size: 320e6,
    licence,
    ...(!speech && { setup: { python: backend } }),
  }
  const env: EnvInfo = { id: backend, plugin, name: '本机环境', backend, bytes: 1e9, state: 'absent', previous: false }
  const info: BackendInfo = {
    runsOn: {},
    models: [
      {
        id,
        offer: id,
        name: item.name,
        backend,
        tiers: [],
        licence,
        lacking: ['模型'],
        capabilities: [speech ? 'studio-audio' : 'studio-image'],
        creative: { studio: { kind, video: true, audio: true } },
      },
    ],
    backends: [
      {
        id: backend,
        plugin,
        name: '本地引擎',
        local: true,
        ready: false,
        problem: '请先安装运行环境',
        offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
        library: {
          items: speech ? [{ id: 'engine:cpu', kind: 'engine', name: 'audio.cpp', state: 'available', recommended: true }, item] : [item],
        },
      },
    ],
  }
  const { store } = openProject([], undefined, {
    backend: info,
    envs: speech ? [] : [env],
    asks: [],
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  })
  return { store, info, item, env, backend }
}

function Menu({ store, media = image }: { store: Store; media?: StudioMedia | null }) {
  const info = useStore(store, (s) => s.backend)
  const choices = studioChoices(info, store.state.envs).filter((c) => studioAccepts(c.tool, media ?? undefined))
  return (
    <StudioSetup
      store={store}
      online={store.state.online}
      media={media ?? undefined}
      info={info}
      choices={choices}
      split={false}
      open={(to) => jump(store, to)}
    />
  )
}

it.each<[StudioKind, StudioMedia | null]>([
  ['ink', image],
  ['pins', video],
  ['vector', image],
  ['align', video],
  ['voice', null],
  ['grade', video],
  ['tryon', image],
  ['matte', video],
  ['clean', video],
  ['manga', image],
  ['tween', image],
  ['keyer', video],
  ['model3d', image],
  ['scene3d', { ...video, mesh: `${'a'.repeat(64)}.glb` }],
])('installs %s from the toolbox through one model request even with its engine absent', async (kind, media) => {
  const { store, item, backend } = source(kind)
  const env = vi.spyOn(api, 'envInstall')
  const component = vi.spyOn(api, 'componentInstall')
  const page = mount(<Menu store={store} media={media} />)
  await page.settle()
  expect(api.libraryCall).not.toHaveBeenCalled()
  await page.click(`一键安装${studioTitle[kind]}`)
  expect(api.libraryCall).toHaveBeenCalledExactlyOnceWith('download', [item.id], backend)
  expect(env).not.toHaveBeenCalled()
  expect(component).not.toHaveBeenCalled()
  expect(store.state.place.place).toBe('canvas')
})

const reconstructions = [
  ['trellis2', 'TRELLIS.2 · 高质量建模'],
  ['pixal3d', 'Pixal3D · 忠实还原'],
] as const

it.each(reconstructions)('installs only the selected %s group alongside the other modeling tools', async (method, label) => {
  const { info, store } = source('model3d')
  const items: LibraryItem[] = []
  for (const [reconstruction, name] of reconstructions) {
    const id = `studio:${reconstruction}`
    items.push({ id, name, kind: 'model', state: 'available' })
    info.models.push({
      id,
      name,
      backend: 'comfyui',
      tiers: [],
      capabilities: ['studio-image'],
      creative: { studio: { kind: 'model3d', reconstruction } },
      lacking: ['建模文件'],
    })
  }
  info.backends.push({
    id: 'comfyui',
    plugin: 'comfyui',
    name: 'ComfyUI',
    local: true,
    ready: true,
    offers: info.backends[0]!.offers,
    library: { items },
  })
  const page = mount(<Menu store={store} />)
  await page.settle()
  expect(page.said()).toContain('一键安装图片建模')
  await page.click(`一键安装${label}`)
  expect(api.libraryCall).toHaveBeenCalledExactlyOnceWith('download', [`studio:${method}`], 'comfyui')
})

it('keeps permission in front of the native toolbox and never starts a second request after a refusal', async () => {
  const { store } = source('clean')
  const request = Promise.withResolvers<void>()
  vi.mocked(api.libraryCall).mockReturnValueOnce(request.promise)
  const answer = vi.spyOn(api, 'answerAsk').mockResolvedValue(undefined)
  const page = mount(
    <>
      <AskCard store={store} />
      <StudioDialog label="创作工具箱" close={vi.fn()}>
        <Menu store={store} media={video} />
        <StudioAsks store={store} />
      </StudioDialog>
    </>,
  )
  await page.click('一键安装视频消除')
  await page.settle(() =>
    store.set({
      asks: [
        {
          id: 'confirm',
          title: '确认模型许可',
          origin: { kind: 'plugin', label: '本机工作室' },
          danger: true,
          accept: '确认授权并安装',
          decline: '不安装',
          at: 0,
          expiresAt: Number.MAX_SAFE_INTEGER,
        },
      ],
    }),
  )
  expect(
    page
      .tagged('dialog')
      .filter((d) => 'open' in d)
      .map((d) => d['aria-label']),
  ).toEqual(['创作工具箱', '插件确认'])
  expect(page.said().filter((s) => s === '确认授权并安装')).toHaveLength(1)
  expect(answer).not.toHaveBeenCalled()
  await page.click('不安装Esc')
  expect(answer).toHaveBeenCalledExactlyOnceWith('confirm', { action: 'decline' })
  await page.settle(() => {
    store.set({ asks: [] })
    request.reject(new KernelError('refused', '已取消安装'))
  })
  expect(page.text()).toContain('已取消安装')
  expect(page.text()).not.toContain('安装失败')
  expect(page.said()).toContain('一键安装视频消除')
  expect(api.libraryCall).toHaveBeenCalledTimes(1)
})

it('restores a missing environment by the original offer, not the imported file hash', async () => {
  const { store, info, item, backend } = source('ink')
  info.models[0]!.id = `sha256:${'2'.repeat(64)}`
  item.size = 0
  const choice = studioChoices(info, store.state.envs)[0]!
  const page = mount(<StudioInstall choice={choice} store={store} online />)
  await page.click('一键安装智能提线')
  expect(api.libraryCall).toHaveBeenCalledExactlyOnceWith('download', [item.id], backend)
  expect(page.text()).toContain('运行环境')
})

it('keeps the ComfyUI setup route discoverable when TripoSR is already usable', () => {
  const { store, info, item } = source('model3d')
  info.backends[0]!.ready = true
  delete info.models[0]!.lacking
  item.state = 'installed'
  const page = mount(<Menu store={store} />)
  expect(page.text()).toContain('TRELLIS.2、Pixal3D')
  expect(page.text()).toContain('在「引擎与平台」安装 ComfyUI')
  expect(page.text()).toContain('「图片建模」一键安装权重')
})

it('shows the local server’s own missing-file instructions when it cannot install a managed group', () => {
  const { store, info } = source('model3d')
  info.backends[0]!.ready = true
  const model = info.models[0]!
  model.id = 'studio:pixal3d'
  delete model.offer
  model.creative = { studio: { kind: 'model3d', reconstruction: 'pixal3d' } }
  model.note = '请把 pixal3d.safetensors 放入本机 ComfyUI 的 models 文件夹后刷新'
  const choice = studioChoices(info, store.state.envs)[0]!
  const page = mount(<StudioInstall choice={choice} store={store} online />)
  expect(page.text()).toContain(model.note)
  expect(page.said().filter((label) => label.startsWith('一键安装'))).toEqual([])
})

it('keeps the restrictions and source available for an imported model without an install action', () => {
  const { store, info, item } = source('clean')
  item.state = 'installed'
  const choice = studioChoices(info, store.state.envs)[0]!
  const page = mount(<StudioInstall choice={choice} store={store} online />)
  expect(page.links()).toContainEqual({ name: '来源与许可', href: licence.url })
  expect(page.text()).toContain(licence.terms)
  expect(page.said()).not.toContain('一键安装视频消除')
})

it('shows live Python setup progress and cancels or retries the same complete offer', async () => {
  const { store, env, item, backend, info } = source('ink')
  env.state = 'installing'
  env.progress = { fraction: 0.35, phase: '安装依赖' }
  item.state = 'downloading'
  const page = mount(<Menu store={store} />)
  expect(page.text()).toContain('安装依赖35%')
  await page.click('取消安装智能提线')
  expect(api.libraryCall).toHaveBeenLastCalledWith('cancel', [item.id], backend)
  const failure = { ...item, state: 'failed' as const, problem: '网络中断，请重试' }
  await page.settle(() =>
    store.set({
      envs: [{ ...env, state: 'failed' }],
      backend: { ...info, backends: [{ ...info.backends[0]!, library: { items: [failure] } }] },
    }),
  )
  expect(page.text()).toContain(failure.problem)
  await page.click('重试智能提线')
  expect(api.libraryCall).toHaveBeenLastCalledWith('download', [item.id], backend)
})

it.each(['权限', '显存', '环境', '远程', '未启用'] as const)('does not offer an unsafe local installation: %s', async (reason) => {
  const { store, info } = source('ink')
  if (reason === '权限') store.set({ principal: { ...store.state.principal, scopes: ['view', 'own', 'edit', 'run'] } })
  if (reason === '显存') info.models[0]!.unfit = '显存不足'
  if (reason === '环境') store.set({ envs: [] })
  if (reason === '远程') info.backends[0]!.machine = 'worker'
  if (reason === '未启用') info.backends = []
  const page = mount(<Menu store={store} />)
  await page.settle()
  expect(page.said()).not.toContain('一键安装智能提线')
  expect(page.text()).toContain(
    { 权限: '联系所有者', 显存: '显存不足', 环境: '找不到运行环境', 远程: '未载入', 未启用: '检查插件' }[reason],
  )
  expect(api.libraryCall).not.toHaveBeenCalled()
})
