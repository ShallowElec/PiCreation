import { thumbUrl } from '@picreation/kernel/shared/api'
import type { AskDetail } from '@picreation/kernel/shared/ask'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { Details } from './Details'

vi.mock('../shell', () => ({ serverShell: undefined }))

const render = (details: AskDetail[]) => renderToStaticMarkup(<Details details={details} />)

it.each<[string, AskDetail, string[]]>([
  [
    'a plan, each step with what it does and costs',
    { type: 'steps', steps: [{ text: '换成夜景', effect: 'run', cost: [{ amount: 0.5, currency: 'CNY' }] }] },
    ['换成夜景', 'aria-label="生成"', '¥0.50'],
  ],
  [
    'a cost table with its total',
    { type: 'costs', rows: [{ label: '四张图', cost: [{ amount: 2, currency: 'CNY' }] }], total: [{ amount: 2, currency: 'CNY' }] },
    ['四张图', '合计', '¥2.00'],
  ],
  [
    'a part of the costs that nobody knows the price of',
    { type: 'costs', rows: [{ label: '待确认', cost: [], unpriced: true }], total: [{ amount: 2, currency: 'CNY' }] },
    ['<td>价格未知</td>', '¥2.00 + 价格未知'],
  ],
  [
    'a step whose effect this page does not know as the strongest one',
    { type: 'steps', steps: [{ text: '发布', effect: 'publish' as never }] },
    ['发布', 'aria-label="删除或覆盖"'],
  ],
  ['a picture as its thumbnail', { type: 'image', asset: 'abc.png' }, [`src="${thumbUrl('abc.png')}"`]],
  ['a change side by side', { type: 'diff', before: '白天', after: '夜晚' }, ['之前', '白天', '之后', '夜晚']],
  ['a fact as its name above its value', { type: 'fact', label: '地址', value: '10.0.0.2' }, ['ui-stat-label">地址', '10.0.0.2']],
])('shows %s', (_, detail, parts) => {
  const html = render([detail])
  for (const part of parts) expect(html).toContain(part)
})

it('shows what an asker writes as words, never as markup', () => {
  const html = render([{ type: 'text', text: '<img src=x onerror=alert(1)>' }])
  expect(html).not.toContain('<img')
  expect(html).toContain('&lt;img')
})

it('still opens an ordinary HTTPS link in a separate tab', () => {
  const html = render([{ type: 'link', url: 'https://example.org/docs', label: '文档' }])
  expect(html).toContain('href="https://example.org/docs"')
  expect(html).toContain('target="_blank"')
  expect(html).toContain('rel="noreferrer"')
})

it('neither exposes an invalid authorization URL nor offers to copy it', () => {
  const url = 'http://example.org/authorize?state=example'
  const html = render([{ type: 'link', action: 'copy', url, label: '复制 OAuth 链接' }])
  expect(html).toContain('链接无效')
  expect(html).not.toContain(url)
  expect(html).not.toContain('<button')
})

it('shows a link that would run script as words, not as a link', () => {
  const html = render([{ type: 'link', url: 'javascript:alert(1)', label: '文档' }])
  expect(html).not.toContain('href')
})
