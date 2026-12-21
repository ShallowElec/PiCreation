import { expect, it } from 'vitest'
import { libraryThumbUrl, thumbUrl } from '@picreation/kernel/shared/api'
import config from './electron.vite.config'

it('routes open and closed project covers to the kernel in development', () => {
  const proxy = config.renderer?.server?.proxy ?? {}
  const asset = 'a'.repeat(64)
  for (const url of [thumbUrl(asset, 512), libraryThumbUrl('0123456789abcdef', asset, 512)]) {
    const target = Object.entries(proxy).find(([prefix]) => `/${url}`.startsWith(prefix))?.[1]
    expect(target, url).toBe(`http://127.0.0.1:${process.env['PICREATION_DEV_KERNEL_PORT']}`)
  }
})
