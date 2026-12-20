import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Devices } from './devices'
import { Pairing } from './pairing'

let dir = ''
let devices: Devices
let pairing: Pairing
/** What the accounts were told of their joins, as `[account, channel, payload]`. */
let told: unknown[][] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-pairing-'))
  devices = new Devices(join(dir, 'devices.json'), () => undefined)
  told = []
  pairing = new Pairing(
    devices,
    (...news) => told.push(news),
    () => undefined,
  )
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A device asking to join account `a` with a fresh code: its join's id and secret. */
function asking(): { id: string; secret: string } {
  const joined = pairing.join(pairing.start('a').code, '平板', 'browser', '10.0.0.2')
  if ('refused' in joined) throw new Error(`the join was refused: ${joined.refused}`)
  return joined
}

describe('pairing a new device', () => {
  it('turns a device away when it is rejected while its approval is still making it', async () => {
    const { id, secret } = asking()
    const approved = pairing.approve('a', id)
    pairing.reject('a', id)
    await approved
    expect(pairing.claim(id, secret)).toEqual({ state: 'rejected' })
    expect(devices.of('a')).toEqual([])
  })

  it('makes one device when it is approved twice at once', async () => {
    const { id, secret } = asking()
    const twice = await Promise.allSettled([pairing.approve('a', id), pairing.approve('a', id)])
    expect(twice.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(pairing.claim(id, secret)).toMatchObject({ state: 'approved', account: 'a' })
    expect(devices.of('a')).toHaveLength(1)
  })

  it.each([
    ['approved', (id: string) => pairing.approve('a', id)],
    ['rejected', async (id: string) => pairing.reject('a', id)],
  ])('tells the account its join ended once it is %s, so no other page of it still asks', async (_, answer) => {
    const { id } = asking()
    expect(told).toEqual([['a', 'join', expect.objectContaining({ id, name: '平板' })]])
    await answer(id)
    expect(told.at(-1)).toEqual(['a', 'joinEnded', id])
  })

  it.each<[string, (id: string, secret: string) => Promise<void>]>([
    [
      'turned away while its approval made it',
      async (id) => {
        const approved = pairing.approve('a', id)
        pairing.reject('a', id)
        await approved
      },
    ],
    [
      'given up before it was claimed',
      async (id, secret) => {
        await pairing.approve('a', id)
        pairing.cancel(id, secret)
      },
    ],
  ])('keeps no record of a device %s, whose token never left the server', async (_, end) => {
    const made = vi.spyOn(devices, 'add')
    const signedOut = vi.spyOn(devices, 'revoke')
    const { id, secret } = asking()
    await end(id, secret)
    // Its sign-out written, as a pairing given up does not wait for it.
    await signedOut.mock.results[0]!.value
    expect(devices.whose((await made.mock.results[0]!.value).token)).toBeUndefined()
  })
})
