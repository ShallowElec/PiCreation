import type { Session } from '@picreation/kernel/shared/api'
import { callOf } from '@picreation/kernel/shared/steps'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store, type State } from '../store'
import { Library } from './Library'
import { canvasMedia } from './settingPictures'
import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'

const bridge = vi.hoisted(() => ({
  api: {
    listProjects: vi.fn().mockResolvedValue([]),
    importImage: vi.fn(),
    importMedia: vi.fn(),
    importUrl: vi.fn(),
    projectMedia: vi.fn().mockResolvedValue([]),
    adoptAssets: vi.fn().mockResolvedValue([]),
  },
}))

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../bridge', () => bridge)
const asset = `${'a'.repeat(64)}.png`
const film: OpenFilm = {
  activeEpisode: 'e',
  episodes: [
    {
      id: 'e',
      name: '第 1 集',
      story: { title: '', script: '', shots: [] },
      history: [],
      activeCut: 'cut',
      cuts: [
        {
          id: 'cut',
          name: '剪辑 1',
          fps: 24,
          width: 1920,
          height: 1080,
          clips: [],
          sounds: [],
          captions: [],
          locked: [],
          muted: [],
          solo: [],
          sync: [],
        },
      ],
      shots: [{ id: 's', references: [] }],
      reviews: [],
      exports: [],
    },
  ],
  materials: [
    { id: 'm', source: { asset, kind: 'image', name: '防波堤' }, tags: ['海边'], collection: '第一集', origin: '导入', created: 1 },
  ],
  entities: [],
}
const shotOf = (id: string, action: string) => {
  const empty = { number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '' }
  return { id, action, ...empty, imageIds: [] }
}
/** A page's store that holds `state` besides what every one does. */
const storeOf = ({ state }: { state: Partial<State> }) => {
  const store = new Store(
    { document: { nodes: {}, edges: {} }, runs: [], preferences: {}, principal: { scopes: ['view', 'edit'] } } as unknown as Session,
    { state: 'idle' },
  )
  store.set(state)
  return store
}
const render = (over: Partial<React.ComponentProps<typeof Library>> = {}) => {
  const onChange = vi.fn().mockResolvedValue(true)
  const props = {
    store: storeOf({ state: {} }),
    film,
    onChange,
    readOnly: false,
    onUse: vi.fn(),
    onClose: vi.fn(),
    shotId: 's',
    ...over,
  }
  /** What the last edit makes of the film shown. */
  const edited = (): OpenFilm => {
    const next = vi.mocked(props.onChange).mock.lastCall![0]
    return typeof next === 'function' ? next(props.film) : next
  }
  return { props, onChange, edited, page: mount(<Library {...props} />) }
}

it('uses a material and carries its FilmSource in the media drag type', async () => {
  const { props, page } = render()
  await page.click('使用')
  expect(props.onUse).toHaveBeenCalledWith(film.materials[0]!.source)
  expect(page.text()).toContain('防波堤')
})

it('uses large visual cards with a contextual action while audio keeps a real listening control', async () => {
  const video = `${'d'.repeat(64)}.mp4`
  const audio = `${'e'.repeat(64)}.wav`
  const mediaFilm: OpenFilm = {
    ...film,
    materials: [
      { ...film.materials[0]!, id: 'video', source: { asset: video, kind: 'video', name: '很长的渡轮靠岸镜头名称' } },
      { ...film.materials[0]!, id: 'audio', source: { asset: audio, kind: 'audio', name: '父亲录音' } },
    ],
  }
  const { props, page } = render({ film: mediaFilm, useLabel: '替换画面' })
  expect(page.tagged('video')[0]).toEqual(expect.objectContaining({ class: 'film-library-thumb' }))
  expect(page.tagged('video')[0]).not.toHaveProperty('controls')
  expect(page.tagged('audio')[0]).toEqual(expect.objectContaining({ controls: '' }))
  expect(page.text()).toContain('替换画面')
  expect(page.text()).toContain('添加音频')
  await page.click('替换画面')
  expect(props.onUse).toHaveBeenCalledWith(mediaFilm.materials[0]!.source)
})

it('a material changed and not saved is as it was typed when the panel is opened again, until 取消', async () => {
  const props = { store: storeOf({ state: {} }) }
  const first = render(props).page
  await first.click('展开管理器')
  await first.click('编辑 防波堤')
  await first.type('防波堤 名称', '夜晚防波堤')
  first.show(null)
  const { page } = render(props)
  await page.click('展开管理器')
  expect(page.valueOf('防波堤 名称')).toBe('夜晚防波堤')
  await page.click('取消')
  await page.click('编辑 防波堤')
  expect(page.valueOf('防波堤 名称')).toBe('防波堤')
})

