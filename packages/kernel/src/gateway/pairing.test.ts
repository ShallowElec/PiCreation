import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
})
