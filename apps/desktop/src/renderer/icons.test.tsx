import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { IconButton, Trash } from './icons'

it('an icon button is named for screen readers and shows its name as a tip', () => {
  const html = renderToStaticMarkup(
    <IconButton label="删除" onClick={() => undefined}>
      <Trash />
    </IconButton>,
  )
  expect(html).toContain('aria-label="删除"')
  expect(html).toContain('data-tip="删除"')
  // An icon alone says nothing to someone who cannot see it, so a button without a name does not compile.
  // @ts-expect-error `label` is required
  void (() => <IconButton onClick={() => undefined}>{null}</IconButton>)
})
