import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readHeader, type Header } from './modelHeader'
import { gguf, safetensors } from './testing'

let root = ''
afterEach(() => rm(root, { recursive: true, force: true }))

async function read(bytes: Buffer, format: 'gguf' | 'safetensors') {
  root = await mkdtemp(join(tmpdir(), 'picreation-header-'))
  await writeFile(join(root, 'model'), bytes)
  return readHeader(join(root, 'model'), format)
}

describe("a model file's header", () => {
  it.each<[string, 'gguf' | 'safetensors', Buffer, Omit<Header, 'whole'>]>([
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
      'a GGUF header longer than is read at first, as one with a large vocabulary',
      'gguf',
      gguf({ 'tokenizer.chat_template': 'x'.repeat(9 * 2 ** 20) }, { 'img_emb.proj.weight': [1] }),
      { metadata: { 'tokenizer.chat_template': 'x'.repeat(9 * 2 ** 20) }, tensors: new Map([['img_emb.proj.weight', [1]]]) },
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
})