it('saves of a material only what was changed, over what someone else changed since', async () => {
  const { props, onChange, page } = render()
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  await page.type('防波堤 合集', '开场')
  const [material] = film.materials
  const theirs = { ...material!, source: { ...material!.source, name: '退潮' }, tags: ['海边', '夜景'] }
  page.show(<Library {...props} film={{ ...film, materials: [theirs] }} />)
  const shown = ['名称', '标签', '合集'].map((field) => page.valueOf(`退潮 ${field}`))
  await page.click('保存')
  const change = onChange.mock.lastCall![0] as (film: OpenFilm) => OpenFilm
  expect([shown, change({ ...film, materials: [theirs] }).materials]).toEqual([
    ['退潮', '海边，夜景', '开场'],
    [{ ...theirs, collection: '开场' }],
  ])
})

it('keeps no form in which nothing is changed, though it stays open', async () => {
  const { props, page } = render()
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  await page.type('防波堤 名称', '夜晚防波堤')
  await page.type('防波堤 名称', '防波堤')
  expect([props.store.state.unsent, page.valueOf('防波堤 名称')]).toEqual([{}, '防波堤'])
})

it('takes no words in a material’s form while it is saved, which would be lost', async () => {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const { page } = render({ onChange: () => promise })
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  const names = ['名称', '标签', '合集', '来源'].map((field) => `防波堤 ${field}`)
  const open = () => page.tagged('input').filter((field) => names.includes(field['aria-label']!) && !('readOnly' in field)).length
  const before = open()
  await page.click('保存')
  const saving = open()
  expect(page.said()).toContain('正在保存')
  await page.settle(() => resolve(false))
  expect([before, saving, open()]).toEqual([4, 0, 4])
})

it('takes words in a material’s form again once the connection is lost, and keeps them when its save is answered late', async () => {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const { props, page } = render({ onChange: () => promise })
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  await page.type('防波堤 合集', '开场')
  await page.click('保存')
  await page.settle(() => props.store.set({ online: false }))
  await page.type('防波堤 来源', '外景')
  await page.settle(() => resolve(true))
  expect(page.valueOf('防波堤 来源')).toBe('外景')
})

it('shows each unfiled canvas result once with its name, preview and canvas origin', async () => {
  const canvas = `${'b'.repeat(64)}.png`
  const video = `${'c'.repeat(64)}.mp4`
  const fromCanvas = {
    state: {
      doc: {
        nodes: {
          image: {
            type: 'image',
            params: {
              name: '海面',
              recipe: null,
              results: [{ asset: canvas, width: 1280, height: 720 }],
              current: 0,
              size: 1,
              steps: [],
              outputs: {},
            },
          },
          duplicate: {
            type: 'image',
            params: {
              name: '重复海面',
              recipe: null,
              results: [{ asset: canvas, width: 1280, height: 720 }],
              current: 0,
              size: 1,
              steps: [],
              outputs: {},
            },
          },
          video: {
            type: 'image',
            params: {
              name: '渡轮',
              recipe: null,
              results: [{ asset: video, kind: 'video', width: 1280, height: 720, duration: 4, fps: 24 }],
              current: 0,
              size: 1,
              steps: [],
              outputs: {},
            },
          },
          filed: {
            type: 'image',
            params: {
              name: '已入库',
              recipe: null,
              results: [{ asset, width: 1280, height: 720 }],
              current: 0,
              size: 1,
              steps: [],
              outputs: {},
            },
          },
        },
      },
    },
  } as never
  expect(canvasMedia(fromCanvas).map((source) => source.name)).toEqual(['海面', '重复海面', '渡轮', '已入库'])
  const { onChange, edited, page } = render({ store: storeOf(fromCanvas) })
  expect(page.said()).toEqual(expect.arrayContaining(['加入素材 海面']))
  expect(page.said()).toContain('加入素材 渡轮')
  expect(page.tagged('video')).toEqual(expect.arrayContaining([expect.objectContaining({ 'aria-label': '刷帧 渡轮' })]))

  await page.click('加入素材 海面')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = edited()
  expect(saved.materials.at(-1)).toMatchObject({ source: { asset: canvas, name: '海面' }, origin: '画布' })
})

