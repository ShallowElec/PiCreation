import { expect, it } from 'vitest'
import { opensExternally } from './external'

it.each([
  ['http://127.0.0.1:8188/', true, true],
  ['http://localhost:8188/', true, true],
  ['http://[::1]:8188/', true, true],
  ['https://comfy.example.com/', true, true],
  ['http://192.168.1.5:8188/', true, false],
  ['http://127.0.0.1.example.com/', true, false],
  ['http://127.0.0.1:8188/', false, false],
  ['https://comfy.example.com/', false, true],
  ['javascript:alert(1)', true, false],
  ['file:///etc/passwd', true, false],
  ['not an address', true, false],
])(
  'the desktop opens a loopback http address the kernel returned and refuses other http addresses: %s from a window on this machine %s → %s',
  (url, local, opens) => {
    expect(opensExternally(url, local)).toBe(opens)
  },
)
