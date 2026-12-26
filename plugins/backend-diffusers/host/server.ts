/**
 * One diffusers server (python/server.py) and its line protocol: requests out on stdin, one JSON object per line back
 * on stdout, answers matched by id, and the events of a running request passed to whoever sent it. The kernel runs it
 * through `context.process`: it logs its stderr as Python's under the plugin, stops it with the plugin, and closes its
 * stdin when the kernel itself goes, at which the server exits.
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProcessService, Supervised } from '@picreation/plugin-api'

const SCRIPT = fileURLToPath(new URL('../python/server.py', import.meta.url))

/**
 * What the kernel writes to stop the server, which then leaves at once, abandoning a running generation. Its id is a
 * string, which no request of ours has, so its answer is matched to none.
 */
const SHUTDOWN = JSON.stringify({ id: 'shutdown', method: 'shutdown' })

/**
 * An error the server answered with; its code says what went wrong (`out_of_memory`, `model`, `lora`, `no_gpu`…), and
 * its data what else the server told with it.
 */
export class ServerError extends Error {
  readonly code: string
  readonly data: Record<string, unknown>
  constructor(code: string, message: string, data: Record<string, unknown> = {}) {
    super(message)
    this.code = code
    this.data = data
  }
}

export type ServerEvent = { id: number; event: string } & Record<string, unknown>

/** The server's answered errors keep their code; others, such as its exit, pass as they are. */
function serverError(error: unknown): unknown {
  const { code, data } = error instanceof Error ? (error as Error & { code?: unknown; data?: Record<string, unknown> }) : {}
  return typeof code === 'string' ? new ServerError(code, (error as Error).message, data) : error
}

export class Server {
  readonly #program: Supervised

  /**
   * Starts the server with `python`, the environment's, keeping in `dataDir` what diffusers fetches from Hugging Face;
   * resolves once it runs.
   */
  static async start(processes: ProcessService, python: string, dataDir: string, offline = false): Promise<Server> {
    const server = new Server(
      processes.supervise({
        name: 'diffusers',
        command: python,
        // Isolated (-I), so PYTHONPATH and PYTHONHOME cannot put other packages before the locked ones; UTF-8 (-X utf8),
        // so a description or path in any language crosses the pipes intact whatever the system's code page.
        args: ['-I', '-B', '-u', '-X', 'utf8', SCRIPT],
        env: {
          // Single checkpoint files need their pipeline's configs, which diffusers fetches once and keeps here.
          HF_HOME: join(dataDir, 'hf'),
          HF_HUB_DISABLE_PROGRESS_BARS: '1',
          ...(offline ? { HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' } : {}),
          // Fewer out-of-memory errors from fragmentation when models of different sizes load one after another.
          PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True',
        },
        // Those config fetches go to the Hugging Face mirror the user chose, through the proxy.
        net: offline ? [] : ['huggingface'],
        log: { stderr: 'python' },
        stop: { line: SHUTDOWN },
        gpu: true,
      }),
    )
    try {
      await server.#program.ready()
    } catch (error) {
      await server.#program.dispose()
      throw error
    }
    return server
  }

  private constructor(program: Supervised) {
    this.#program = program
  }

  /** Hears its end, whatever the reason; the kernel logs why, with its last lines of stderr. */
  onExit(listener: (error: Error) => void): () => void {
    return this.#program.onExit(listener)
  }

  /** Sends a request and waits for its answer; `events` gets the events that carry its id until then. */
  request<T>(method: string, params: Record<string, unknown> = {}, events?: (event: ServerEvent) => void): Promise<T> & { id: number } {
    const sent = this.#program.jsonLines().request<T>(method, params, events && ((event) => events(event as ServerEvent)))
    const answer = sent.catch((error: unknown) => {
      throw serverError(error)
    })
    return Object.assign(answer, { id: sent.id })
  }

  /**
   * Asks the server to leave, and the kernel kills it if it has not within a few seconds; resolves once it has ended,
   * and lets it go, so settings do not list it beside the next one.
   */
  stop(): Promise<void> {
    return this.#program.dispose()
  }
}
