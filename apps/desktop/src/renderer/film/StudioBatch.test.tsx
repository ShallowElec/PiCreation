import { activeCut, activeEpisode, emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import type { BatchDisclosure, BatchPlan, BatchSpec, BatchStatus } from '@picreation/kernel/shared/studioBatch'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { useFilm } from './project'
import { StudioBatch } from './StudioBatch'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const spec: BatchSpec = {
  episodeIds: ['pier', 'tide'],
  cutIds: ['final', 'alternate'],
  assemble: true,
  generate: true,
  generator: 'coast',
  cap: { amount: 0.5, currency: 'USD' },
  rounds: 2,
  export: true,
}
const quote = [{ amount: 0.0004, currency: 'USD' }]
const planned: BatchPlan = {
  id: 'job',
  confirmation: 'first',
  rev: 0,
  state: 'planned',
  spec,
  blockers: [],
  warnings: ['第二集有受保护镜头'],
  cost: quote,
  spent: [],
  steps: [
    {
      episodeId: 'pier',
      episode: '码头',
      cut: '精剪',
      kind: 'generate',
      description: '向海风平台的远景模型发送镜头描述',
      state: 'pending',
      cost: quote,
    },
    { episodeId: 'tide', episode: '潮汐', cut: '短版', kind: 'audit', description: '检查画面和声音', state: 'pending', cost: [] },
  ],
}
const paused: BatchPlan = {
  ...planned,
  state: 'paused',
  confirmation: 'resume',
  spent: quote,
  steps: [{ ...planned.steps[0]!, state: 'done', result: '已补齐海面镜头' }, planned.steps[1]!],
}
const generators = [{ id: 'coast', name: '海风 · 远景' }]

async function open(batch?: BatchPlan) {
  const episodes = [
    { ...emptyEpisode('pier', '码头'), cuts: [emptyCut('draft', '粗剪'), emptyCut('final', '精剪')] },
    { ...emptyEpisode('tide', '潮汐'), cuts: [emptyCut('main', '正片'), emptyCut('alternate', '短版')] },
  ]
  const { film } = readFilm({})
  const { put } = filmEdit(film, { ...film, episodes }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, params, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }]))
  const { store, pass } = openProject(
    [],
    { nodes, edges: {} },
    {
      project: { dir: '/projects/tide', name: '潮汐' },
      principal: { id: 'alice', scopes: ['view', 'own', 'edit', 'run'] },
      backend: NOTHING_OFFERED,
      preferences: defaultPreferences('1'),
    },
  )
  store.set({ workspace: 'edit', opened: { episode: 'pier', cuts: { pier: 'final', tide: 'main' } } })
  const status = vi.spyOn(api, 'studioBatchStatus').mockResolvedValue({ batch, generators })
  const plan = vi.spyOn(api, 'studioBatchPlan').mockResolvedValue(planned)
  const disclosure = vi
    .spyOn(api, 'studioBatchDisclosure')
    .mockResolvedValue([{ step: 0, text: '提示词：潮汐涌入码头\n负面提示词：杂色\n引用：灯塔' }])
  const run = vi.spyOn(api, 'studioBatchRun').mockResolvedValue({ ...planned, state: 'done' })
  const stop = vi.spyOn(api, 'studioBatchStop').mockResolvedValue(paused)
  function Page() {
    const editor = useFilm(store)
    const episode = activeEpisode(editor.film)
    const cut = followCut(editor.doc, episode, activeCut(episode), store.state.backend)
    return (
      <StudioBatch
        store={store}
        editor={editor}
        episode={episode}
        cut={cut}
        selectedIds={[]}
        frame={0}
        readOnly={false}
        media={[]}
        busy={false}
        propose={vi.fn()}
        onSeek={vi.fn()}
        onRange={vi.fn()}
        onInspect={vi.fn()}
        onZoom={vi.fn()}
        onHandoff={vi.fn()}
        ask={vi.fn()}
        task={vi.fn()}
        present={vi.fn()}
      />
    )
  }
  const page = mount(<Page />)
  const check = (name: string) => page.fire('click', name, {}, { type: 'checkbox', checked: true })
  await page.settle()
  return { page, store, pass, status, plan, run, stop, check, disclosure }
}

it('plans the selected versions in episode order and requires the full scope and cap before any submission', async () => {
  const { page, plan, run, check } = await open()
  await page.click('全选')
  await page.fire('change', '潮汐的剪辑版本', {}, { value: 'alternate' })
  await check('生成缺失画面')
  await page.fire('change', '补图生成器', {}, { value: 'coast' })
  await page.fire('change', '每集本地修复轮数', {}, { value: '2' })
  await check('逐集导出')
  await page.type('币种', ' USD ')
  for (const amount of ['', '-1', '0x10', '1000000000.01']) {
    await page.type('费用上限', amount)
    await page.click('查看制作计划')
  }
  expect(plan).not.toHaveBeenCalled()
  await page.type('费用上限', '０．５')
  await page.click('查看制作计划')
  expect(plan).toHaveBeenCalledExactlyOnceWith('start 1', 0, spec)
  expect(page.text()).toMatch(/每集最多修复 2 轮.*0.5 USD.*0.0004 USD.*受保护镜头.*码头 · 精剪.*海风平台.*潮汐 · 短版.*检查画面和声音/s)
  await page.click('确认开始制作')
  expect(run).not.toHaveBeenCalled()
  await check('同意制作计划')
  await page.click('确认开始制作')
  expect(run).toHaveBeenCalledExactlyOnceWith('start 1', 'job', 'first')
})

