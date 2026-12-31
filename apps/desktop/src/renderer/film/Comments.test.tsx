import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, type Episode } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { emptyCut, type Cut, type StoredCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { makePicture } from './assemble'
import { Comments } from './Comments'
import { noteDraft, type NoteDraft } from './DirectorReview'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const base: Cut = {
  ...emptyCut('cut-a', '初剪'),
  clips: [{ ...makePicture(24, { kind: 'image', asset: `${'a'.repeat(64)}.png`, name: '防波堤' }), id: 'shot', frames: 48 }],
}
const episode: Episode = {
  ...emptyEpisode('episode', '第 1 集'),
  activeCut: base.id,
  cuts: [storedCut(base), storedCut({ ...base, id: 'cut-b', name: '精剪' })],
  reviews: [
    { id: 'review', cutId: 'cut-a', created: 1, time: 0.5, text: '对白晚一点', author: '导演', assignee: '剪辑', status: 'open' },
    { id: 'other', cutId: 'cut-b', created: 1, time: 4 / 24, text: '另一版', author: '导演', assignee: '', status: 'approved' },
  ],
}
const seen = (cut: StoredCut) => followCut({ nodes: {}, edges: {} }, episode, cut, NOTHING_OFFERED)

async function render(over: Partial<ComponentProps<typeof Comments>> = {}) {
  vi.spyOn(api, 'agentReviewHistory').mockResolvedValue({ notes: [{ id: 'mine', at: 5, frame: 24, text: '浪声再大些' }], records: [] })
  const now = over.episode ?? episode
  const props: ComponentProps<typeof Comments> = {
    store: new Store({ rev: 0, runs: [], preferences: {}, principal: { id: 'me', scopes: ['view', 'edit'] } } as unknown as Session, {
      state: 'idle',
    }),
    editor: { status: 'saved' } as ComponentProps<typeof Comments>['editor'],
    reviewer: 'me',
    episode: now,
    cut: seen(now.cuts[0]!),
    seen,
    length: 48,
    frame: 12,
    author: '我',
    readOnly: false,
    playing: false,
    boxing: false,
    onPause: vi.fn(),
    onSeek: vi.fn(),
    onChange: vi.fn<ComponentProps<typeof Comments>['onChange']>().mockResolvedValue(true),
    onReview: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  const page = mount(<Comments {...props} />)
  await page.settle()
  return { props, page }
}
const made = (props: ComponentProps<typeof Comments>) => vi.mocked(props.onChange).mock.lastCall![0]

it('lists what others said with one’s own notes, newest first, and marks only the notes as private', async () => {
  const { page } = await render()
  const text = page.text()
  expect(text.indexOf('浪声再大些')).toBeGreaterThan(-1)
  expect(text.indexOf('浪声再大些')).toBeLessThan(text.indexOf('对白晚一点'))
  const [, note, comment] = text.split(/浪声再大些|对白晚一点/)
  expect(note).toContain('仅自己可见')
  expect(comment).not.toContain('仅自己可见')
  expect(comment).toContain('导演 → 剪辑')
  expect(text).not.toContain('另一版')
})

it('shows a viewer what was said, with nothing to write, change or send', async () => {
  const { page } = await render({ readOnly: true, reviewer: undefined })
  expect(page.text()).toContain('对白晚一点')
  expect(api.agentReviewHistory).not.toHaveBeenCalled()
  expect(page.tagged('textarea')).toEqual([])
  for (const name of ['添加批注', '通过', '已修改', '给小派', '只看改动']) expect(page.said()).not.toContain(name)
})

it('adds a comment for everyone at the playhead, for whom it names', async () => {
  const { props, page } = await render()
  await page.click('给所有人')
  await page.type('批注内容', '海浪压住台词')
  await page.type('指派', '声音')
  await page.click('添加批注')
  expect(made(props).reviews.at(-1)).toMatchObject({
    cutId: 'cut-a',
    time: 0.5,
    text: '海浪压住台词',
    author: '我',
    assignee: '声音',
    status: 'open',
  })
})

it('keeps words begun for 小派 private until they are addressed to everyone, and takes them along', async () => {
  const { props, page } = await render()
  const keep = vi.spyOn(api, 'agentReviewNote')
  await page.type('批注内容', '这里太亮')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('给所有人')
  expect(page.valueOf('批注内容')).toBe('这里太亮')
  await page.click('添加批注')
  expect(made(props).reviews.at(-1)).toMatchObject({ text: '这里太亮', time: 0.5 })
  expect(keep).not.toHaveBeenCalled()
})

it.each<[string, string[], number]>([
  ['stays where its words were begun, wherever the playhead goes', [], 0.5],
  ['goes to the playhead on 改到当前帧', ['改到当前帧'], 40 / 24],
])('a comment %s', async (_, presses, time) => {
  const { props, page } = await render()
  await page.click('给所有人')
  await page.type('批注内容', '海浪')
  page.show(<Comments {...props} frame={40} />)
  await page.type('批注内容', '海浪压住台词')
  for (const button of [...presses, '添加批注']) await page.click(button)
  expect(made(props).reviews.at(-1)).toMatchObject({ text: '海浪压住台词', time })
})

it('keeps a comment on its picture as the clips before that get longer', async () => {
  const cutOf = (first: number) => storedCut({ ...base, clips: [{ ...base.clips[0]!, id: 'before', frames: first }, ...base.clips] })
  const at = (first: number) => ({ ...episode, cuts: [cutOf(first), episode.cuts[1]!] })
  const { props, page } = await render({ episode: at(24), frame: 36 })
  await page.click('给所有人')
  await page.type('批注内容', '海浪')
  await page.click('添加批注')
  const next = { ...made(props), cuts: at(72).cuts }
  page.show(<Comments {...props} episode={next} cut={seen(next.cuts[0]!)} />)
  expect(page.said()).toContain('定位批注 初剪 · 00:00:03:12')
})

it('shows every version’s comments at their own frame rate, and opens one in its version', async () => {
  const fast = { ...episode, cuts: [episode.cuts[0]!, { ...episode.cuts[1]!, fps: 48 }] }
  const { props, page } = await render({ episode: fast })
  await page.fire('change', '批注范围', {}, { value: 'all' })
  expect(page.said()).toContain('定位批注 初剪 · 00:00:00:12')
  await page.click('定位批注 精剪 · 00:00:00:08')
  expect(props.onReview).toHaveBeenCalledExactlyOnceWith(episode.reviews[1], seen(fast.cuts[1]!))
})

it('sends a finding of the checks to 质检 instead of offering to change how far it is', async () => {
  const finding = { ...episode.reviews[0]!, finding: { code: 'light' as const, item: 'shot' } }
  const { props, page } = await render({ episode: { ...episode, reviews: [finding] } })
  expect(page.said()).not.toContain('通过')
  expect(page.said()).not.toContain('已修改')
  await page.click('在质检中查看')
  expect(props.onReview).toHaveBeenCalledExactlyOnceWith(finding, seen(episode.cuts[0]!))
})

it('marks a comment as changed for everyone', async () => {
  const { props, page } = await render()
  await page.click('已修改')
  expect(made(props).reviews[0]).toMatchObject({ id: 'review', status: 'changed' })
})

const noted = (props: ComponentProps<typeof Comments>, note: Partial<NoteDraft> = {}) =>
  props.store.set({ unsent: { [noteDraft('me')]: { rev: 0, fps: 24, frame: 24, text: '浪太急', ...note } } })

it('keeps a note whose picture changed from going to everyone until its picture is chosen again', async () => {
  const { props, page } = await render()
  await page.settle(() => noted(props, { rev: 7 }))
  await page.click('给所有人')
  expect(page.valueOf('批注内容')).toBe('浪太急')
  expect(page.text()).toContain('原位置已变化')
  await page.click('添加批注')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('改到当前帧')
  await page.click('添加批注')
  expect(made(props).reviews.at(-1)).toMatchObject({ text: '浪太急', time: 0.5 })
})

it('says that the box of a note does not go to everyone, and keeps its picture', async () => {
  const { props, page } = await render()
  await page.settle(() => noted(props, { box: [0, 0, 0.5, 0.5] }))
  await page.click('给所有人')
  expect(page.text()).toContain('选框只能发给小派')
  await page.click('添加批注')
  expect(made(props).reviews.at(-1)).toMatchObject({ text: '浪太急', time: 1 })
  expect(made(props).reviews.at(-1)).not.toHaveProperty('lost')
})

it('takes words for everyone along to 小派 as a box is drawn', async () => {
  const { props, page } = await render()
  await page.click('给所有人')
  await page.type('批注内容', '海浪')
  page.show(<Comments {...props} boxing onBox={vi.fn()} />)
  await page.settle()
  expect(page.valueOf('批注内容')).toBe('海浪')
  expect(page.text()).toContain('取消框选')
})

it('keeps the notes ticked as a comment is saved', async () => {
  const { props, page } = await render()
  props.store.set({ principal: { id: 'me', scopes: ['view', 'edit', 'own'] } } as never)
  await page.settle()
  await page.click('给所有人')
  await page.click('全选待发送')
  await page.settle(() => props.store.set({ rev: 1 }))
  expect(page.text()).toContain('已选 1 条')
})
