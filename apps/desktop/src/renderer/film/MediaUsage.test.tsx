import { creationMedia } from '@picreation/kernel/shared/creationMedia'
import { activeEpisode, emptyEpisode, filmEdit, readFilm, type Episode } from '@picreation/kernel/shared/film'
import { IMAGE, NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type FilmClip, type FilmSource, type StoredCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { finishPicture, saveFilm } from './fakeFilm'
import { MediaUsage } from './MediaUsage'
import { useFilm } from './project'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const original: FilmSource = { name: '原画', kind: 'image', asset: `${'a'.repeat(64)}.png` }
const replacement: FilmSource = { name: '雨夜', kind: 'image', asset: `${'b'.repeat(64)}.png` }
const local = `${'c'.repeat(64)}.jpg`
const shot = {
  id: 'pier',
  number: 'A03',
  action: '渡轮驶入',
  imageIds: [],
  source: '',
  scene: '',
  sound: '',
  duration: '',
  people: '',
  references: '',
}
const clip = {
  id: 'pier',
  name: '渡轮驶入',
  shotId: shot.id,
  source: original,
  inFrame: 0,
  frames: 24,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
} satisfies FilmClip
const version = (id: string, name: string, frames: number, fps: number): StoredCut => ({
  ...emptyCut(id, name),
  fps,
  clips: [{ ...clip, id: 'start', source: replacement, frames }, clip],
})

function open(locked = false) {
  const params = {
    name: original.name,
    recipe: null,
    size: 100,
    current: 1,
    shotId: shot.id,
    results: [original, replacement].map(({ asset }) => ({ asset, width: 100, height: 100 })),
  }
  const image = { id: 'card', type: IMAGE, position: { x: 0, y: 0 }, params }
  const { store, others, saves, nodes } = openProject(
    [saveFilm, finishPicture],
    { nodes: { card: image }, edges: {} },
    {
      project: { dir: '/projects/film', name: '港口' },
      principal: { id: 'alice', scopes: ['view', 'edit', 'own'] },
      backend: NOTHING_OFFERED,
      preferences: defaultPreferences('1'),
    },
  )
  const current = version('live', '正片', 12, 24)
  if (locked) current.locked = ['picture']
  const episode: Episode = {
    ...emptyEpisode('tide', '第一集'),
    story: { title: '', script: '', shots: [shot] },
    cuts: [version('earlier', '初剪', 45, 30), current],
    activeCut: current.id,
  }
  const film = () => readFilm(nodes()).film
  const replace = (ep: Episode) => others('film.save', filmEdit(film(), { ...film(), episodes: [ep] }, nodes(), 1))
  replace(episode)
  store.set({ workspace: 'edit', opened: { episode: episode.id, cuts: { tide: current.id } } })
  const onSelect = vi.fn()
  const onRefresh = vi.fn()
  function Page({ disabled = false }: { disabled?: boolean }) {
    const editor = useFilm(store)
    return (
      <MediaUsage
        store={store}
        episode={activeEpisode(editor.film)}
        disabled={disabled}
        missing={[original.asset]}
        onSelect={onSelect}
        onRefresh={onRefresh}
      />
    )
  }
  const page = mount(<Page />)
  const choose = () =>
    page.fire('change', '选择本机文件', {}, { type: 'file', files: [new File(['picture'], '起雾.jpg', { type: 'image/jpeg' })] })
  const ref = creationMedia(store.state.doc, film(), store.state.backend).find(({ source }) => source.asset === replacement.asset)!.ref
  return { page, Page, others, onSelect, onRefresh, choose, saves, film, ref, replace, episode }
}

it('traces a shot across versions using each frame rate and jumps only to the item in the active version', async () => {
  const { page, onSelect } = open()
  await page.type('搜索素材使用情况', '原画')
  expect(page.text()).toContain('第一集 · 镜头 A03 · 版本 1')
  expect(page.text()).not.toContain('版本 1（使用中）')
  expect(page.text()).toContain('镜头 A03 · 渡轮驶入')
  expect(page.text()).toMatch(/第一集 · 正片.*00:00:00:12 · 第 12 帧.*第一集 · 初剪.*00:00:01:15 · 第 45 帧/s)
  expect(page.said().filter((name) => name.startsWith('定位'))).toEqual(['定位 镜头 A03 · 渡轮驶入 第 12 帧'])
  await page.click('定位 镜头 A03 · 渡轮驶入 第 12 帧')
  expect(onSelect).toHaveBeenCalledWith('pier')
})

it('checks the original file behind a search result and commits only the live cut in one edit', async () => {
  const { page, ref, saves, film } = open()
  const probe = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('x', { status: 206 }))
  await page.type('搜索替换素材', '雨夜')
  await page.fire('change', '替换素材', {}, { value: ref })
  await page.click('确认重连')
  expect(page.text()).toContain('无法读取所选素材的原件')
  expect(saves).not.toHaveBeenCalled()
  await page.click('确认重连')
  expect(probe.mock.calls[0]?.[0]).toBe(`assets/${replacement.asset}`)
  expect(film().episodes[0]!.cuts.map((cut) => cut.clips[1]?.source?.asset)).toEqual([original.asset, replacement.asset])
  expect(saves).toHaveBeenCalledOnce()
})

