import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { blockedTip, Chip, OnServer, Unavailable } from './labels'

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
  ['the desktop app', 'desktop', false, undefined, '需桌面版'],
  ['the owner, off a server', 'admin', false, undefined, '仅所有者'],
  ['the server’s admin', 'admin', true, undefined, '无权限：由服务器管理员管理'],
  ['the server’s admin, and why', 'admin', true, '它装在服务器上', '无权限：它装在服务器上'],
  ['a project shared to be looked at only', 'viewer', false, '不能清理这个项目的文件', '仅查看：不能清理这个项目的文件'],
  ['a step still to be set up', 'unset', false, '还没有填写指令', '待设置：还没有填写指令'],
] as const)(
  'a control that cannot be used here is marked with the word of its state, %s, and why in its tip and to a screen reader',
  (_, reason, server, why, tip) => {
    const html = renderToStaticMarkup(
      <OnServer value={server}>
        <Unavailable look="link" reason={reason} {...(why ? { why } : {})}>
          下载
        </Unavailable>
      </OnServer>,
    )
    expect(html).toContain('aria-disabled="true"')
    expect(html).toContain('aria-label="下载"')
    expect(html).toContain(`data-tip="${tip}"`)
    expect(html).toContain(`aria-description="${tip}"`)
    expect(html).toContain(`<span class="unavailable-word">${tip.split('：')[0]}</span>`)
  },
)

it('a state’s tip has one colon, though the reason it gives has its own', () => {
  expect(blockedTip('unsupported', '显存不足：2896×1440 超过 4 MP')).toBe('不支持：显存不足，2896×1440 超过 4 MP')
})
