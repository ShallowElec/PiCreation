import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FLOW, readWorkflow } from './workflow.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-fake-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it.each([
  [
    'a workflow file as settings on its model with its values',
    { kind: 'fake-workflow', prompt: '灯塔', fields: { style: 'oil', grain: true } },
    { settings: { prompt: '灯塔', model: { backend: 'fake', id: FLOW }, plugins: { style: 'oil', grain: true } }, refs: [] },
  ],
  ['no settings from JSON that is no workflow', { prompt: '灯塔' }, null],
  ['no settings from text that is not JSON', '{ 灯塔', null],
])('reads %s', async (_, content, read) => {
  const file = join(dir, 'flow.json')
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content))
  expect(await readWorkflow(file)).toEqual(read)
})
