import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { gguf, safetensors } from './fixtures.ts'
import { readHeader, type Header } from './header.ts'

let root = ''
afterEach(() => rm(root, { recursive: true, force: true }))

describe("a model file's header", () => {
  it.each<[string, 'gguf' | 'safetensors', Buffer, Header | null]>([
    [
      "a GGUF file's architecture and its tensors' shapes, outermost first",
      'gguf',
      gguf({ 'general.architecture': 'flux' }, { 'img_in.weight': [3072, 64] }),
      { architecture: 'flux', tensors: new Map([['img_in.weight', [3072, 64]]]) },
    ],
    [
      'the shape ComfyUI-GGUF kept of a tensor it flattened',
      'gguf',
      gguf({ 'comfy.gguf.orig_shape.patch_embedding.weight': [5120, 16, 1, 2, 2] }, { 'patch_embedding.weight': [5120, 64] }),
      { tensors: new Map([['patch_embedding.weight', [5120, 16, 1, 2, 2]]]) },
    ],
    [
      'the architecture of a GGUF header longer than is read, without its tensors',
      'gguf',
      gguf({ 'general.architecture': 'wan', 'tokenizer.chat_template': 'x'.repeat(9 * 2 ** 20) }, { 'img_emb.proj.weight': [1] }),
      { architecture: 'wan' },
    ],
    ['nothing of a file that is not GGUF', 'gguf', Buffer.from('a picture, by its name a model, of 32 bytes'), null],
    [
      "a safetensors file's tensors' shapes",
      'safetensors',
      safetensors({ 'img_in.weight': [3072, 384] }),
      { tensors: new Map([['img_in.weight', [3072, 384]]]) },
    ],
  ])('reads %s', async (_, format, bytes, header) => {
    root = await mkdtemp(join(tmpdir(), 'sdcpp-header-'))
    await writeFile(join(root, 'model'), bytes)
    expect(await readHeader(join(root, 'model'), format)).toEqual(header)
  })
})
