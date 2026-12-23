import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { openFilm, readFilm, replaceEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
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
  by: '外部 Agent',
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
const empty = openFilm(readFilm({}).film, { cuts: {} })
const film = () => replaceEpisode(empty, { ...empty.episodes[0]!, suggestions: [suggestion] })
const render = (over: Partial<ComponentProps<typeof StoryHistory>> = {}) => {
  const onChange = vi.fn<(film: OpenFilm) => Promise<boolean>>().mockResolvedValue(true)
  const onClose = vi.fn()
  const onLocate = vi.fn()
  const props = { film: film(), story, readOnly: false, onChange, onClose, onLocate, ...over }
  return { props, onChange, onClose, onLocate, page: mount(<StoryHistory {...props} />) }
}

it('saves a named script snapshot including its shots', async () => {
  const { onChange, page } = render()
  await page.type('例如 第一版', '录音版')
  await page.click('保存')
  const [next] = onChange.mock.calls[0]!
  expect(next.episodes[0]?.history).toEqual([expect.objectContaining({ name: '录音版', story })])
})

it.each([
  ['stays held where it is as somebody set it', '4s', { duration: '4s', held: true }],
  ['is the agent’s where that changed it', '6s', { duration: '6s' }],
])('the length of a shot an agent sent back %s', async (_, duration, length) => {
  const live = { ...story.shots[0]!, duration: '4s', held: true as const }
  const proposed = { ...suggestion, shots: [{ ...suggestion.shots[0]!, id: 'live', duration }] }
  const { onChange, page } = render({
    story: { ...story, shots: [live] },
    film: replaceEpisode(empty, { ...empty.episodes[0]!, suggestions: [proposed] }),
  })
  await page.click('追加 1 镜')
  const [accepted] = onChange.mock.calls[0]![0].episodes[0]!.story.shots.slice(-1)
  expect({ duration: accepted?.duration, ...(accepted?.held && { held: true }) }).toEqual(length)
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
  const [next] = onChange.mock.calls[0]!
  expect(next.episodes[0]?.history).toEqual(expect.arrayContaining([expect.objectContaining({ story })]))
  expect(next.episodes[0]?.story).toEqual(saved)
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
  const [episode] = onChange.mock.calls[0]![0].episodes
  expect(episode?.history).toEqual([expect.objectContaining({ story })])
  expect(episode?.suggestions).toEqual([])
  expect(episode?.story.shots).toHaveLength(2)
  expect(episode?.story.shots[1]?.id).not.toBe('suggested')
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
  const [episode] = onChange.mock.calls[0]![0].episodes
  expect(episode?.story).toMatchObject({ script: story.script, shots: [expect.objectContaining({ action: '录音机亮起。' })] })
})

it('imports separated pasted drafts as reviewable candidates without changing the active storyboard', async () => {
  const { onChange, page } = render({ film: empty })
  await page.type('导入候选草稿', '场景：防波堤\n阿遥：等潮水退去。\n---\n场景：船舱\n父亲：我会回来。')
  await page.click('导入为候选')
  const [next] = onChange.mock.calls[0]!
  expect(next.episodes[0]?.suggestions).toHaveLength(2)
  expect(next.episodes[0]?.suggestions?.map((item) => item.shots.length)).toEqual([1, 1])
})

it('names external suggestions without exposing their token and keeps their source read-only', async () => {
  const external = { ...suggestion, by: 'external:secret-token' }
  const proposed = film()
  proposed.episodes[0]!.suggestions = [external]
  const { page, props } = render({ film: proposed })

  expect(page.text()).toContain('外部 Agent')
  expect(page.text()).not.toContain('secret-token')
  expect(page.said()).toContain('定位')
  expect(page.said()).not.toContain('重新解析')
  await page.type('候选内容', '不应改写原文')
  page.show(<StoryHistory {...props} />)
  expect(page.valueOf('候选内容')).toBe(external.source)
})

it('keeps unselected proposal shots reviewable while appending selected shots with their images and exact anchors', async () => {
  const first = { ...suggestion.shots[0]!, id: 'first', source: '父亲', imageIds: ['ref-1'] }
  const second = { ...suggestion.shots[0]!, id: 'second', source: '录音', action: '海浪压过录音。' }
  const proposed = { ...suggestion, source: '父亲的录音', shots: [first, second] }
  const proposedFilm = film()
  proposedFilm.episodes[0]!.suggestions = [proposed]
  const { onChange, page } = render({ film: proposedFilm })

  await page.type('候选镜头 1 画面', '录音机亮起，海浪压低。')
  await page.type('候选镜头 1 时长', '3s')
  await page.type('候选镜头 1 声音', '父亲旁白')
  await page.type('选择候选镜头 2', '')
  expect(page.text()).toContain('追加 1 镜')
  await page.click('追加 1 镜')
  const [episode] = onChange.mock.calls[0]![0].episodes
  expect(episode?.suggestions).toEqual([expect.objectContaining({ id: proposed.id, shots: [expect.objectContaining({ id: 'second' })] })])
  expect(episode?.story.shots.at(-1)).toMatchObject({
    id: expect.not.stringMatching(/^first$/),
    action: '录音机亮起，海浪压低。',
    duration: '3s',
    held: true,
    sound: '父亲旁白',
    imageIds: ['ref-1'],
    source: '父亲',
    anchor: { start: 8, end: 10 },
  })
})

it('allows ignoring the selected proposal shot and disables actions when none are selected', async () => {
  const proposed = {
    ...suggestion,
    shots: [
      { ...suggestion.shots[0]!, id: 'first' },
      { ...suggestion.shots[0]!, id: 'second' },
    ],
  }
  const proposedFilm = film()
  proposedFilm.episodes[0]!.suggestions = [proposed]
  const { onChange, page } = render({ film: proposedFilm })

  await page.type('选择候选镜头 1', '')
  await page.click('忽略已选')
  const [ignored] = onChange.mock.calls[0]!
  expect(ignored.episodes[0]?.suggestions).toEqual([expect.objectContaining({ shots: [expect.objectContaining({ id: 'first' })] })])

  await page.type('选择候选镜头 1', '')
  expect(page.text()).toContain('追加 0 镜')
  await page.click('追加 0 镜')
  expect(onChange).toHaveBeenCalledTimes(1)
})
