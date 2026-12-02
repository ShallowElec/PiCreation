import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LOCAL_PORT } from '../shared/shell'
import { readLocalPort, saveLocalPort } from './localPort'

let dir = ''
let file = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-port-'))
  file = join(dir, 'local-port.json')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('starts the kernel on the fixed port until the user keeps another', async () => {
  expect(await readLocalPort(file)).toBe(LOCAL_PORT)
  await saveLocalPort(file, 50123)
  expect(await readLocalPort(file)).toBe(50123)
})

it.each([80, 65536, 47620.5, '47621', null])('refuses to keep %j and keeps the port it had', async (port) => {
  await saveLocalPort(file, 50123)
  await expect(saveLocalPort(file, port)).rejects.toThrow('端口需为 1024 到 65535 之间的整数')
  expect(await readLocalPort(file)).toBe(50123)
})
