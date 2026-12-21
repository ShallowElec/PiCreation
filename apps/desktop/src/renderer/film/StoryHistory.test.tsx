import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { emptyFilm, type Film } from '@picreation/kernel/shared/film'
import type { StoryDraft } from '@picreation/kernel/shared/story'
import { StoryHistory } from './StoryHistory'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('crypto', { randomUUID: () => 'new-id', getRandomValues: <T extends Uint8Array>(value: T) => value })
})

const story: StoryDraft = {
  title: '潮汐来信',
  script: '阿遥在防波堤听见父亲的录音。',
  shots: [
    {
      id: 'live',
      number: '1',
      action: '阿遥望向海面。',
      people: '阿遥',
      scene: '防波堤',
      sound: '',
      duration: '',
      references: '',
      source: '',
      imageIds: [],
    },
  ],
}
const suggestion = {
  id: 'idea',
  created: 1,
  by: '外部助手',
  title: '保留录音',
  source: '父亲的录音',
  anchor: { start: 8, end: 13 },
  notes: '先听对白再出画面。',
  shots: [
    {
      id: 'suggested',
      number: '',
      action: '录音机亮起。',
      people: '',
      scene: '防波堤',
      sound: '父亲：等潮水退去。',
      duration: '',
      references: '',
      source: '父亲的录音',
      imageIds: [],
    },
  ],
}
const film = (): Film => ({ ...emptyFilm(), episodes: [{ ...emptyFilm().episodes[0]!, suggestions: [suggestion] }] })
const render = (over: Partial<ComponentProps<typeof StoryHistory>> = {}) => {
  const onChange = vi.fn<(film: Film, story?: StoryDraft) => Promise<boolean>>().mockResolvedValue(true)
  const onClose = vi.fn()
  const onLocate = vi.fn()
  const props = { film: film(), story, readOnly: false, onChange, onClose, onLocate, ...over }
  return { props, onChange, onClose, onLocate, page: mount(<StoryHistory {...props} />) }
}

it('saves a named script snapshot including its shots', async () => {
  const { onChange, page } = render()
  await page.type('例如 第一版', '录音版')
  await page.click('保存')
  const next = onChange.mock.calls[0]?.[0] as Film
  expect(next.episodes[0]?.history).toEqual([expect.objectContaining({ name: '录音版', story })])
})

it('opens a saved script beside the current draft before restoring it through confirmation', async () => {
  const saved = { ...story, script: '旧稿里的父亲录音。', shots: [] }
  const versioned = film()
  versioned.episodes[0]!.history = [{ id: 'old', name: '初稿', created: 1, story: saved }]
  const { onChange, page } = render({ film: versioned })

  await page.click('查看 初稿')
  expect(page.text()).toContain('版本对照')
  expect(page.text()).toContain('旧稿 0 镜')
  expect(page.text()).toContain('当前 1 镜')
  expect(page.text()).toContain('旧稿里的父亲录音。')
  expect(page.text()).toContain(story.script)
  expect(page.text()).toContain('变化 1 段')
  expect(onChange).not.toHaveBeenCalled()

  await page.click('恢复')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('确认')
  const [nextFilm, restored] = onChange.mock.calls[0] as [Film, StoryDraft]
  expect(nextFilm.episodes[0]?.history).toEqual(expect.arrayContaining([expect.objectContaining({ story })]))
  expect(restored).toEqual(saved)
})

it('locates an exact candidate source passage and warns only when it cannot be found', async () => {
  const { onLocate, page } = render()
  expect(page.text()).toContain('原文 9–13')
  await page.click('定位')
  expect(onLocate).toHaveBeenCalledWith(8, 13)
})

it('appends selected candidate shots through a backup and removes the accepted candidate', async () => {
  const { onChange, page } = render()
  await page.click('追加 1 镜')
  const [nextFilm, nextStory] = onChange.mock.calls[0] as [Film, StoryDraft]
  expect(nextFilm.episodes[0]?.history).toEqual([expect.objectContaining({ story })])
  expect(nextFilm.episodes[0]?.suggestions).toEqual([])
  expect(nextStory.shots).toHaveLength(2)
  expect(nextStory.shots[1]?.id).not.toBe('suggested')
})

it('requires confirmation before accepting a candidate whose source no longer matches the script', async () => {
  const { onChange, page } = render({ story: { ...story, script: '阿遥独自走向灯塔。' } })
  expect(page.text()).toContain('原文已修改')

  await page.click('追加 1 镜')
  expect(page.text()).toContain('原文已改，仍要采纳？')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('确认')
  expect(onChange).toHaveBeenCalledOnce()
})

it('requires confirmation before replacing storyboards and keeps the script text intact', async () => {
  const { onChange, page } = render()
  await page.click('替换分镜')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('确认')
  const [, nextStory] = onChange.mock.calls[0] as [Film, StoryDraft]
  expect(nextStory).toMatchObject({ script: story.script, shots: [expect.objectContaining({ action: '录音机亮起。' })] })
})

it('imports separated pasted drafts as reviewable candidates without changing the active storyboard', async () => {
  const { onChange, page } = render({ film: emptyFilm() })
  await page.type('导入候选草稿', '场景：防波堤\n阿遥：等潮水退去。\n---\n场景：船舱\n父亲：我会回来。')
  await page.click('导入为候选')
  const next = onChange.mock.calls[0]?.[0] as Film
  expect(next.episodes[0]?.suggestions).toHaveLength(2)
  expect(next.episodes[0]?.suggestions?.map((item) => item.shots.length)).toEqual([1, 1])
})