it('does not upload a file before confirmation and cancels without adding a source or changing the cut', async () => {
  const { page, choose, film, saves } = open()
  const task = Promise.withResolvers<string>()
  const upload = vi.spyOn(api, 'importImage').mockReturnValue(task.promise)
  await choose()
  expect(upload).not.toHaveBeenCalled()
  await page.click('导入并重连')
  await page.click('取消重连')
  await page.settle(() => task.resolve(local))
  expect(upload.mock.calls[0]?.[1]?.aborted).toBe(true)
  expect(saves).not.toHaveBeenCalled()
  expect(film().materials).toEqual([])
})

it('imports a new file and relinks the cut together, but restoring identical bytes only refreshes the check', async () => {
  const { page, choose, film, saves, onRefresh } = open()
  vi.spyOn(api, 'importImage').mockResolvedValueOnce(original.asset).mockResolvedValueOnce(local)
  await choose()
  await page.click('导入并重连')
  expect(onRefresh).toHaveBeenCalledOnce()
  expect(saves).not.toHaveBeenCalled()
  await choose()
  await page.click('导入并重连')
  expect(film().materials.map(({ source }) => source.name)).toEqual(['起雾'])
  expect(film().episodes[0]?.cuts[1]?.clips[1]?.source?.asset).toBe(local)
  expect(saves).toHaveBeenCalledOnce()
})

it('relinks with an upload during which a picture finished on the canvas', async () => {
  const { page, choose, film, others } = open()
  const task = Promise.withResolvers<string>()
  const upload = vi.spyOn(api, 'importImage').mockReturnValue(task.promise)
  await choose()
  await page.click('导入并重连')
  others('picture.finish', { asset: `${'e'.repeat(64)}.png` })
  expect(upload.mock.calls[0]?.[1]?.aborted).toBe(false)
  await page.settle(() => task.resolve(local))
  expect(film().episodes[0]?.cuts[1]?.clips[1]?.source?.asset).toBe(local)
})

it('discards an upload when another editor changes the live cut before it returns', async () => {
  const { page, choose, saves, film, episode, replace } = open()
  const task = Promise.withResolvers<string>()
  vi.spyOn(api, 'importImage').mockReturnValue(task.promise)
  await choose()
  await page.click('导入并重连')
  replace({ ...episode, cuts: episode.cuts.map((cut) => ({ ...cut, name: '同伴修改' })) })
  await page.settle(() => task.resolve(local))
  expect(saves).not.toHaveBeenCalled()
  expect(film().episodes[0]?.cuts[1]?.name).toBe('同伴修改')
})

it('permits an exact-file recovery without replacing anything on a locked track and disables it while busy', async () => {
  const { page, Page, onRefresh, saves } = open(true)
  const find = vi.spyOn(api, 'adoptAssets').mockResolvedValue([])
  expect(page.text()).toContain('画面轨已锁定')
  expect(page.text()).not.toContain('选择本机文件')
  await page.click('从其他项目找回原件')
  expect(find).toHaveBeenCalledWith([original.asset])
  expect(onRefresh).toHaveBeenCalledOnce()
  expect(saves).not.toHaveBeenCalled()
  page.show(<Page disabled />)
  expect(page.said()).not.toContain('从其他项目找回原件')
})