it('edits material metadata with deduplicated tags without changing its source', async () => {
  const { onChange, edited, page } = render()
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  await page.type('防波堤 名称', '夜晚防波堤')
  await page.type('防波堤 标签', '海边，')
  expect(page.valueOf('防波堤 标签')).toBe('海边，')
  await page.type('防波堤 标签', '海边，夜景，海边')
  await page.type('防波堤 合集', '开场')
  await page.type('防波堤 来源', '画布')
  await page.click('保存')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = edited()
  expect(saved.materials[0]).toEqual({
    ...film.materials[0],
    source: { ...film.materials[0]!.source, name: '夜晚防波堤' },
    tags: ['海边', '夜景'],
    collection: '开场',
    origin: '画布',
  })
})

it('keeps a failed material edit for retry and removes only the library entry after confirmation', async () => {
  const onChange = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const { edited, page } = render({ onChange })
  await page.click('展开管理器')
  await page.click('编辑 防波堤')
  await page.type('防波堤 名称', '新名称')
  await page.click('保存')
  await vi.waitFor(() => expect(page.text()).toContain('保存失败，请重试'))
  expect(page.valueOf('防波堤 名称')).toBe('新名称')

  await page.click('移出素材')
  expect(page.text()).toContain('移出不会删除原文件或既有镜头')
  expect(onChange).toHaveBeenCalledTimes(1)
  await page.click('确认移出')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2))
  const saved = edited()
  expect(saved.materials).toEqual([])
  expect(saved.episodes).toEqual(film.episodes)
})

it.each<[string, (page: ReturnType<typeof render>['page']) => unknown, string]>([
  [
    'a picture by its address',
    async (page) => {
      bridge.api.importUrl.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      await page.type('图片网址', 'https://example.test/cover.png')
      await page.click('导入')
    },
    '导入失败，请重试',
  ],
  [
    'files',
    (page) => {
      bridge.api.importImage.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      const picture = { name: '封面.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(1) }
      return page.fire('change', '导入媒体', {}, { files: [picture], value: '' })
    },
    '1 个失败；封面.png：无法导入，请重试',
  ],
])('says that %s could not be imported, with the browser’s own words behind 详情', async (_, bring, said) => {
  const { page } = render()
  await bring(page)
  await vi.waitFor(() => expect(page.text()).toContain(said))
  expect(page.text()).not.toContain('Failed to fetch')
  await page.click('详情')
  expect(page.text()).toContain('Failed to fetch')
})

it('says which file of another project could not be had, and adds none', async () => {
  bridge.api.listProjects.mockResolvedValueOnce([{ key: 'other', name: '灯塔', dir: '/projects/other' }])
  const source = { asset: `${'b'.repeat(64)}.png`, kind: 'image', name: '退潮' }
  bridge.api.projectMedia.mockResolvedValueOnce([source])
  bridge.api.adoptAssets.mockResolvedValueOnce([source.asset])
  const { onChange, page } = render()
  await page.click('展开管理器')
  await page.fire('change', '选择其他项目', {}, { value: 'other' })
  await page.click('加入素材')
  expect(page.text()).toContain('无法从原来的项目取得「退潮」，请用「导入媒体」加入')
  expect(onChange).not.toHaveBeenCalled()
  // Once it can be had, what was said of it goes.
  await page.click('加入素材')
  expect([onChange.mock.calls.length, page.text().includes('无法从原来的项目')]).toEqual([1, false])
})

it('keeps a failed URL import for retry without storing its address', async () => {
  const address = 'https://example.test/private/cover.png?token=not-saved'
  const imported = `${'f'.repeat(64)}.png`
  bridge.api.importUrl.mockRejectedValueOnce(new Error('网络错误')).mockResolvedValueOnce(imported)
  const { onChange, edited, page } = render()
  await page.type('图片网址', address)
  await page.click('导入')
  await vi.waitFor(() => expect(page.text()).toContain('导入失败：网络错误'))
  expect(page.valueOf('图片网址')).toBe(address)

  await page.click('导入')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = edited()
  expect(saved.materials.at(-1)).toMatchObject({ source: { asset: imported, name: 'cover' }, origin: '网址' })
  expect(JSON.stringify(saved)).not.toContain(address)
})

it('does not offer material editing to a read-only viewer', async () => {
  const { page } = render({ readOnly: true })
  await page.click('展开管理器')
  expect(page.said()).not.toContain('编辑 防波堤')
})

it('distinguishes an empty library from a search with no matches', async () => {
  const { page } = render({ film: { ...film, materials: [] } })
  expect(page.text()).toContain('暂无素材')
  expect(page.text()).toContain('导入媒体')
  await page.type('搜索素材', '不存在')
  expect(page.text()).toContain('暂无素材')

  const filtered = render()
  await filtered.page.type('搜索素材', '不存在')
  expect(filtered.page.text()).toContain('没有匹配的素材')
})
it('keeps both card references and only playback metadata when an edit shows the same video as another card', () => {
  const video = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 1280, height: 720, duration: 4, poster: `${'c'.repeat(64)}.png` }
  const original = { ...video, asset: `${'d'.repeat(64)}.mp4`, duration: 8 }
  const step = { id: 'trim', on: true, kind: 'test.steps:trim', version: 1, settings: { end: 4 } }
  const outputs = { trim: { ...video, fps: 24, made: { input: original.asset, step: callOf(step), seed: 7 } } }
  const card = { type: 'image', position: { x: 0, y: 0 } }
  const params = { recipe: null, current: 0, size: 320 }
  const nodes = {
    first: { ...card, id: 'first', params: { ...params, name: '渡轮', results: [{ ...video, fps: 24, liked: true }] } },
    edit: { ...card, id: 'edit', params: { ...params, name: '截取', results: [original], steps: [step], outputs } },
  }
  const store = storeOf({ state: { doc: { nodes, edges: {} } } })
  expect(canvasMedia(store)).toEqual([
    { ...video, fps: 24, name: '渡轮', nodeId: 'first' },
    { ...video, fps: 24, name: '截取', nodeId: 'edit' },
  ])
})
it('adds an entity with a frozen initial revision', async () => {
  const { edited, page } = render()
  await page.click('设定')
  await page.type('新设定名称', '林遥')
  await page.click('添加')
  expect(edited().entities[0]).toMatchObject({
    name: '林遥',
    kind: 'character',
    revisions: [{ notes: '', references: [] }],
  })
})

