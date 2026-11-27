import { describe, expect, it } from 'vitest'
import type { JsonEvent } from '@picreation/plugin-api'
import { jsonLines } from './process.ts'

/** A running program that keeps what is written to it, and says on stdout what the test makes it say. */
function program() {
  const lines = new Set<(stream: 'stdout' | 'stderr', line: string) => void>()
  const written: unknown[] = []
  return {
    name: 'engine',
    state: () => 'ready' as const,
    write: (line: string) => void written.push(JSON.parse(line)),
    onLine: (listener: (stream: 'stdout' | 'stderr', line: string) => void) => {
      lines.add(listener)
      return () => lines.delete(listener)
    },
    onExit: () => () => {},
    say: (message: object) => {
      for (const listener of lines) listener('stdout', JSON.stringify(message))
    },
    written,
  }
}

describe('jsonLines', () => {
  it('json lines match answers by id', async () => {
    const engine = program()
    const client = jsonLines(engine)
    const load = client.request('load', { model: 'm' })
    const hello = client.request<string>('hello')
    engine.say({ id: hello.id, result: 'hi' })
    engine.say({ id: load.id, error: { code: 'cuda', message: 'out of memory' } })
    expect(await hello).toBe('hi')
    await expect(load).rejects.toMatchObject({ message: 'out of memory', code: 'cuda' })
    expect(engine.written).toEqual([
      { id: load.id, method: 'load', params: { model: 'm' } },
      { id: hello.id, method: 'hello', params: {} },
    ])
  })

  it('an error answer keeps its data on the error', async () => {
    const engine = program()
    const load = jsonLines(engine).request('load')
    engine.say({ id: load.id, error: { code: 'out_of_memory', message: 'CUDA out of memory', data: { placed: 'model' } } })
    await expect(load).rejects.toMatchObject({ code: 'out_of_memory', data: { placed: 'model' } })
  })

  it('events without a request reach onEvent', async () => {
    const engine = program()
    const client = jsonLines(engine)
    const [own, others]: [JsonEvent[], JsonEvent[]] = [[], []]
    client.onEvent((event) => others.push(event))
    const generate = client.request('generate', {}, (event) => own.push(event))
    engine.say({ id: generate.id, event: 'progress' })
    engine.say({ event: 'log', message: 'loading' })
    engine.say({ id: generate.id, result: null })
    engine.say({ id: generate.id, event: 'done' })
    await generate
    expect(own).toEqual([{ id: generate.id, event: 'progress' }])
    expect(others).toEqual([
      { event: 'log', message: 'loading' },
      { id: generate.id, event: 'done' },
    ])
  })
})
