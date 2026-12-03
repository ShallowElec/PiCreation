import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FileStore } from './fileStore'

const CHUNK = 64 * 1024
/** 4 MiB in chunks, made as they are read, so no test holds a whole file. */
async function* bytes(chunks = 64): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < chunks; i++) yield new Uint8Array(CHUNK).fill(i)
}
async function hashOf(body: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of body) hash.update(chunk)
  return hash.digest('hex')
}
const SIZE = 64 * CHUNK

let dir: string
let store: FileStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-store-'))
  store = new FileStore(join(dir, 'store'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

it('gives a file back as a stream of chunks, each smaller than the file, that hash to its key', async () => {
  const key = await hashOf(bytes())
  await store.put(key, SIZE, bytes())
  const file = await store.get(key)
  expect(file?.size).toBe(SIZE)
  const chunks: Uint8Array[] = []
  for await (const chunk of file?.stream ?? []) chunks.push(chunk as Uint8Array)
  expect(Math.max(...chunks.map((chunk) => chunk.byteLength))).toBeLessThan(SIZE)
  expect(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)).toBe(SIZE)
  expect(createHash('sha256').update(Buffer.concat(chunks)).digest('hex')).toBe(key)
})

it('says which files it holds, and has none to give for a key it does not hold', async () => {
  const key = await hashOf(bytes(1))
  const other = 'f'.repeat(64)
  await store.put(key, CHUNK, bytes(1))
  expect(await store.has([other, key])).toEqual([key])
  expect(await store.get(other)).toBeNull()
})

it.each([
  ['bytes that hash to another key', 'a'.repeat(64), SIZE, 'invalid'],
  ['a key in capitals', 'A'.repeat(64), SIZE, 'invalid'],
  ['a key that names another path', `../${'a'.repeat(61)}`, SIZE, 'invalid'],
  ['more bytes than said', null, SIZE - 1, 'invalid'],
  ['fewer bytes than said', null, SIZE + 1, 'invalid'],
] as const)('refuses %s and keeps nothing of them', async (_, given, size, code) => {
  const key = given ?? (await hashOf(bytes()))
  await expect(store.put(key, size, bytes())).rejects.toMatchObject({ code })
  // Nor a half-written file, which would hold the disk.
  expect(await readdir(join(dir, 'store')).catch(() => [])).toEqual([])
})

it('refuses a file larger than the disk has room for before reading any of it', async () => {
  async function* unread(): AsyncGenerator<Uint8Array> {
    yield* []
    throw new Error('read')
  }
  await expect(store.put('a'.repeat(64), Number.MAX_SAFE_INTEGER, unread())).rejects.toMatchObject({ code: 'refused' })
})
