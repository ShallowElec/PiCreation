import { builtinCommands, CommandBus } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { filmId, readFilm } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE, readImage, type Result } from '@picreation/kernel/shared/image'
import { linesOf } from '@picreation/kernel/shared/shotLength'
import { shotShows } from '@picreation/kernel/shared/shots'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import { importManga } from '@picreation/kernel/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { useStore } from '../../store'
import { StoryEditor } from '../../storyboard/StoryEditor'
import type { EditorProps } from './fields'
import { StudioShell } from './Studio'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

type Draft = Pick<EditorProps<'manga'>, 'spec' | 'media'>
const image = (letter: string): StudioMedia => ({ kind: 'image', asset: `${letter.repeat(64)}.png`, width: 800, height: 600 })
const [original, second, sample, overlay, other, right, left] = [
  image('a'),
  image('b'),
  image('c'),
  image('d'),
  image('e'),
  image('f'),
  image('0'),
] as const
const tool = { kind: 'manga' } as const
const draft: Draft = { spec: { ...tool, names: ['小舟'], ocr: true }, media: [original, second, sample] }
const settings = { model: '', tier: '', width: 800, height: 600, count: 1 }
const backend: BackendInfo = {
  models: [{ id: 'manga', name: '漫画拆解', backend: 'local', tiers: [], creative: { studio: tool }, capabilities: ['studio-image'] }],
  backends: [
    {
      id: 'local',
      name: '本机',
      plugin: 'tools',
      local: true,
      ready: true,
      offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
    },
  ],
  runsOn: {},
}
const recipe = { ...defaultRecipe(settings, backend), model: 'manga' }
const made: Result = {
  ...overlay,
  made: { recipe: { ...recipe, creation: { studio: draft } }, inputs: [] },
  studioData: {
    pages: [
      {
        panels: [
          [0.5, 0, 1, 1],
          [0, 0, 0.5, 1],
        ],
        characters: [{ name: '小舟', box: [0.45, 0.25, 0.8, 0.9] }],
        dialogue: [
          { panel: 1, box: [0.5, 0.1, 0.9, 0.2], speaker: '小舟', text: '走吧' },
          { panel: 0, box: [0.6, 0.5, 0.9, 0.6], text: '等一等！' },
          { box: [0.45, 0.5, 0.55, 0.6], text: '等等我。' },
        ],
      },
      { panels: [], characters: [], dialogue: [{ box: [0, 0, 1, 1], text: '', speaker: '音效' }] },
    ],
  },
}
const position = { x: 0, y: 0 }
const story = { title: '渡口', script: '天快亮了。', shots: [storyShot('old', { action: '开场', sound: '海浪' })] }
const storyId = filmId('story', 'episode-1')
const card = (id: string, name: string, results: Result[]) => ({
  id,
  type: IMAGE,
  position,
  params: { name, recipe: null, results, current: results.length - 1, size: 320 },
})

function editor(reuse = true) {
  const nodes = {
    page: card('page', '漫画', [made, other]),
    second: card('second', '下页', [second]),
    sample: card('sample', '侧脸', [sample]),
    [storyId]: { id: storyId, type: 'story', position, params: story },
  }
  const doc = { nodes, edges: {} }
  const { store, saves } = openProject([], doc, {
    settings,
    backend,
    envs: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    project: { name: '渡口', dir: '/project' },
    preferences: { keys: {}, budget: null },
    principal: { id: 'owner', name: '作者', kind: 'person', scopes: ['view', 'edit'] },
  })
  const assets = new Set([original, second, sample, overlay, other, right, left].map((m) => m.asset))
  let n = 0
  const bus = new CommandBus([...builtinCommands, importManga((asset) => assets.has(asset))], {
    document: doc,
    newId: () => `still-${++n}`,
    onListenerError: (error) => {
      throw error
    },
  })
  bus.subscribe((broadcast) => store.update({ broadcast, history: {} }))
  saves.mockImplementation(async (request) => bus.execute({ ...request, actor: 'user' }))
  store.set({ studio: reuse ? { id: 'page', result: 0, reuse } : { id: 'page' } })
  function Panel() {
    const board = useStore(store, (s) => s.workspace === 'board')
    return board ? <StoryEditor store={store} mode="board" /> : <StudioShell store={store} />
  }
  const page = mount(<Panel />)
  const storyNow = () => readFilm(bus.document.nodes).film.episodes[0]!.story
  return { page, store, bus, saves, storyNow }
}

/** The test DOM has no bitmap decoder. Keep the browser boundary observable down to the pixel rectangle handed to the canvas. */
function pictures() {
  const rectangles: number[][] = []
  const decoded: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    decoded.push(url)
    return { ok: true, blob: async () => new Blob() }
  })
  vi.stubGlobal('createImageBitmap', async () => ({ width: 800, height: 600, close: vi.fn() }))
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { drawImage: (_image: unknown, ...rect: number[]) => rectangles.push(rect) }
      }
      async convertToBlob() {
        return new Blob()
      }
    },
  )
  const upload = vi.spyOn(api, 'importImage').mockImplementation(async () => (rectangles.at(-1)![0] ? right.asset : left.asset))
  return { decoded, rectangles, upload }
}

