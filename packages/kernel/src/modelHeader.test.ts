import { readFileSync } from 'node:fs'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelHeader } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readHeader } from './modelHeader'
import { gguf, safetensors } from './testing'

let root = ''
beforeEach(async () => (root = await mkdtemp(join(tmpdir(), 'picreation-header-'))))
afterEach(() => rm(root, { recursive: true, force: true }))

/** The header of a file that starts with `bytes`, with nothing but a hole after them when it is of a larger `size`. */
async function read(bytes: Buffer, format: 'gguf' | 'safetensors', size = bytes.length) {
  await writeFile(join(root, 'model'), bytes)
  await truncate(join(root, 'model'), size)
  return readHeader(join(root, 'model'), format)
}

const u32 = (n: number) => Buffer.from(new Uint32Array([n]).buffer)
const u64 = (n: number) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer)
const text = (s: string) => Buffer.concat([u64(s.length), Buffer.from(s)])

/**
 * Model files as published on Hugging Face in December 2026, a line each: its address and size, its header's length, and
 * of the tensors the one whose data comes last, with the one of 5 dimensions where there is one, each as its name, its
 * shape and type as the file has them, and where its data is from the header's end.
 */
const PUBLISHED = readFileSync(new URL('../test/fixtures/published-models.tsv', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => {
    const [file, size, length, ...tensors] = line.split('\t') as [string, string, string, ...string[]]
    const infos = tensors.map((t) => t.split(' ') as [name: string, shape: string, type: string, at: string])
    const dims = (shape: string) => shape.split('x').map(Number)
    let header: Buffer
    if (file.endsWith('.gguf')) {
      const listed = infos.flatMap(([name, shape, type, at]) => [
        text(name),
        u32(dims(shape).length),
        ...dims(shape).map(u64),
        u32(Number(type)),
        u64(Number(at)),
      ])
      const said = (words: string) =>
        Buffer.concat([Buffer.from('GGUF'), u32(3), u64(infos.length), u64(1), text('words'), u32(8), text(words), ...listed])
      header = said('x'.repeat(Number(length) - said('').length))
    } else {
      const json = JSON.stringify(
        Object.fromEntries(
          infos.map(([name, shape, dtype, at]) => [name, { dtype, shape: dims(shape), data_offsets: at.split('-').map(Number) }]),
        ),
      )
      header = Buffer.concat([u64(Number(length) - 8), Buffer.from(json.padEnd(Number(length) - 8))])
    }
    return { file, size: Number(size), header, format: file.endsWith('.gguf') ? ('gguf' as const) : ('safetensors' as const) }
  })

/** The addresses of the published files that read as whole, with `missing` bytes of their end cut off. */
async function whole(missing: number): Promise<string[]> {
  const found: string[] = []
  for (const { file, size, header, format } of PUBLISHED) if ((await read(header, format, size - missing))?.whole) found.push(file)
  return found
}

describe("a model file's header", () => {
  it.each<[string, 'gguf' | 'safetensors', Buffer, Omit<ModelHeader, 'whole'>]>([
    [
      "a GGUF file's architecture and its tensors' shapes, outermost first",
      'gguf',
      gguf({ 'general.architecture': 'flux' }, { 'img_in.weight': [3072, 64] }),
      { metadata: { 'general.architecture': 'flux' }, tensors: new Map([['img_in.weight', [3072, 64]]]) },
    ],
    [
      'the shape ComfyUI-GGUF kept of a tensor it flattened',
      'gguf',
      gguf({ 'comfy.gguf.orig_shape.patch_embedding.weight': [5120, 16, 1, 2, 2] }, { 'patch_embedding.weight': [5120, 64] }),
      { metadata: {}, tensors: new Map([['patch_embedding.weight', [5120, 16, 1, 2, 2]]]) },
    ],
    [
      'a GGUF header longer than is read at first and next, as one with a large vocabulary',
      'gguf',
      gguf({ 'tokenizer.chat_template': 'x'.repeat(6 * 2 ** 20) }, { 'img_emb.proj.weight': [1] }),
      { metadata: { 'tokenizer.chat_template': 'x'.repeat(6 * 2 ** 20) }, tensors: new Map([['img_emb.proj.weight', [1]]]) },
    ],
    [
      "a safetensors file's tensors' shapes",
      'safetensors',
      safetensors({ 'img_in.weight': [3072, 384] }),
      { metadata: {}, tensors: new Map([['img_in.weight', [3072, 384]]]) },
    ],
  ])('says %s', async (_, format, bytes, header) => {
    expect(await read(bytes, format)).toEqual({ ...header, whole: true })
  })

  const GGUF = gguf({ 'general.architecture': 'flux' }, { 'img_in.weight': [3, 64], 'img_in.bias': [3] }, true)
  const SAFETENSORS = safetensors({ 'img_in.weight': [3, 64], 'img_in.bias': [3] }, true)
  it.each<[string, 'gguf' | 'safetensors', Buffer, boolean]>([
    ['a GGUF file as long as its tensors take', 'gguf', GGUF, true],
    ['a GGUF file a byte short of them', 'gguf', GGUF.subarray(0, -1), false],
    ['a GGUF file that ends within its header', 'gguf', GGUF.subarray(0, 100), false],
    ['a web page saved as a GGUF file', 'gguf', Buffer.from('<!doctype html><title>Sign in</title>'), false],
    ['a safetensors file as long as its tensors take', 'safetensors', SAFETENSORS, true],
    ['a safetensors file a byte short of them', 'safetensors', SAFETENSORS.subarray(0, -1), false],
    ['a safetensors file that ends within its header', 'safetensors', SAFETENSORS.subarray(0, 100), false],
    ['a pointer Git LFS left for a safetensors file', 'safetensors', Buffer.from('version https://git-lfs.github.com/spec/v1'), false],
  ])('tells whether %s is whole', async (_, format, bytes, whole) => {
    expect((await read(bytes, format))?.whole ?? false).toBe(whole)
  })

  it('takes every published file for whole', async () => {
    expect(await whole(0)).toEqual(PUBLISHED.map((p) => p.file))
  })

  // A GGUF file may end with up to 31 bytes that belong to no tensor.
  it('takes no published file for whole that lacks its last 32 bytes', async () => {
    expect(await whole(32)).toEqual([])
  })

  const tensor = (rank: number) => Buffer.concat([text('t'), u32(rank), ...Array.from({ length: rank }, () => u64(1)), u32(0), u64(0)])
  it.each<[string, 'gguf' | 'safetensors', Buffer]>([
    ['of a later version', 'gguf', Buffer.concat([Buffer.from('GGUF'), u32(4)])],
    ['for big-endian machines', 'gguf', Buffer.concat([Buffer.from('GGUF'), u32(3).reverse()])],
    ['with a value of a type not known', 'gguf', Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), text('key'), u32(13)])],
    ['with a tensor of more dimensions than are known', 'gguf', Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(0), tensor(9)])],
    ['with a header longer than is read', 'safetensors', u64(2 ** 27)],
  ])('concludes nothing from a file %s', async (_, format, bytes) => {
    expect(await read(bytes, format, 2 ** 28)).toEqual({ metadata: {}, tensors: new Map(), whole: true })
  })
})
