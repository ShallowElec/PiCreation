import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { saidBy, shownSaid } from './said'

it.each<[string, unknown, string | undefined]>([
  ['nothing', undefined, undefined],
  ['something other than text', { error: 'x' }, undefined],
  ['only space', ' \n', undefined],
  ['a few lines', ' Traceback:\n  ValueError: no\n', 'Traceback:\n  ValueError: no'],
  // From the start of a line, so no half of a path is left at the front.
  ['more than is kept', `/home/ann/${'x'.repeat(2_000)}\n${'y'.repeat(3_000)}\nout of memory`, `…\n${'y'.repeat(3_000)}\nout of memory`],
  ['one line longer than is kept', `/home/ann/${'x'.repeat(5_000)} out of memory`, '… out of memory'],
])('keeps of an engine that said %s its last words', (_, said, kept) => {
  expect(saidBy(said)).toBe(kept)
})

it.each([
  [`header: ${join(homedir(), 'models/sd xl.safetensors')}`, 'header: sd xl.safetensors'],
  [`cannot list ${homedir()}`, 'cannot list <folder>'],
  ['cannot open /data/kernel/x.json', 'cannot open x.json'],
  ['403 for https://cdn.example.com/a.safetensors?X-Amz-Signature=0f3c&e=1', '403 for https://cdn.example.com/a.safetensors?…'],
  ['Authorization: Bearer hf_abcDEF123', 'Authorization: Bearer ••••'],
  ['{"api_key": "sk-123", "token=abc"}', '{"api_key": "••••", "token=••••"}'],
  ['the tokenizer’s max_token length is 77', 'the tokenizer’s max_token length is 77'],
])('shows a page %j as %j', (said, shown) => {
  expect(shownSaid(said, [homedir(), '/data/kernel'])).toBe(shown)
})