it('keeps samples paired with names and after the ordered pages when adding, moving and removing a page', async () => {
  const { page, store } = editor(false)
  await page.click('漫画拆解')
  await page.click('添加角色样照')
  await page.click('选择素材：侧脸')
  expect(page.text()).toContain('请为每张样照填写角色名')
  await page.type('角色名 1', '小舟')
  await page.click('添加漫画页')
  await page.click('选择素材：下页')
  await page.click('漫画页前移')
  await page.click('移除当前页')
  expect(page.tagged('img').find((image) => image.alt === '原图')?.src).toContain(other.asset)
  await page.click('移除样照 1')
  expect(page.said()).not.toContain('移除样照 1')
  await page.click('撤销修改')
  await page.click('撤销修改')
  await page.click('另存为新卡')
  const saved = readImage(store.state.doc.nodes[store.state.showNode!])?.recipe?.creation?.studio
  expect(saved).toEqual({ spec: { ...tool, names: ['小舟'], ocr: true }, media: [second, other, sample] })
  expect(studioProblem(saved!, tool, 'image')).toBeNull()
})

it('reviews each kind of detection, appends editable illustrated shots in one step and undoes the entire import', async () => {
  const { rectangles, decoded } = pictures()
  const { page, store, bus, storyNow } = editor()
  expect(page.tagged('img').find((image) => image.alt === '原图')?.src).toContain(original.asset)
  await page.fire('load', 'studio-surface-source')
  await page.click('分格 2')
  expect(page.said()).toContain('T1 · 小舟：走吧')
  await page.click('人物 1')
  await page.type('人物姓名', '小南')
  await page.click('对白 1')
  await page.type('说话人', '小南')
  await page.type('对白文字', '现在\n出发！')
  await page.click('撤销修改')
  expect(page.valueOf('对白文字')).toBe('走吧')
  await page.click('重做修改')
  expect(page.valueOf('对白文字')).toBe('现在\n出发！')
  await page.fire('change', '所属分格', {}, { value: '0' })
  await page.fire('keydown', '漫画原图', { key: 'ArrowRight' })
  expect(page.text()).toContain('未识别出分格')
  await page.type('对白文字', '再见')
  await page.click('追加到分镜')
  const [old, first, silent, free, last] = storyNow().shots
  expect(storyNow()).toMatchObject({ title: story.title, script: story.script })
  expect(old).toEqual(story.shots[0])
  expect(first).toMatchObject({ people: '小南', sound: '小南：现在 出发！\n对白：等一等！' })
  expect(silent?.sound).toBe('')
  expect(free?.sound).toBe('对白：等等我。')
  expect(linesOf(last!.sound)).toEqual([{ speaker: '对白', words: '再见' }])
  expect(decoded).toEqual([expect.stringContaining(original.asset)])
  expect(rectangles).toEqual([
    [400, 0, 400, 600, 0, 0, 400, 600],
    [0, 0, 400, 600, 0, 0, 400, 600],
  ])
  expect(
    storyNow()
      .shots.slice(1)
      .map(({ id }) => shotShows(bus.document, id)?.source.asset),
  ).toEqual([right.asset, left.asset, original.asset, second.asset])
  expect(store.state.workspace).toBe('board')
  expect(page.tagged('img').find((image) => image.alt === '镜头 2')?.src).toContain(right.asset)
  await page.click('单镜')
  await page.click('声音')
  expect(page.valueOf('声音')).toBe(first!.sound)
  await page.settle(() => {
    bus.undo({ actor: 'user' })
  })
  expect(storyNow()).toEqual(story)
  expect(shotShows(bus.document, first!.id)).toBeUndefined()
  expect(readFilm(store.state.doc.nodes).film.episodes[0]!.story).toEqual(story)
})

it('hides the old associations if just the cast changes, even with the same original and number of pages', async () => {
  const { page } = editor()
  await page.fire('load', 'studio-surface-source')
  await page.type('角色名 1', '小南')
  expect(page.said()).not.toContain('追加到分镜')
  expect(page.said()).not.toContain('人物 1')
  await page.type('角色名 1', '小舟')
  expect(page.said()).toContain('人物 1')
  await page.click('对白 2')
  await page.type('说话人', '小南')
  expect(page.said()).toContain('还原识别结果')
  await page.type('说话人', '')
  expect(page.said()).not.toContain('还原识别结果')
})

it.each(['permission', 'document', 'result', 'cancel'] as const)(
  'drops the pending import after a change of %s during the first crop',
  async (which) => {
    const { upload } = pictures()
    const { page, store, bus, saves, storyNow } = editor()
    const first = Promise.withResolvers<string>()
    upload.mockReturnValueOnce(first.promise)
    await page.click('追加到分镜')
    expect(page.said()).toContain('取消裁切')
    if (which === 'cancel') await page.click('取消裁切')
    await page.settle(() => {
      if (which === 'permission') store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
      if (which === 'document') store.set({ documentId: 'another' })
      if (which === 'result')
        bus.execute({ actor: 'user:other', command: 'node.setParams', args: { id: 'page', params: { results: [other], current: 0 } } })
      first.resolve(right.asset)
    })
    expect(saves).not.toHaveBeenCalled()
    expect(storyNow()).toEqual(story)
    expect(upload).toHaveBeenCalledTimes(1)
  },
)
