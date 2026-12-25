import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import type { Principal } from '../shared/auth'

it('keeps an external task across a kernel restart and refuses more edits after it was finished and restarted again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-mcp-task-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true }
  let kernel = await createKernel(options)
  const mcp = { fetch: (request: Request, by: Principal) => kernel.mcp(request, by) }
  const principal = agent(['view', 'edit'])
  const tool = async (name: string, args: object) => {
    const { body } = await modern(mcp, principal, 'tools/call', { name, arguments: args })
    if (!body.result) throw new Error(body.error?.message ?? `No MCP result for ${name}`)
    return body.result
  }
  const start = async (title: string) => {
    const result = await tool('start_task', { title })
    const text = (result['content'] as { text: string }[])[0]!.text
    const handle = /\bt\d+\b/.exec(text)?.[0]
    if (!handle) throw new Error(text)
    return handle
  }
  try {
    const task = await start('Write a prompt')
    const turn = (await kernel.activity({ limit: 10 })).entries.find((e) => e.tool === 'start_task')?.turn
    expect(turn).toBeDefined()
    await kernel.close()
    kernel = await createKernel(options)
    expect(await start('Another request')).not.toBe(task)
    const edit = () => tool('edit_texts', { task, texts: [{ create: 'Morning fog' }] })
    expect(await edit()).not.toHaveProperty('isError', true)
    const { entries } = await kernel.activity({ limit: 10 })
    expect(entries).toContainEqual(expect.objectContaining({ tool: 'edit_texts', turn, outcome: 'done' }))
    expect(await tool('finish_task', { task, summary: 'Added the prompt.' })).not.toHaveProperty('isError', true)
    await kernel.close()
    kernel = await createKernel(options)
    const before = (await kernel.session()).document
    expect(await edit()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('finished') }] })
    expect((await kernel.session()).document).toEqual(before)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
