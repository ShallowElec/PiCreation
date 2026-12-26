import { AsyncLocalStorage } from 'node:async_hooks'
import type { Permission } from './plugin-host/terms'
import type { AskAnswer, AskRequest } from './shared/ask'

/** Set only by the route that checked admin rights, never by a worker's public model request. */
export const libraryAdmin = new AsyncLocalStorage<string>()

/** Bound to a live invoke in the parent process. Only an accepted setup can set `python`. */
export interface ModelCall {
  backend: string
  item: string
  download: boolean
  admin: boolean
  python?: string
}

type Action = AskAnswer['action']
interface Waiting {
  abort: AbortController
  answer: Promise<Action>
  users: number
}

/** One plugin process, not a preference or a project file. A right to run does not authorize a download. */
export class ModelLicences {
  readonly #use = new Map<string, string>()
  readonly #waiting = new Map<string, Waiting>()

  async confirm(
    call: ModelCall,
    model: Permission,
    plugin: string,
    account: string | undefined,
    signal: AbortSignal,
    ask: (question: AskRequest, signal: AbortSignal) => Promise<AskAnswer>,
  ): Promise<Action> {
    if (signal.aborted) return 'cancel'
    const { download, backend } = call
    const { name, licence, setup } = model
    const scope = JSON.stringify([account, backend, model.id])
    const terms = JSON.stringify(licence)
    if (!download && this.#use.get(scope) === terms) return 'accept'
    this.#use.delete(scope)
    const key = JSON.stringify([scope, download, terms, setup?.python])
    let waiting = this.#waiting.get(key)
    if (!waiting) {
      const abort = new AbortController()
      const restriction = licence.commercial ? '' : licence.terms ? '商用有限制，请核对以下条款。' : '仅限非商业用途。'
      const question: AskRequest = {
        origin: { kind: 'plugin', label: plugin },
        scope: download ? 'admin' : 'run',
        ...(account === undefined ? {} : { account }),
        danger: true,
        title: `确认${download ? '安装' : '使用'}「${name}」的许可`,
        message: `${restriction}请确认你已取得所需授权并会遵守使用限制。确认后，本次会话可按相同条款运行此模型。`,
        details: [
          { type: 'fact', label: '许可', value: licence.name },
          ...(licence.terms ? [{ type: 'text' as const, text: licence.terms }] : []),
          ...(licence.url ? [{ type: 'link' as const, url: licence.url, label: '阅读上游许可' }] : []),
          ...(setup ? [{ type: 'fact' as const, label: '同时安装运行环境', value: setup.python }] : []),
        ],
        accept: download ? '确认授权并安装' : '确认授权并运行',
        decline: download ? '不安装' : '不运行',
      }
      const answer = ask(question, abort.signal).then(({ action }) => action)
      waiting = { abort, answer, users: 0 }
      this.#waiting.set(key, waiting)
    }
    // A cancelled generation stops waiting immediately, without dismissing the question of another live job.
    waiting.users++
    const stopped = Promise.withResolvers<Action>()
    const stop = () => stopped.resolve('cancel')
    signal.addEventListener('abort', stop, { once: true })
    try {
      const answer = await Promise.race([waiting.answer, stopped.promise])
      if (signal.aborted || waiting.abort.signal.aborted) return 'cancel'
      if (answer === 'accept') this.#use.set(scope, terms)
      return answer
    } finally {
      signal.removeEventListener('abort', stop)
      if (--waiting.users === 0) {
        this.#waiting.delete(key)
        waiting.abort.abort()
      }
    }
  }

  close(): void {
    for (const { abort } of this.#waiting.values()) abort.abort()
    this.#use.clear()
  }
}
