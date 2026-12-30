import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Progress } from '@picreation/plugin-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Comfy, type Follow } from './client.ts'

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

/** A `fetch` that nothing answers, until it is given up. */
const unanswered = (_: string, { signal }: RequestInit = {}) =>
  new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)))

describe('the ComfyUI client', () => {
  afterEach(() => {
    Socket.latest = undefined
  })

  it('keeps what a server that fails said beside its own sentence', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('500 Internal Server Error\n\nServer got itself in trouble', { status: 500 })),
    )
    await expect(new Comfy('http://name:secret@comfy.test', () => {}).json('/object_info')).rejects.toMatchObject({
      message: 'ComfyUI 出错，没有完成请求',
      said: 'HTTP 500 500 Internal Server Error\n\nServer got itself in trouble',
    })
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

  it('says that it cannot reach a server that does not answer in time', async () => {
    vi.stubGlobal('fetch', unanswered)
    await expect(new Comfy('http://comfy.test', () => {}).json('/queue', undefined, AbortSignal.timeout(1))).rejects.toThrow(
      '无法连接到 http://comfy.test 上的 ComfyUI',
    )
    vi.unstubAllGlobals()
  })

  const FILE = fileURLToPath(import.meta.url)
  const queued = { prompt: 'p-1', client: 'c-1' }
  it.each<[string, (comfy: Comfy, follow: Follow) => Promise<unknown>]>([
    ['/upload/image', (comfy, { signal }) => comfy.upload(FILE, signal)],
    ['/prompt', (comfy, follow) => comfy.run({}, follow, () => {})],
    ['/history/p-1', (comfy, follow) => comfy.resume(queued, follow)],
    ['/queue', (comfy, follow) => comfy.resume(queued, follow)],
    ['/view', (comfy, follow) => comfy.download({ filename: 'a.png', subfolder: '', type: 'output' }, join(tmpdir(), 'a.png'), follow)],
  ])('ends at once when it is cancelled while %s is unanswered', async (silent, work) => {
    vi.stubGlobal('WebSocket', Socket)
    const asked: string[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      const { pathname } = new URL(url)
      asked.push(pathname)
      const answer = pathname === '/queue' ? { queue_running: [], queue_pending: [] } : {}
      return pathname === silent && !cancelled.signal.aborted ? unanswered(url, init) : Promise.resolve(Response.json(answer))
    })
    const cancelled = new AbortController()
    const reason = new Error('cancelled')
    const ended = work(new Comfy('http://comfy.test', () => {}), { signal: cancelled.signal, progress: () => {} })
    Socket.latest?.send('open')
    await vi.waitFor(() => expect(asked).toContain(silent))
    cancelled.abort(reason)
    await expect(ended).rejects.toBe(reason)
    // What it is called off by goes on behind it, and would ask the next test's server, or a real one.
    await new Promise((over) => setImmediate(over))
    vi.unstubAllGlobals()
  })

  it('calls a workflow it picks up again off when it is cancelled before its websocket opens', async () => {
    vi.stubGlobal('WebSocket', Socket)
    const running = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ queue_running: [[0, 'p-1']], queue_pending: [] }))
    vi.stubGlobal('fetch', running)
    const cancelled = new AbortController()
    const ended = new Comfy('http://comfy.test', () => {}).resume(queued, { signal: cancelled.signal, progress: () => {} })
    cancelled.abort(new Error('cancelled'))
    await expect(ended).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(running.mock.calls.at(-1)?.[0]).toBe('http://comfy.test/interrupt'))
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

  describe('once the connection to a running workflow is lost', () => {
    const away = (): Response => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENETUNREACH' } })
    }
    const running = (path: string) => Response.json(path === '/queue' ? { queue_running: [[0, 'p-1']], queue_pending: [] } : {})
    const picture = { filename: 'picture.png', subfolder: '', type: 'output' }
    const done = () => Response.json({ 'p-1': { outputs: { '9': { images: [picture] } } } })
    /** Lets the time of the next try pass, and the connection it opens stand. */
    const reconnect = async () => {
      await vi.advanceTimersByTimeAsync(2_000)
      Socket.latest!.send('open')
      await vi.advanceTimersByTimeAsync(0)
    }
    /** A run ComfyUI has taken, on a network that takes what is posted and answers the rest by `network.get`. */
    const taken = async (signal = new AbortController().signal) => {
      vi.useFakeTimers()
      vi.stubGlobal('WebSocket', Socket)
      const posted: [string, unknown][] = []
      const network: { get(path: string): Response; post(): void } = { get: away, post: () => {} }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, { method, body }: { method?: string; body?: string } = {}) => {
          if (method !== 'POST') return network.get(new URL(url).pathname)
          network.post()
          if (!url.endsWith('/prompt')) posted.push([new URL(url).pathname, JSON.parse(body!)])
          return Response.json({ prompt_id: 'p-1' })
        }),
      )
      const phases: unknown[] = []
      let ended: unknown = 'not yet'
      const progress = ({ phase }: Progress) => void phases.push(phase)
      const settled = (outcome: unknown) => (ended = outcome)
      new Comfy('http://comfy.test', () => {}).run({}, { signal, progress }, () => {}).then(settled, settled)
      Socket.latest!.send('open')
      await vi.advanceTimersByTimeAsync(0)
      return { posted, phases, network, ended: () => ended }
    }
    /** The same in the moment its connection drops. */
    const lost = async (signal?: AbortSignal) => {
      const run = await taken(signal)
      Socket.latest!.send('close')
      await vi.advanceTimersByTimeAsync(0)
      return run
    }

    afterEach(() => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it('notices a network that went without closing the connection, and goes on once it is back', async () => {
      const { phases, network, ended } = await taken()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(phases.at(-1)).toBe('连接中断，正在重连')
      network.get = done
      await reconnect()
      expect(ended()).toEqual([picture])
    })

    it('has the picture of a workflow whose end was never heard', async () => {
      const { network, ended } = await taken()
      network.get = running
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(ended()).toBe('not yet')
      network.get = done
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ended()).toEqual([picture])
    })

    it.each([
      [
        'whose answer does not come in time',
        () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        },
      ],
      ['behind a proxy that stops waiting', () => new Response('<h1>Gateway Time-out</h1>', { status: 504 })],
    ])('waits on for a ComfyUI %s, says after the second time that it does not answer, and ends at once when cancelled', async (_, get) => {
      const cancel = new AbortController()
      const { phases, network, ended } = await taken(cancel.signal)
      network.get = get
      await vi.advanceTimersByTimeAsync(30_000)
      expect(phases).toEqual(['排队中'])
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(ended()).toBe('not yet')
      expect(phases).toEqual(['排队中', 'ComfyUI 没有响应'])
      network.get = running
      await vi.advanceTimersByTimeAsync(30_000)
      expect(phases.at(-1)).toBe('排队中')
      network.get = get
      cancel.abort(new Error('cancelled'))
      await vi.advanceTimersByTimeAsync(0)
      expect(ended()).toMatchObject({ message: 'cancelled' })
    })

    // ComfyUI forgets an interrupt as it starts a workflow, a moment after its queue says that it runs.
    it.each([
      ['again when it had not said that it started and runs on', false, 2],
      ['once when it had said that it started', true, 1],
    ])('interrupts a workflow %s', async (_, started, times) => {
      const cancel = new AbortController()
      const { posted, network } = await taken(cancel.signal)
      network.get = running
      if (started) Socket.latest!.send('message', JSON.stringify({ type: 'execution_start', data: { prompt_id: 'p-1' } }))
      cancel.abort(new Error('cancelled'))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(posted.filter(([path]) => path === '/interrupt')).toHaveLength(times)
    })

    it('tries for a minute, saying so, then ends', async () => {
      const { phases, ended } = await lost()
      await vi.advanceTimersByTimeAsync(58_000)
      expect(ended()).toBe('not yet')
      expect(phases.at(-1)).toBe('连接中断，正在重连')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(ended()).toMatchObject({
        message: '与 ComfyUI 的连接断开，60 秒内没有恢复，请检查网络后重试',
        code: 'comfy_connection_lost',
      })
    })

    it('tries for a minute again when it drops after it was back', async () => {
      const { network, ended } = await lost()
      network.get = running
      await reconnect()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      network.get = away
      Socket.latest!.send('close')
      await vi.advanceTimersByTimeAsync(50_000)
      expect(ended()).toBe('not yet')
      network.get = done
      await reconnect()
      expect(ended()).toEqual([picture])
    })

    it.each([502, 503, 504, 524, 530])('goes on after a proxy that answers %i while it does not reach ComfyUI', async (status) => {
      const { network, ended } = await lost()
      network.get = () => new Response('<h1>Bad Gateway</h1>', { status })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(ended()).toBe('not yet')
      network.get = done
      await reconnect()
      expect(ended()).toEqual([picture])
    })

    let sent = ''
    /** `work` on a server whose proxy answers `/prompt` and the first look at the history with 502, and then `later`. */
    const badGateway = async (work: (comfy: Comfy, follow: Follow) => Promise<unknown>, later: () => Response) => {
      vi.useFakeTimers()
      vi.stubGlobal('WebSocket', Socket)
      let looks = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const { pathname } = new URL(url)
          if (pathname === '/queue') return Response.json({ queue_running: [], queue_pending: [] })
          return pathname === '/prompt' || looks++ === 0 ? new Response('', { status: 502 }) : later()
        }),
      )
      const ended = work(new Comfy('http://comfy.test', () => {}), { signal: new AbortController().signal, progress: () => {} }).catch(
        (error: unknown) => error,
      )
      for (let i = 0; i < 3; i++) {
        Socket.latest!.send('open')
        await vi.advanceTimersByTimeAsync(2_000)
      }
      return ended
    }

    it.each<[string, (comfy: Comfy, follow: Follow) => Promise<unknown>]>([
      ['the proxy failed as it was sent', (comfy, follow) => comfy.run({}, follow, ({ prompt }) => void (sent = prompt))],
      [
        'the proxy fails as it is picked up after a restart',
        (comfy, follow) => comfy.resume({ prompt: (sent = 'p-1'), client: 'c' }, follow),
      ],
    ])('goes on with a workflow ComfyUI has although %s', async (_, work) => {
      const made = await badGateway(work, () => Response.json({ [sent]: { outputs: { '9': { images: [picture] } } } }))
      expect(made).toEqual([picture])
    })

    it('says that ComfyUI does not have a workflow the proxy failed to hand on', async () => {
      const run = (comfy: Comfy, follow: Follow) => comfy.run({}, follow, () => {})
      expect(await badGateway(run, () => Response.json({}))).toMatchObject({ message: '连接中断，ComfyUI 中没有找到这次生成，请重试' })
    })

    it('ends at once when it is cancelled, and calls the workflow off', async () => {
      const cancel = new AbortController()
      const reason = new Error('cancelled')
      const { posted, network, ended } = await lost(cancel.signal)
      network.get = running
      cancel.abort(reason)
      await vi.advanceTimersByTimeAsync(0)
      expect(ended()).toBe(reason)
      expect(posted).toEqual([
        ['/queue', { delete: ['p-1'] }],
        ['/interrupt', { prompt_id: 'p-1' }],
      ])
    })

    it('calls a workflow it follows again off once, and leaves it to end when a node of it takes long to stop', async () => {
      const cancel = new AbortController()
      const { posted, network } = await lost(cancel.signal)
      network.get = running
      await reconnect()
      cancel.abort(new Error('cancelled'))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(posted).toEqual([
        ['/queue', { delete: ['p-1'] }],
        ['/interrupt', { prompt_id: 'p-1' }],
      ])
    })

    // An older ComfyUI stops whatever runs, whichever id it is given.
    it('interrupts nothing when another workflow runs by the time it is called off', async () => {
      const cancel = new AbortController()
      const { posted, network } = await lost(cancel.signal)
      network.get = () => Response.json({ queue_running: [[0, 'p-2']], queue_pending: [] })
      cancel.abort(new Error('cancelled'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(posted).toEqual([['/queue', { delete: ['p-1'] }]])
    })

    it('calls the workflow off once the network is back, when it is cancelled before', async () => {
      const cancel = new AbortController()
      const { posted, network } = await lost(cancel.signal)
      network.post = () => void away()
      cancel.abort(new Error('cancelled'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(posted).toEqual([])
      network.post = () => {}
      network.get = running
      await vi.advanceTimersByTimeAsync(2_000)
      expect(posted.map(([path]) => path)).toEqual(['/queue', '/interrupt'])
    })
  })

  it('rejects an oversized 3D transfer, a truncated GLB and a mislabeled preview before publishing files', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-mesh-'))
    const follow = { signal: new AbortController().signal, progress: () => {} }
    const client = new Comfy('http://127.0.0.1:8188', () => {}, 'mesh')
    const model = { filename: 'mesh_00001.glb', subfolder: 'PiCreation', type: 'output' }
    const render = { filename: 'ComfyUI_temp_abcde_00001_.png', subfolder: '', type: 'temp' }
    try {
      vi.stubGlobal('fetch', async () => new Response('', { headers: { 'content-length': String(96 * 1024 ** 2 + 1) } }))
      await expect(client.download(model, join(folder, 'mesh.glb'), follow)).rejects.toThrow('96 MiB')
      vi.stubGlobal('fetch', async () => new Response('glTF'))
      await expect(client.download(model, join(folder, 'mesh.glb'), follow)).rejects.toThrow('GLB 2.0')
      await expect(client.download(render, join(folder, 'preview.png'), follow)).rejects.toThrow('768×768')
    } finally {
      vi.unstubAllGlobals()
      await rm(folder, { recursive: true })
    }
  })

  describe('fetches a finished picture', () => {
    const cut = () => new Response(new ReadableStream({ start: (body) => body.error(new TypeError('terminated')) }))
    const fetched = async (...answers: (() => Response)[]) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!)()),
      )
      const file = join(await mkdtemp(join(tmpdir(), 'picreation-comfy-')), 'picture.png')
      const follow = { signal: new AbortController().signal, progress: () => {} }
      const done = new Comfy('http://comfy.test', () => {}).download({ filename: 'a.png', subfolder: '', type: 'output' }, file, follow)
      const outcome = done.then(
        () => readFile(file, 'utf8'),
        (error: unknown) => error,
      )
      await vi.advanceTimersByTimeAsync(70_000)
      return outcome.finally(() => rm(dirname(file), { recursive: true }))
    }
    const throwing = (code: string) => (): Response => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code } })
    }

    afterEach(() => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it.each<[string, () => Response]>([
      ['the network drops', throwing('ENETUNREACH')],
      ['the answer is cut off', cut],
      ['a proxy does not reach ComfyUI', () => new Response('', { status: 502 })],
    ])('again when %s', async (_, first) => {
      expect(await fetched(first, () => new Response('png'))).toBe('png')
    })

    it.each<[string, string, () => Response]>([
      ['the network stays away', '与 ComfyUI 的连接断开，60 秒内没有恢复，请检查网络后重试', throwing('ENETUNREACH')],
      ['ComfyUI stopped', 'ComfyUI 停止了，没有取回结果，请重试', throwing('ECONNREFUSED')],
      ['ComfyUI has it no more', '无法从 ComfyUI 取回文件 a.png：请确认输出仍保留在 ComfyUI 中', () => new Response('', { status: 404 })],
    ])('or says that %s', async (_, message, answer) => {
      expect(await fetched(answer)).toMatchObject({ message })
    })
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

  const PROMPT = 'a lighthouse in heavy fog at dawn, seen from a small boat'
  // What `/prompt` of ComfyUI 0.45.0 answers with 400 (validate_prompt and validate_inputs in its execution.py).
  const failed = { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation', details: '', extra_info: {} }
  it.each([
    [
      'a model file it does not have',
      failed,
      {
        '4': {
          errors: [
            {
              type: 'value_not_in_list',
              message: 'Value not in list',
              details: "ckpt_name: 'sdxl/juggernaut.safetensors' not in ['flux.safetensors']",
              extra_info: { input_name: 'ckpt_name', received_value: 'sdxl/juggernaut.safetensors' },
            },
          ],
          dependent_outputs: ['9'],
          class_type: 'CheckpointLoaderSimple',
        },
      },
      '未安装：ComfyUI 中没有 juggernaut.safetensors',
      "Prompt outputs failed validation\nCheckpointLoaderSimple (4): Value not in list: ckpt_name: 'sdxl/juggernaut.safetensors' not in ['flux.safetensors']",
    ],
    [
      'a prompt that is none of its options, which goes unrepeated',
      failed,
      {
        '7': {
          errors: [
            {
              type: 'value_not_in_list',
              message: 'Value not in list',
              details: `text: '${PROMPT}' not in ['day', 'night']`,
              extra_info: { input_name: 'text', received_value: PROMPT },
            },
          ],
          dependent_outputs: ['9'],
          class_type: 'StylePrompt',
        },
      },
      '节点「StylePrompt」的「text」没有这个选项',
      'Prompt outputs failed validation\nStylePrompt (7): Value not in list: text',
    ],
    [
      'a picture too wide for it',
      failed,
      {
        '5': {
          errors: [
            {
              type: 'value_bigger_than_max',
              message: 'Value 20000 bigger than max of 16384',
              details: 'width',
              extra_info: { input_name: 'width', received_value: 20000 },
            },
          ],
          dependent_outputs: ['9'],
          class_type: 'EmptyLatentImage',
        },
      },
      'ComfyUI 不支持宽度 20000：最大 16384',
      'Prompt outputs failed validation\nEmptyLatentImage (5): Value 20000 bigger than max of 16384: width',
    ],
    [
      'an input nothing is connected to',
      failed,
      {
        '3': {
          errors: [
            {
              type: 'required_input_missing',
              message: 'Required input is missing',
              details: 'positive',
              extra_info: { input_name: 'positive' },
            },
          ],
          dependent_outputs: ['9'],
          class_type: 'KSampler',
        },
      },
      '节点「KSampler」缺少输入「positive」',
      'Prompt outputs failed validation\nKSampler (3): Required input is missing: positive',
    ],
    [
      'a node it does not have',
      {
        type: 'missing_node_type',
        message: "Node 'My upscaler' not found. The custom node may not be installed.",
        details: "Node ID '#12'",
        extra_info: { node_id: '12', class_type: 'UltimateSDUpscale', node_title: 'My upscaler' },
      },
      {},
      '缺少节点：UltimateSDUpscale',
      "Node 'My upscaler' not found. The custom node may not be installed.: Node ID '#12'",
    ],
  ])('names the node or file of a workflow refused for %s', async (_, error, node_errors, message, said) => {
    vi.stubGlobal('WebSocket', Socket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error, node_errors }, { status: 400 })),
    )
    const run = new Comfy('http://comfy.test', () => {}).run({}, { signal: new AbortController().signal, progress: () => {} }, () => {})
    Socket.latest!.send('open')
    await expect(run).rejects.toMatchObject({ message, code: 'comfy_workflow_invalid', said })
    vi.unstubAllGlobals()
  })
})
