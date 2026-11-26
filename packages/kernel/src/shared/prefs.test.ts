import { expect, it } from 'vitest'
import { netSchema } from './prefs'

const net = (proxy: string) => netSchema.safeParse({ proxy, bandwidth: 0, parallel: 2 }).success

it.each(['', 'http://127.0.0.1:7890', 'https://proxy.example:8443/'])('takes %j as a proxy', (proxy) => {
  expect(net(proxy)).toBe(true)
})

it.each(['http://user:pw@127.0.0.1:7890', 'http://user@127.0.0.1:7890'])(
  'refuses %j as a proxy, since Electron’s sessions cannot sign in to one',
  (proxy) => {
    // A proxy the kernel used and the shell could not would send site windows and updates straight out.
    expect(net(proxy)).toBe(false)
  },
)

it.each([
  ['auto', true],
  ['off', true],
  ['fastest', false],
])('takes %j as the mirror setting: %s', (mirrors, taken) => {
  expect(netSchema.safeParse({ proxy: '', bandwidth: 0, parallel: 2, mirrors }).success).toBe(taken)
})
