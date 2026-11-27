import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Capabilities, Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Trust } from './trust'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-trust-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const manifest = (version: string, capabilities?: Capabilities, host?: string): Manifest => ({
  schemaVersion: 2,
  id: 'acme.tool',
  version,
  name: '工具',
  engines: { '@picreation/plugin-api': '^0.6.0' },
  ...(capabilities ? { capabilities } : {}),
  ...(host ? { host } : {}),
})

const NET = { net: { hosts: ['api.example.com'], reason: '调用接口' } }
const WIDER = { net: { hosts: ['api.example.com', 'cdn.example.com'], reason: '调用接口' }, process: { reason: '运行程序' } }

async function trust(file = join(dir, 'trust.json')) {
  const t = new Trust(file, () => {})
  await t.load()
  return t
}

it.each([
  ['every capability it declares', NET, ['net']],
  ['an empty list for one that declares none, since it still runs code', undefined, []],
])('a plugin never allowed needs %s', async (_, capabilities, keys) => {
  expect((await trust()).needsConsent(manifest('1.0.0', capabilities))?.capabilities.map((l) => l.key)).toEqual(keys)
})

it('an update that widens capabilities asks again, for only what it adds', async () => {
  const t = await trust()
  await t.grant(manifest('1.0.0', NET))
  expect(t.needsConsent(manifest('2.0.0', WIDER))?.capabilities.map((l) => l.text)).toEqual(['访问网络：cdn.example.com', '在本机运行程序'])
})

it('an update that adds host code to a plugin allowed without it asks again, even with no new capability', async () => {
  const t = await trust()
  await t.grant(manifest('1.0.0', NET))
  expect(t.needsConsent(manifest('2.0.0', NET, 'host.mjs'))).toEqual({ capabilities: [], host: true })
})

it('keeping host code that was allowed keeps consent', async () => {
  await (await trust()).grant(manifest('1.0.0', NET, 'host.mjs'))
  expect((await trust()).needsConsent(manifest('2.0.0', NET, 'main.mjs'))).toBeNull()
})

it('a revoked plugin is asked about anew, also after a restart', async () => {
  const t = await trust()
  await t.grant(manifest('1.0.0', NET))
  await t.revoke('acme.tool')
  expect((await trust()).needsConsent(manifest('1.0.0', NET))?.capabilities.map((l) => l.key)).toEqual(['net'])
})

it('narrowing keeps consent, also after a restart', async () => {
  await (await trust()).grant(manifest('1.0.0', WIDER))
  expect((await trust()).needsConsent(manifest('2.0.0', NET))).toBeNull()
})

it('an unreadable trust.json allows nothing and says why', async () => {
  const file = join(dir, 'trust.json')
  await writeFile(file, JSON.stringify({ 'acme.tool': { version: '1.0.0', capabilities: { net: 'any' }, at: 1 } }))
  const warn = vi.fn()
  const t = new Trust(file, warn)
  await t.load()
  expect(t.needsConsent(manifest('1.0.0'))).toEqual({ capabilities: [], host: false })
  expect(warn).toHaveBeenCalledOnce()
})
