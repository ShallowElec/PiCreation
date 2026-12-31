import { emptyEpisode } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { emptyCut, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import type { CacheStatus } from '@picreation/kernel/shared/workprint'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import { Monitor } from './Monitor'
import { PreviewCache } from './PreviewCache'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const video = { name: '渡轮', asset: `${'a'.repeat(64)}.mp4`, duration: 3, kind: 'video' as const }
const original = `assets/${video.asset}`
const range = { start: 12, end: 36 }
const proxy = { asset: video.asset, url: 'film-cache/proxy', bytes: 4000 }
const render = { range, url: 'film-cache/segment', bytes: 8000 }
const empty: CacheStatus = { bytes: 0, limit: 2 * 1024 ** 3, proxies: [], renders: [] }
const hits: CacheStatus = { ...empty, bytes: 12000, proxies: [proxy], renders: [render] }

function setup(scopes = ['own', 'edit']) {
  const { store } = openProject([], undefined, { principal: { name: '小林', kind: 'person', scopes }, project: { dir: '/tide' } })
  const cut: Cut = {
    ...emptyCut('cut'),
    clips: [{ ...makePicture(24, video), id: 'ship' }],
    sounds: [{ id: 'voice', start: 0, frames: 60, track: 'dialogue', source: video, volume: 1, fadeIn: 0, fadeOut: 0 }],
    captions: [{ id: 'cue', start: 0, frames: 60, text: '上船' }],
  }
  const episodeOf = (cut: Cut) => ({ ...emptyEpisode('episode', '渡轮'), activeCut: cut.id, cuts: [storedCut(cut)] })
  const episode = episodeOf(cut)
  const played = playedCut(cut)
  const [onSeek, onPause] = [vi.fn(), vi.fn()]
  const view = (frame: number, playing: boolean, passive = false, shown = cut) => (
    <PreviewCache store={store} episode={shown === cut ? episode : episodeOf(shown)} cut={shown} range={range}>
      <Monitor cut={played} frame={frame} playing={playing} passive={passive} onSeek={onSeek} onPause={onPause} />
    </PreviewCache>
  )
  const page = mount(view(range.start, false))
  const showing = (tag = 'video') => page.tagged(tag).map((node) => node.src)
  return { store, page, view, showing, onPause, episode, cut }
}

it('plays a marked render on its own clock without duplicating its mix or titles, then restores editable proxies at the exclusive end', async () => {
  const cache = vi.spyOn(api, 'filmCache').mockResolvedValue(hits)
  const { page, view, showing } = setup()
  await page.settle()
  expect([showing(), showing('audio'), page.text()]).toEqual([[proxy.url], [proxy.url], expect.stringContaining('上船')])
  page.show(view(range.start, true))
  expect([showing(), showing('audio')]).toEqual([[render.url], []])
  expect(page.text()).not.toContain('上船')
  const times: number[] = []
  await page.fire(
    'loadedmetadata',
    'film-monitor-render',
    {},
    {
      currentTime: 0,
      playbackRate: 1,
      pause(this: HTMLVideoElement) {
        times.push(this.currentTime)
      },
    },
  )
  page.show(view(24, true))
  page.show(view(range.end, true))
  expect(times).toEqual([0.5])
  expect([showing(), showing('audio')]).toEqual([[proxy.url], [proxy.url]])
  expect(page.text()).toContain('上船')
  page.show(view(range.start, true, true))
  expect([showing(), showing('audio'), page.said()]).toEqual([[original], [], []])
  expect(cache.mock.calls.map(([request]) => request.action.type)).toEqual(['status'])
})

it('can preview originals without changing the cut or removing its caches', async () => {
  const cache = vi.spyOn(api, 'filmCache').mockResolvedValue(hits)
  const { page, view, showing, episode } = setup()
  await page.click('预览缓存')
  await page.click('自动使用预览缓存')
  page.show(view(20, true))
  expect([showing(), showing('audio')]).toEqual([[original], [original]])
  await page.click('自动使用预览缓存')
  expect(showing()).toEqual([render.url])
  expect(episode.cuts[0]?.clips[0]?.source).toEqual(video)
  expect(cache).toHaveBeenCalledOnce()
})

it('falls back to the original on a bad render or a proxy whose play fails, without stopping transport', async () => {
  vi.spyOn(api, 'filmCache').mockResolvedValue(hits)
  const { page, view, showing, onPause } = setup()
  await page.settle()
  page.show(view(24, true))
  await page.fire('error', 'film-monitor-render')
  expect([showing(), showing('audio')]).toEqual([[original], [original]])
  page.show(view(40, false))
  expect(showing()).toEqual([proxy.url])
  await page.fire(
    'loadedmetadata',
    'film-monitor-picture',
    {},
    {
      play: async () => {
        throw new DOMException('decode failed')
      },
    },
  )
  page.show(view(40, true))
  await page.settle()
  expect([showing(), showing('audio')]).toEqual([[original], [original]])
  expect(onPause).not.toHaveBeenCalled()
})

it('drops stale hits before a late status arrives and picks up the agent’s new cache without a cut edit', async () => {
  const delayed = Promise.withResolvers<CacheStatus>()
  vi.spyOn(api, 'filmCache')
    .mockResolvedValueOnce(hits)
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(empty)
    .mockResolvedValue(hits)
  const { page, store, view, showing, cut } = setup()
  await page.settle()
  // A picture that finishes elsewhere leaves the hits as they are.
  await page.settle(() => store.set({ rev: 1 }))
  expect(showing()).toEqual([proxy.url])
  page.show(view(range.start, false, false, { ...cut, name: '改名' }))
  expect(showing()).toEqual([original])
  page.show(view(range.start, false, false, { ...cut, name: '再改名' }))
  await page.settle(() => delayed.resolve(hits))
  expect(showing()).toEqual([original])
  const job: FilmJob = { id: 'task', kind: 'cache', cut: '渡轮', state: 'running', by: { id: 'owner', name: '小林' }, progress: 20 }
  await page.settle(() => store.set({ filmJob: job }))
  await page.click('预览缓存')
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  await page.click('取消任务')
  expect(cancel).toHaveBeenCalledWith(job.id)
  await page.settle(() => store.set({ filmJob: { ...job, state: 'done' } }))
  expect(showing()).toEqual([proxy.url])
})

it('generates only on demand, targets the current marks, supports rebuild and quota changes, and requires confirmation before clearing', async () => {
  const cache = vi
    .spyOn(api, 'filmCache')
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ ...empty, proxies: [proxy] })
    .mockResolvedValue(hits)
  const { page, showing } = setup()
  await page.click('预览缓存')
  await page.click('生成代理')
  expect(showing()).toEqual([proxy.url])
  await page.click('预渲染选段')
  await page.click('重建预渲染')
  await page.click('重建代理')
  await page.fire('change', '项目缓存上限', {}, { value: String(1024 ** 3) })
  await page.click('清空缓存')
  expect(cache.mock.calls.map(([{ action }]) => action)).toEqual([
    { type: 'status' },
    { type: 'proxy' },
    { type: 'render', range },
    { type: 'render', range, rebuild: true },
    { type: 'proxy', rebuild: true },
    { type: 'limit', bytes: 1024 ** 3 },
  ])
  cache.mockResolvedValueOnce(empty)
  await page.click('确认清空')
  expect(cache.mock.lastCall?.[0].action).toEqual({ type: 'clear' })
  expect(showing()).toEqual([original])
})

it('leaves a read-only project on its own media without querying or offering the owner’s cache', async () => {
  const cache = vi.spyOn(api, 'filmCache').mockResolvedValue(hits)
  const { page, showing } = setup(['view'])
  await page.settle()
  expect(page.said()).not.toContain('预览缓存')
  expect(showing()).toEqual([original])
  expect(cache).not.toHaveBeenCalled()
})
