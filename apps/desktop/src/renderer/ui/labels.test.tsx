import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Chip, Unavailable } from './labels'

it.each([
  ['a filter that is on', true, 'aria-pressed="true"'],
  ['a filter that is off', false, 'aria-pressed="false"'],
])('a chip with an action is a button that says whether it is pressed: %s', (_, selected, pressed) => {
  const html = renderToStaticMarkup(
    <Chip selected={selected} onClick={() => undefined}>
      LoRA
    </Chip>,
  )
  expect(html).toMatch(/^<button type="button"/)
  expect(html).toContain(pressed)
})

it.each([
  ['the desktop app', 'desktop', undefined, '需要桌面应用'],
  ['the server’s admin, and why', 'admin', '它装在服务器上', '由服务器管理员管理：它装在服务器上'],
] as const)('a control that cannot be used here is marked as needing %s, in its tip and to a screen reader', (_, reason, why, tip) => {
  const html = renderToStaticMarkup(
    <Unavailable look="link" reason={reason} {...(why ? { why } : {})}>
      下载
    </Unavailable>,
  )
  expect(html).toContain('aria-disabled="true"')
  expect(html).toContain(`data-tip="${tip}"`)
  expect(html).toContain(`aria-description="${tip}"`)
  expect(html).toContain('下载')
})
