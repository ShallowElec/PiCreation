import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activatePlugin } from './activate'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-activate-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function entry(source: string): Promise<string> {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.mjs`)
  await writeFile(file, source)
  return file
}

describe('activatePlugin', () => {
  it('calls activate with the plugin id and a log that reaches the host', async () => {
    const lines: string[] = []
    const file = await entry('export async function activate(context) { context.log(`hi from ${context.id}`) }')
    await activatePlugin('test.a', file, (line) => lines.push(line), 1000)
    expect(lines).toEqual(['hi from test.a'])
  })

  it.each([
    ['an entry without activate', 'export const other = 1', 'exports no activate function'],
    ['an activate that throws', 'export function activate() { throw new Error("broken") }', 'broken'],
    ['an activate that never settles', 'export function activate() { return new Promise(() => {}) }', 'did not finish within 0.05 s'],
    ['an entry whose loading never settles', 'await new Promise(() => {})\nexport function activate() {}', 'did not finish within 0.05 s'],
  ])('rejects %s', async (_, source, reason) => {
    await expect(activatePlugin('test.a', await entry(source), () => {}, 50)).rejects.toThrow(reason)
  })
})
