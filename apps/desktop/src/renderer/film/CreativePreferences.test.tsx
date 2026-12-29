import { expect, it, vi } from 'vitest'
import { openFilm, readFilm, type OpenFilm } from '@picreation/kernel/shared/film'
import { mount } from '../fakeDom'
import { CreativePreferences } from './CreativePreferences'
import type { FilmEditor } from './project'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const empty = openFilm(readFilm({}).film, { cuts: {} })
const look = { id: 'style', kind: 'look', text: '海边用冷光' } as const

function render(initial: OpenFilm = empty, readOnly = false) {
  let film = initial
  const change: FilmEditor['change'] = async (next) => {
    film = typeof next === 'function' ? next(film) : next
    return true
  }
  const panel = () => <CreativePreferences editor={{ film, change }} readOnly={readOnly} />
  const page = mount(panel())
  return {
    page,
    saved: () => film,
    show(next = film) {
      film = next
      page.show(panel())
    },
  }
}

it('adds, recategorizes and removes a project preference without replacing another item', async () => {
  const { page, saved, show } = render({ ...empty, preferences: [look] })
  await page.click('添加偏好')
  await page.fire('change', '偏好分类', {}, { value: 'titles' })
  await page.type('偏好内容', '  字幕用白色  ')
  await page.click('保存偏好')
  show()
  expect(page.headings()).toContain('字幕与标题')
  expect(page.text()).toContain('字幕用白色')
  const added = saved().preferences![1]!
  expect(added).toMatchObject({ text: '字幕用白色', kind: 'titles' })
  await page.click('编辑字幕与标题偏好 1')
  await page.fire('change', '偏好分类', {}, { value: 'sound' })
  await page.type('偏好内容', '保留海浪声')
  await page.click('保存偏好')
  show()
  expect(saved().preferences).toEqual([look, { id: added.id, kind: 'sound', text: '保留海浪声' }])
  await page.click('编辑声音偏好 1')
  await page.click('删除偏好')
  expect(saved()).toEqual({ ...empty, preferences: [look] })
})

it('rejects blank or overlong text and cancels a draft without creating a record', async () => {
  const { page, saved } = render()
  await page.click('添加偏好')
  for (const text of ['   ', '海'.repeat(1001)]) {
    await page.type('偏好内容', text)
    await page.click('保存偏好')
    expect(saved().preferences).toBeUndefined()
  }
  await page.press('偏好内容', 'Escape')
  expect(page.text()).toContain('还没有项目偏好')
})

it('preserves a collaborator’s changed record and keeps the conflicting draft available to copy', async () => {
  const { page, saved, show } = render({ ...empty, preferences: [look] })
  await page.click('编辑画面风格偏好 1')
  await page.type('偏好内容', '黎明用冷光')
  const other = { ...look, text: '夜景用暖光' }
  show({ ...empty, preferences: [other] })
  await page.click('保存偏好')
  expect(page.text()).toContain('偏好已变更')
  expect(page.valueOf('偏好内容')).toBe('黎明用冷光')
  await page.click('删除偏好')
  expect(saved().preferences).toEqual([other])
})

it('shows preferences by category without editing controls to a viewer', () => {
  const { page } = render({ ...empty, preferences: [look] }, true)
  expect(page.headings()).toContain('画面风格')
  expect(page.text()).toContain(look.text)
  expect(page.tagged('button')).toEqual([])
  expect(page.tagged('textarea')).toEqual([])
})
