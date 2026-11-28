import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Chip } from './labels'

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
