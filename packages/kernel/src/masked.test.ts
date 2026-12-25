import { expect, it } from 'vitest'
import { masked } from './masked'

const KEY = 'sk-live/7f+3e91c'

it.each(['', 'u', 'me', 'user:'])('masks a key in base64 after %j, as signing in sends it, in either alphabet', (before) => {
  for (const encoding of ['base64', 'base64url'] as const) {
    const sent = Buffer.from(`${before}${KEY}:x`).toString(encoding)
    const text = masked(`401 for Basic ${sent}, try again`, [KEY])
    expect(text).toMatch(/^401 for Basic .{0,8}••••.{0,6}, try again$/)
  }
})
