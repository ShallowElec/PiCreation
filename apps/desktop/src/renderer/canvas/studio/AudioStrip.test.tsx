import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { AudioStrip } from './AudioStrip'

it.each([
  [5.254, '5.3s', '5.25 秒'],
  [59.94, '59.9s', '59.94 秒'],
  [59.95, '1:00', '59.95 秒'],
  [123.45, '2:03', '123.45 秒'],
])('a recording of %s seconds says %s on a thumbnail and its length in the tip', (duration, says, tip) => {
  const media = { kind: 'audio' as const, asset: `${'b'.repeat(64)}.wav`, duration, width: 1024, height: 256 }
  const markup = renderToStaticMarkup(<AudioStrip media={media} name="脚步" compact />)
  expect(markup).toContain(`>${says}</span>`)
  expect(markup).toContain(`data-tip="${tip}"`)
})
