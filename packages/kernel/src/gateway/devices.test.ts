import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEVICE_LIMIT, Devices, LAPSE_MS, SIGNED_OUT_LIMIT } from './devices'

let dir = ''
let devices: Devices
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-devices-'))
  devices = new Devices(join(dir, 'devices.json'), () => undefined)
})
afterEach(async () => {
  vi.useRealTimers()
  // `verify` notes when a device was seen without anyone waiting for it.
  await devices.close()
  await rm(dir, { recursive: true, force: true })
})

describe('devices', () => {
  it('refuses a device once it is revoked', async () => {
    const { device, token } = await devices.add('a', '手机', 'browser', '10.0.0.2')
    await devices.revoke(device.id)
    expect(devices.verify(token, '10.0.0.2')).toBeNull()
  })

  it('refuses a device not seen for 400 days, and keeps one seen within them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const seen = (await devices.add('a', '手机', 'browser', '10.0.0.2')).token
    const away = (await devices.add('a', '平板', 'browser', '10.0.0.3')).token
    vi.setSystemTime(Date.now() + LAPSE_MS - 1)
    expect(devices.verify(seen, '10.0.0.2')).not.toBeNull()
    vi.setSystemTime(Date.now() + 1)
    expect(devices.verify(seen, '10.0.0.2')).not.toBeNull()
    expect(devices.verify(away, '10.0.0.3')).toBeNull()
  })

  it('has written down when a device was last seen once it is closed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { device, token } = await devices.add('a', '手机', 'browser', '10.0.0.2')
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
    devices.verify(token, '10.0.0.3')
    await devices.close()
    const again = new Devices(join(dir, 'devices.json'), () => undefined)
    await again.load()
    expect(again.of('a')).toMatchObject([{ id: device.id, lastSeen: Date.now() }])
  })

  it.each<[string, (token: string) => string]>([
    ['a device signed out, after the gateway starts again', (token) => token],
    ['no one, for a token whose secret is not the one given', (token) => `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`],
  ])('places the token of %s', async (named, held) => {
    const { device, token } = await devices.add('a', '手机', 'browser', '10.0.0.2')
    await devices.revoke(device.id)
    const again = new Devices(join(dir, 'devices.json'), () => undefined)
    await again.load()
    expect(again.whose(held(token))).toBe(named.startsWith('no one') ? undefined : 'a')
  })

  it('keeps only the latest signed-out devices of each account', async () => {
    const signedOut = async (account: string) => {
      const { device, token } = await devices.add(account, '手机', 'browser', '10.0.0.2')
      await devices.revoke(device.id)
      return token
    }
    const other = await signedOut('b')
    const oldest = await signedOut('a')
    const kept = await signedOut('a')
    for (let i = 2; i <= SIGNED_OUT_LIMIT; i++) await signedOut('a')
    const again = new Devices(join(dir, 'devices.json'), () => undefined)
    await again.load()
    expect([again.whose(oldest), again.whose(kept), again.whose(other)]).toEqual([undefined, 'a', 'b'])
  })

  it('refuses a device beyond the limit of an account, and not of another', async () => {
    for (let i = 0; i < DEVICE_LIMIT; i++) await devices.add('a', `设备 ${i}`, 'browser', '10.0.0.2')
    await expect(devices.add('a', '又一台', 'browser', '10.0.0.2')).rejects.toThrow('设备已达 20 台：先移除一台')
    await expect(devices.add('b', '一台', 'browser', '10.0.0.2')).resolves.toBeDefined()
  })
})