it('binds the first setting from a storyboard shot without replacing any story data', async () => {
  const unbound: OpenFilm = {
    ...film,
    entities: [
      {
        id: 'lin',
        name: '林遥',
        kind: 'character',
        current: 'rev-1',
        revisions: [{ id: 'rev-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
    ],
    episodes: [{ ...film.episodes[0]!, shots: [] }],
  }
  const { edited, page } = render({ film: unbound })
  await page.click('设定')
  expect(page.text()).toContain('缺图')
  expect(page.text()).toContain('未用于此镜')
  await page.click('用于此镜')
  const saved = edited()
  expect(saved.episodes[0]?.shots).toEqual([{ id: 's', references: [{ entityId: 'lin', revisionId: 'rev-1' }], chosen: true }])
})

it('adds a picture only to the chosen visual setting while leaving a voice without a picture warning', async () => {
  const settings: OpenFilm = {
    ...film,
    entities: [
      {
        id: 'lin',
        name: '林遥',
        kind: 'character',
        current: 'lin-1',
        revisions: [{ id: 'lin-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
      {
        id: 'voice',
        name: '父亲',
        kind: 'voice',
        current: 'voice-1',
        revisions: [{ id: 'voice-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
    ],
  }
  const { onChange, edited, page } = render({ film: settings })
  await page.click('设定')
  expect(page.text()).toContain('缺图')
  expect(page.text()).not.toContain('待补声音')
  await page.click('展开管理器')
  await page.click('添加图片：防波堤')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = edited()
  expect(saved.entities.find((entity) => entity.id === 'lin')?.revisions[0]?.references).toEqual([film.materials[0]?.source])
  expect(saved.entities.find((entity) => entity.id === 'voice')?.revisions[0]?.references).toEqual([])
})

it('keeps a selected old setting version until the user explicitly updates this shot', async () => {
  const versioned: OpenFilm = {
    ...film,
    entities: [
      {
        id: 'lin',
        name: '林遥',
        kind: 'character',
        current: 'new',
        revisions: [
          { id: 'old', created: 1, notes: '旧造型', avoid: '', references: [{ asset, kind: 'image', name: '旧造型' }], variant: '' },
          { id: 'new', created: 2, notes: '新造型', avoid: '', references: [{ asset, kind: 'image', name: '新造型' }], variant: '' },
        ],
      },
    ],
    episodes: [
      {
        ...film.episodes[0]!,
        shots: [{ id: 's', references: [{ entityId: 'lin', revisionId: 'old' }] }],
      },
    ],
  }
  const { edited, page } = render({ film: versioned })
  await page.click('设定')
  expect(page.text()).toContain('旧版本')
  await page.click('更新版本')
  const saved = edited()
  expect(saved.episodes[0]?.shots[0]?.references).toEqual([{ entityId: 'lin', revisionId: 'new' }])
})

it('a person tells which picture is their main one and how many shots are on an older version, those of other episodes apart', async () => {
  const [front, side] = ['正面', '侧面'].map((name, i) => ({ asset: `${'de'[i]!.repeat(64)}.png`, kind: 'image' as const, name }))
  const version = (id: string, references: Entity['revisions'][number]['references']) => ({
    id,
    created: 1,
    notes: '',
    avoid: '',
    references,
    variant: '',
  })
  const old = { references: [{ entityId: 'lin', revisionId: 'old' }] }
  const versioned: OpenFilm = {
    ...film,
    entities: [
      { id: 'lin', name: '林遥', kind: 'character', current: 'new', revisions: [version('old', [side!]), version('new', [front!, side!])] },
    ],
    episodes: [
      {
        ...film.episodes[0]!,
        story: { title: '', script: '', shots: [shotOf('s', ''), shotOf('t', '')] },
        shots: [
          { id: 's', ...old },
          { id: 't', ...old },
        ],
      },
      {
        ...film.episodes[0]!,
        id: 'e2',
        story: { title: '', script: '', shots: [shotOf('u', '')] },
        shots: [{ id: 'u', ...old }],
      },
    ],
  }
  const { edited, page } = render({ film: versioned })
  await page.click('设定')
  expect(page.text()).toContain('正面主图移除侧面设为主图')
  expect(page.text()).toContain('2 个镜头还在用旧版全部更新其他集还有 1 个')
  const versions = () => edited().episodes.map(({ shots }) => shots.map(({ references }) => references[0]!.revisionId))
  await page.click('全部更新')
  expect(versions()).toEqual([['new', 'new'], ['old']])
  await page.click('其他集还有 1 个')
  expect(versions()).toEqual([['old', 'old'], ['new']])
})

it('imports several selected files together and reports unsupported files without discarding valid ones', async () => {
  const first = `${'b'.repeat(64)}.png`
  const second = `${'c'.repeat(64)}.png`
  bridge.api.importImage.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const { onChange, edited, page } = render()
  const files = [
    { name: '海面.png', type: 'image/png', arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0)) },
    { name: '录音.pdf', type: 'application/pdf', arrayBuffer: vi.fn() },
    { name: '渡轮.png', type: 'image/png', arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0)) },
  ] as unknown as File[]
  await page.fire('change', '导入媒体', {}, { files })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = edited()
  expect(saved.materials.map((material) => material.source.asset)).toEqual([asset, first, second])
  expect(page.text()).toContain('1 个失败')
  expect(page.text()).toContain('无法读取媒体信息')
})

it('shows the selected reference and removes it without deleting its material', async () => {
  const settings: OpenFilm = {
    ...film,
    entities: [
      {
        id: 'place',
        name: '海边',
        kind: 'place',
        current: 'a',
        revisions: [{ id: 'a', created: 1, notes: '', avoid: '', variant: '', references: [film.materials[0]!.source] }],
      },
    ],
  }
  const { edited, page } = render({ film: settings })
  await page.click('设定')
  expect(page.tagged('img')).toContainEqual(expect.objectContaining({ alt: '防波堤' }))
  expect(page.said()).not.toContain('添加图片：防波堤')
  await page.click('移除参考：防波堤')
  const next = edited()
  expect(next.entities[0]!.revisions[0]!.references).toEqual([])
  expect(next.materials).toEqual(film.materials)
})

it('a file uploaded where a person lacks a picture is theirs, though a shot has them already', async () => {
  const uploaded = `${'f'.repeat(64)}.png`
  bridge.api.importImage.mockResolvedValue(uploaded)
  const revision = { id: 'rev-1', created: 1, notes: '', avoid: '', references: [], variant: '' }
  const bound: OpenFilm = {
    ...film,
    entities: [{ id: 'lin', name: '林遥', kind: 'character', current: 'rev-1', revisions: [revision] }],
    episodes: [{ ...film.episodes[0]!, shots: [{ id: 's', references: [{ entityId: 'lin', revisionId: 'rev-1' }] }] }],
  }
  const { onChange, edited, page } = render({ film: bound })
  await page.click('设定')
  await page.fire('change', '上传「林遥」的参考图', {}, { files: [new File(['x'], '定妆.png', { type: 'image/png' })], value: '' })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(edited().entities[0]!.revisions).toEqual([{ ...revision, references: [{ asset: uploaded, kind: 'image', name: '定妆' }] }])
})

it('a person taken off a shot stays off it', async () => {
  const revision = { id: 'rev-1', created: 1, notes: '', avoid: '', references: [], variant: '' }
  const bound: OpenFilm = {
    ...film,
    entities: [{ id: 'lin', name: '林遥', kind: 'character', current: 'rev-1', revisions: [revision] }],
    episodes: [{ ...film.episodes[0]!, shots: [{ id: 's', references: [{ entityId: 'lin', revisionId: 'rev-1' }], chosen: false }] }],
  }
  const { edited, page } = render({ film: bound })
  await page.click('设定')
  await page.click('从此镜移除「林遥」')
  expect(edited().episodes[0]!.shots).toEqual([{ id: 's', references: [], chosen: true }])
})

it('a person just added tells how many shots name them, and 全部加上 puts them in those', async () => {
  const shots = ['s', 't', 'u'].map((id) => shotOf(id, id === 'u' ? '海面起雾' : '林遥回头'))
  const told: OpenFilm = { ...film, episodes: [{ ...film.episodes[0]!, story: { title: '', script: '', shots } }] }
  const { props, edited, page } = render({ film: told })
  await page.click('设定')
  await page.type('新设定名称', '林遥')
  await page.click('添加')
  const withLin = edited()
  page.show(<Library {...props} film={withLin} />)
  expect(page.text()).toContain('有 2 个镜头提到林遥')
  await page.click('全部加上')
  const change = vi.mocked(props.onChange).mock.lastCall![0] as (now: OpenFilm) => OpenFilm
  const after = change(withLin)
  expect(after.episodes[0]!.shots.filter(({ references }) => references.length).map(({ id }) => id)).toEqual(['s', 't'])
  // One taken off right after is not offered again.
  page.show(<Library {...props} film={{ ...after, episodes: withLin.episodes }} />)
  expect(page.text()).not.toContain('个镜头提到')
})

it('freezes a referenced setting revision and copies it before later edits', async () => {
  const frozen: OpenFilm = {
    ...film,
    entities: [
      {
        id: 'lin',
        name: '林遥',
        kind: 'character',
        current: 'rev-1',
        revisions: [
          { id: 'rev-1', created: 1, notes: '旧说明', avoid: '', references: [{ asset, kind: 'image', name: '林遥' }], variant: '' },
        ],
      },
    ],
    episodes: [{ ...film.episodes[0]!, shots: [{ id: 's', references: [{ entityId: 'lin', revisionId: 'rev-1' }] }] }],
  }
  const { edited, page, props } = render({ film: frozen })
  await page.click('设定')
  await page.click('管理')
  await page.type('林遥 说明', '短发')
  expect(props.onChange).not.toHaveBeenCalled()
  expect(page.said()).not.toContain('移除参考：林遥')
  expect(page.text()).toContain('已有镜头使用，保存新版本后才能更换图片')
  expect(page.said()).not.toContain('添加图片：防波堤')
  await page.click('保存新版本')
  const saved = edited()
  const entity = saved.entities[0]!
  expect(entity.revisions).toEqual([expect.objectContaining({ id: 'rev-1', notes: '旧说明' }), expect.objectContaining({ notes: '短发' })])
  expect(entity.current).not.toBe('rev-1')
})

it('lists the shots of a setting in the order of the storyboard', async () => {
  const revision = { id: 'v1', created: 1, notes: '短发', avoid: '', references: [film.materials[0]!.source], variant: '' }
  const lin: Entity = { id: 'lin', name: '林遥', kind: 'character', current: 'v1', revisions: [revision] }
  const story = { title: '', script: '', shots: ['a', 'b', 'c'].map((id) => shotOf(id, id)) }
  const shots = ['gone', 'c', 'a', 'b'].map((id) => ({ id, references: [{ entityId: 'lin', revisionId: 'v1' }] }))
  const { page } = render({ film: { ...film, entities: [lin], episodes: [{ ...film.episodes[0]!, story, shots }] } })
  await page.click('设定')
  await page.type('林遥 说明', '长发')
  expect(page.text()).toContain('镜头 1、镜头 2、镜头 3、镜头 已存档')
})
