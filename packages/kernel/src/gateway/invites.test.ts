import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Invites, SERVER_WINDOW_MS } from './invites'

let dir = ''
let invites: Invites
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-invites-'))
  invites = new Invites(join(dir, 'invites.json'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const issue = (account: string) => Promise.resolve(account)
/** A code that `code` is not. */
const other = (code: string) => (code === '000000' ? '111111' : '000000')

describe('invites', () => {
  it('stops every redemption after 30 wrong codes on the server, until ten minutes from the first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const made = []
    for (let i = 0; i < 8; i++) made.push(await invites.create(`account ${i}`))
    // Four wrong codes on each of seven and two on the last make 30, and void none.
    for (const { id, code } of made.slice(0, 7)) for (let i = 0; i < 4; i++) await invites.redeem(id, other(code), issue)
    const last = made[7]!
    for (let i = 0; i < 2; i++) await invites.redeem(last.id, other(last.code), issue)
    expect(await invites.redeem(last.id, last.code, issue)).toEqual({ refused: 'busy' })
    vi.setSystemTime(Date.now() + SERVER_WINDOW_MS)
    expect(await invites.redeem(last.id, last.code, issue)).toEqual({ issued: 'account 7' })
  })

  it('counts no code sent with an id that is no invite', async () => {
    const { id, code } = await invites.create('a')
    for (let i = 0; i < 40; i++) await invites.redeem('f'.repeat(32), other(code), issue)
    expect(await invites.redeem(id, code, issue)).toEqual({ issued: 'a' })
  })

  it('lets in only one of two redemptions of one code at once', async () => {
    const { id, code } = await invites.create('a')
    const both = await Promise.all([invites.redeem(id, code, issue), invites.redeem(id, code, issue)])
    expect(both).toEqual([{ issued: 'a' }, { refused: 'unknown' }])
  })

  it('leaves the invite working when signing in fails', async () => {
    const { id, code } = await invites.create('a')
    await expect(invites.redeem(id, code, () => Promise.reject(new Error('设备已达 20 台：先移除一台')))).rejects.toThrow('20 台')
    expect(await invites.redeem(id, code, issue)).toEqual({ issued: 'a' })
  })

  it('keeps an invite voided during its sign-in voided when that sign-in fails', async () => {
    const { id, code } = await invites.create('a')
    let fail = (_: Error) => {}
    const signingIn = invites.redeem(id, code, () => new Promise((_, reject) => (fail = reject)))
    await vi.waitFor(() => expect(invites.find(id)).toBeNull())
    await invites.voidFor('a')
    fail(new Error('设备已达 20 台：先移除一台'))
    await expect(signingIn).rejects.toThrow('20 台')
    expect(await invites.redeem(id, code, issue)).toEqual({ refused: 'unknown' })
  })
})