it('withholds consent until every pending generation has its full prompt and references for this confirmation', async () => {
  const { page, status, disclosure, run } = await open(planned)
  expect(disclosure).toHaveBeenCalledExactlyOnceWith('start 1', 'job', 'first')
  expect(page.text()).toContain('提示词：潮汐涌入码头\n负面提示词：杂色\n引用：灯塔')
  const next = { ...planned, confirmation: 'replacement' }
  status.mockResolvedValue({ generators, batch: next })
  const delayed = Promise.withResolvers<BatchDisclosure[]>()
  disclosure.mockReturnValueOnce(delayed.promise)
  await page.click('刷新批次状态')
  expect(page.text()).not.toContain('引用：灯塔')
  expect(page.said()).not.toContain('确认开始制作')
  await page.settle(() => delayed.resolve([{ step: 1, text: '错误目标' }]))
  expect(page.text()).toContain('未能核对全部生成内容')
  expect(page.said()).not.toContain('确认开始制作')
  await page.click('刷新批次状态')
  expect(disclosure).toHaveBeenLastCalledWith('start 1', 'job', 'replacement')
  expect(page.said()).toContain('确认开始制作')
  expect(run).not.toHaveBeenCalled()
})

it('keeps a local-only batch available without generation rights or an associated card', async () => {
  const { page, store, plan, run } = await open()
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view', 'own', 'edit'] } }))
  await page.click('查看制作计划')
  expect(plan).toHaveBeenCalledExactlyOnceWith('start 1', 0, {
    episodeIds: ['pier'],
    cutIds: ['final'],
    assemble: true,
    generate: false,
    rounds: 0,
    export: false,
  })
  expect(run).not.toHaveBeenCalled()
})

it('reopens paused, follows live progress, and discards late results after a pause and a separately confirmed cancellation', async () => {
  vi.useFakeTimers()
  const { page, pass, status, run, stop, check, disclosure } = await open(paused)
  expect(disclosure).not.toHaveBeenCalled()
  const delayed = Promise.withResolvers<BatchPlan>()
  run.mockReturnValue(delayed.promise)
  expect(page.text()).toContain('已补齐海面镜头')
  expect(page.text()).toContain('已记账：0.0004 USD')
  await page.click('确认继续制作')
  expect(run).not.toHaveBeenCalled()
  await check('同意制作计划')
  await page.click('确认继续制作')
  expect(run).toHaveBeenCalledExactlyOnceWith('start 1', 'job', 'resume')
  status.mockResolvedValueOnce({
    generators,
    batch: { ...paused, state: 'running', steps: [paused.steps[0]!, { ...paused.steps[1]!, state: 'running', progress: 0.4 }] },
  })
  await pass(1000)
  expect(page.text()).toContain('潮汐 · 审片 40%')
  expect(Number(page.tagged('span').find((item) => item.role === 'progressbar')?.['aria-valuenow'])).toBe(70)
  const slowRead = Promise.withResolvers<BatchStatus>()
  status.mockReturnValueOnce(slowRead.promise).mockResolvedValue({ generators, batch: { ...paused, confirmation: 'new' } })
  await pass(1000)
  await page.click('暂停制作')
  expect(stop).toHaveBeenCalledExactlyOnceWith('start 1', 'job', false)
  await page.settle(() => {
    slowRead.resolve({ generators, batch: { ...paused, state: 'running' } })
    delayed.resolve({ ...planned, state: 'done' })
  })
  expect(page.text()).toContain('逐集制作 · 已暂停')
  await page.click('确认继续制作')
  expect(run).toHaveBeenCalledTimes(1)
  await page.click('取消批次')
  expect(stop).toHaveBeenCalledTimes(1)
  stop.mockResolvedValueOnce({ ...paused, state: 'cancelled' })
  await page.click('确认取消批次')
  expect(stop).toHaveBeenLastCalledWith('start 1', 'job', true)
  expect(page.said()).toContain('新建批次')
  expect(page.said()).not.toContain('确认继续制作')
})

it('never shows a prior account’s draft, receipts or approval from an outstanding status read', async () => {
  const { page, store, status, run } = await open(paused)
  const old = Promise.withResolvers<BatchStatus>()
  status.mockReturnValueOnce(old.promise).mockResolvedValue({ generators: [] })
  await page.click('刷新批次状态')
  await page.settle(() => store.set({ principal: { ...store.state.principal, id: 'another' } }))
  await page.settle(() => old.resolve({ generators, batch: paused }))
  expect(page.text()).not.toContain('已补齐海面镜头')
  expect(page.said()).toContain('查看制作计划')
  expect(page.said()).not.toContain('确认继续制作')
  expect(run).not.toHaveBeenCalled()
})

it('invalidates approval on revision or permission changes and never sends an unknown charge twice', async () => {
  const { page, store, check, run, status } = await open(paused)
  await check('同意制作计划')
  await page.settle(() => store.set({ rev: 1 }))
  expect(page.text()).toContain('项目或版本已变更')
  await page.click('确认继续制作')
  const principal = store.state.principal
  status.mockResolvedValueOnce({ generators, batch: { ...paused, confirmation: 'fresh', rev: 1 } })
  await page.click('刷新批次状态')
  await page.settle(() => store.set({ principal: { ...principal, scopes: ['view', 'own', 'edit'] } }))
  expect(page.text()).toContain('没有运行权限')
  await page.settle(() => store.set({ principal }))
  await page.click('确认继续制作')
  expect(run).not.toHaveBeenCalled()
  run.mockRejectedValueOnce(new Error('连接中断'))
  status.mockResolvedValue({ generators, batch: { ...paused, rev: 1, blockers: ['上次请求计费状态未知'] } })
  await check('同意制作计划')
  await page.click('确认继续制作')
  expect(run).toHaveBeenCalledExactlyOnceWith('start 1', 'job', 'fresh')
  expect(page.text()).toContain('上次请求计费状态未知')
  expect(page.said()).not.toContain('确认继续制作')
})
