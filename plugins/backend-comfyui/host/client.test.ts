import { describe, expect, it, vi } from 'vitest'
import { Comfy } from './client.ts'

class Socket {
  static latest: Socket | undefined
  binaryType = ''
  readonly close = vi.fn()
  readonly #listeners = new Map<string, Set<(event: Event) => void>>()

  constructor() {
    Socket.latest = this
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.#listeners.set(type, listeners)
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.#listeners.get(type)?.delete(listener)
  }

  send(type: string, data?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(Object.assign(new Event(type), { data }))
  }
}

describe('the ComfyUI client', () => {
  it('turns a server error with local paths and a traceback into an actionable safe message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                message: 'Prompt execution failed',
                details: 'File "/home/alice/models/private.safetensors", line 3\\nTraceback (most recent call last):',
              },
            }),
            { status: 500 },
          ),
      ),
    )
    await expect(new Comfy('http://name:secret@comfy.test', () => {}).json('/prompt')).rejects.toThrow(
      'ComfyUI 执行失败：请检查模型、节点输入和 ComfyUI 日志',
    )
    vi.unstubAllGlobals()
  })

  it('rejects a malformed successful response with an actionable message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{', { status: 200 })),
    )
    await expect(new Comfy('http://comfy.test', () => {}).json('/object_info')).rejects.toThrow(
      'ComfyUI 返回的数据格式无效：请更新 ComfyUI 或检查反向代理',
    )
    vi.unstubAllGlobals()
  })

  it('times out a websocket handshake that never opens', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    const run = new Comfy('http://comfy.test', () => {}).run({}, { signal: new AbortController().signal, progress: () => {} }, () => {})
    const rejected = expect(run).rejects.toThrow('连接 ComfyUI 超时')
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
    expect(Socket.latest?.close).toHaveBeenCalledOnce()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('rejects when the websocket closes before it opens', async () => {
    vi.stubGlobal('WebSocket', Socket)
    const run = new Comfy('http://comfy.test', () => {}).run({}, { signal: new AbortController().signal, progress: () => {} }, () => {})
    Socket.latest!.send('close')
    await expect(run).rejects.toThrow('无法连接到 http://comfy.test 上的 ComfyUI')
    vi.unstubAllGlobals()
  })

  it('stops waiting for a websocket when cancelled and ignores a late open', async () => {
    vi.stubGlobal('WebSocket', Socket)
    const cancelled = new AbortController()
    const reason = new Error('cancelled')
    const run = new Comfy('http://comfy.test', () => {}).run({}, { signal: cancelled.signal, progress: () => {} }, () => {})
    cancelled.abort(reason)
    Socket.latest!.send('open')
    await expect(run).rejects.toBe(reason)
    expect(Socket.latest?.close).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })

  it('clamps valid ComfyUI progress and ignores invalid progress without losing the outputs', async () => {
    vi.stubGlobal('WebSocket', Socket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/prompt')) return new Response(JSON.stringify({ prompt_id: 'server-prompt' }))
        return new Response(
          JSON.stringify({
            'server-prompt': { outputs: { '1': { images: [{ filename: 'picture.png', subfolder: '', type: 'output' }] } } },
          }),
        )
      }),
    )
    const progress: unknown[] = []
    const run = new Comfy('http://comfy.test', () => {}).run(
      {},
      { signal: new AbortController().signal, progress: (value) => progress.push(value) },
      () => {},
    )
    Socket.latest!.send('open')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    for (const [value, max] of [
      [0, 0],
      [Infinity, 4],
      [8, 4],
    ])
      Socket.latest!.send('message', JSON.stringify({ type: 'progress', data: { prompt_id: 'server-prompt', value, max } }))
    Socket.latest!.send('message', JSON.stringify({ type: 'executing', data: { prompt_id: 'server-prompt', node: null } }))

    await expect(run).resolves.toEqual([{ filename: 'picture.png', subfolder: '', type: 'output' }])
    expect(progress).toContainEqual({ phase: '生成中', fraction: 1 })
    expect(JSON.stringify(progress)).not.toContain('null')
    vi.unstubAllGlobals()
  })

  it('reports ComfyUI workflow validation errors instead of waiting for a prompt id that was never accepted', async () => {
    class Opens {
      binaryType = ''
      addEventListener(type: string, listener: () => void): void {
        if (type === 'open') queueMicrotask(listener)
      }
      removeEventListener(): void {}
      close(): void {}
    }
    vi.stubGlobal('WebSocket', Opens)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ node_errors: { '1': {} } }))),
    )
    await expect(
      new Comfy('http://comfy.test', () => {}).run({}, { signal: new AbortController().signal, progress: () => {} }, () => {}),
    ).rejects.toThrow('ComfyUI 拒绝了工作流：检查缺少的节点、模型和输入后重试')
    vi.unstubAllGlobals()
  })
})
