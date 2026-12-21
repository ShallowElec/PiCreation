import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { canvasMedia, Library } from './Library'
import type { Film } from '@picreation/kernel/shared/film'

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
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../bridge', () => bridge)
const asset = `${'a'.repeat(64)}.png`
const film: Film = {
  activeEpisode: 'e',
  episodes: [
    {
      id: 'e',
      name: '第 1 集',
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
      takes: [],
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
const store = { state: { doc: { nodes: {} } } } as never
const render = (over: Partial<React.ComponentProps<typeof Library>> = {}) => {
  const onChange = vi.fn().mockResolvedValue(true)
  const props = {
    store,
    film,
    onChange,
    readOnly: false,
    onUse: vi.fn(),
    onClose: vi.fn(),
    shotId: 's',
    ...over,
  }
  return { props, onChange, page: mount(<Library {...props} />) }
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
  const mediaFilm: Film = {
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
it('keeps a canvas video asset while carrying its playback metadata', () => {
  const video = `${'b'.repeat(64)}.mp4`
  const poster = `${'c'.repeat(64)}.png`
  const fromCanvas = {
    state: {
      doc: {
        nodes: {
          node: {
            type: 'image',
            params: {
              name: '渡轮',
              recipe: null,
              results: [{ asset: video, kind: 'video', width: 1280, height: 720, duration: 4, fps: 24, poster }],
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
  expect(canvasMedia(fromCanvas)).toEqual([{ asset: video, kind: 'video', name: '渡轮', nodeId: 'node', poster, duration: 4 }])
})
it('adds an entity with a frozen initial revision', async () => {
  const { onChange, page } = render()
  await page.click('设定')
  await page.type('新设定名称', '林遥')
  await page.click('添加')
  expect(onChange.mock.calls[0]?.[0].entities[0]).toMatchObject({
    name: '林遥',
    kind: 'character',
    revisions: [{ notes: '', references: [] }],
  })
})

it('binds the first setting from a storyboard shot without replacing any story data', async () => {
  const unbound: Film = {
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
  const { onChange, page } = render({ film: unbound })
  await page.click('设定')
  expect(page.text()).toContain('缺图')
  expect(page.text()).toContain('未用于此镜')
  await page.click('用于此镜')
  const saved = onChange.mock.calls.at(-1)?.[0] as Film
  expect(saved.episodes[0]?.shots).toEqual([{ id: 's', references: [{ entityId: 'lin', revisionId: 'rev-1' }] }])
})

it('adds a picture only to the chosen visual setting while leaving a voice without a picture warning', async () => {
  const settings: Film = {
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
  const { onChange, page } = render({ film: settings })
  await page.click('设定')
  expect(page.text()).toContain('缺图')
  expect(page.text()).not.toContain('待补声音')
  await page.click('展开管理器')
  await page.click('添加图片：防波堤')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = onChange.mock.calls.at(-1)?.[0] as Film
  expect(saved.entities.find((entity) => entity.id === 'lin')?.revisions[0]?.references).toEqual([film.materials[0]?.source])
  expect(saved.entities.find((entity) => entity.id === 'voice')?.revisions[0]?.references).toEqual([])
})

it('keeps a selected old setting version until the user explicitly updates this shot', async () => {
  const versioned: Film = {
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
        takes: [
          {
            id: 'take',
            shotId: 's',
            source: { asset, kind: 'image', name: '已选画面' },
            created: 1,
            references: [{ entityId: 'lin', revisionId: 'old' }],
            notes: '',
            by: '本机',
          },
        ],
      },
    ],
  }
  const { onChange, page } = render({ film: versioned })
  await page.click('设定')
  expect(page.text()).toContain('旧版本')
  await page.click('更新版本')
  const saved = onChange.mock.calls.at(-1)?.[0] as Film
  expect(saved.episodes[0]?.shots[0]?.references).toEqual([{ entityId: 'lin', revisionId: 'new' }])
  expect(saved.episodes[0]?.takes[0]?.references).toEqual([{ entityId: 'lin', revisionId: 'old' }])
})

it('imports several selected files together and reports unsupported files without discarding valid ones', async () => {
  const first = `${'b'.repeat(64)}.png`
  const second = `${'c'.repeat(64)}.png`
  bridge.api.importImage.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const { onChange, page } = render()
  const files = [
    { name: '海面.png', type: 'image/png', arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0)) },
    { name: '录音.pdf', type: 'application/pdf', arrayBuffer: vi.fn() },
    { name: '渡轮.png', type: 'image/png', arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0)) },
  ] as unknown as File[]
  await page.fire('change', '导入媒体', {}, { files })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
  const saved = onChange.mock.calls.at(-1)?.[0] as Film
  expect(saved.materials.map((material) => material.source.asset)).toEqual([asset, first, second])
  expect(page.text()).toContain('1 个失败')
  expect(page.text()).toContain('无法读取媒体信息')
})

it('freezes a referenced setting revision and copies it before later edits', async () => {
  const frozen: Film = {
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
  const { onChange, page } = render({ film: frozen })
  await page.click('设定')
  await page.click('管理')
  expect(page.tagged('textarea').find((textarea) => textarea['aria-label'] === '林遥 说明')).toEqual(
    expect.objectContaining({ disabled: '' }),
  )
  expect(page.text()).toContain('保存新版本')
  await page.click('保存新版本')
  const saved = onChange.mock.calls.at(-1)?.[0] as Film
  const entity = saved.entities[0]!
  expect(entity.revisions).toEqual([
    expect.objectContaining({ id: 'rev-1', notes: '旧说明' }),
    expect.objectContaining({ notes: '旧说明' }),
  ])
  expect(entity.current).not.toBe('rev-1')
})
