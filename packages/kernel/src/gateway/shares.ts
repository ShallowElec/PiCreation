/**
 * Share links on a server: `/s/<id>?k=<key>` at the gateway's root, as the page makes them, goes to the kernel of the
 * project the share is of, at `/p/<project>/s/<id>…`, which checks the key and answers as it does to any share link.
 * Which project a share is of, its kernel reported (`ProjectIndex.share`), so a link reaches a project whose kernel is
 * not running; a link of no share starts nothing. Anyone with a link may start a kernel through it, so an address may
 * start 6 an hour. The share page's own files, which it loads from the root, are the gateway's to serve.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { attemptLimit, sendWebFile, sharePageFile } from '../http'
import { Full, type Kernels } from './kernels'
import { json, preparingPage, turnAway } from './pages'
import type { ProjectIndex } from './projects'
import { forward } from './proxy'

const STARTS = 6
const HOUR_MS = 60 * 60_000

export interface ShareLinksOptions {
  projects: ProjectIndex
  kernels: Kernels
  /** The built web UI, the share page among it; without it no share page is served. */
  web?: string
}

export class ShareLinks {
  readonly #o: ShareLinksOptions
  readonly #mayStart = attemptLimit(STARTS, HOUR_MS)

  constructor(options: ShareLinksOptions) {
    this.#o = options
  }

  /** Serves `req` for share `id` at the path `url` names, under the root. */
  serve(req: IncomingMessage, res: ServerResponse, url: URL, id: string): void {
    const { projects, kernels } = this.#o
    const project = projects.withShare(id)
    if (!project) return turnAway(req, res, 'not-found', '这个分享不存在或已经撤销')
    if (!kernels.has(project.id) && !this.#mayStart(req.socket.remoteAddress ?? ''))
      return turnAway(req, res, 'busy', '打开的分享太多，请一小时后再试')
    let state
    try {
      state = kernels.open(project)
    } catch (error) {
      if (error instanceof Full) return turnAway(req, res, 'unavailable', '服务器正忙，请稍后再试')
      throw error
    }
    if (state.phase === 'failed') return turnAway(req, res, 'unavailable', state.message)
    if (state.phase === 'starting') {
      if (req.method === 'GET' && req.headers.accept?.includes('text/html')) return preparingPage(res, '分享')
      res.setHeader('retry-after', '2')
      json(res, 503, { error: '正在准备这个分享', code: 'unavailable' })
      return
    }
    // Whoever has the link is no one the server knows: the kernel takes the share's key and nothing else.
    forward(req, res, `/p/${project.id}${url.pathname}${url.search}`, state.port, null)
  }

  /** Sends the file at `path` when the share page loads it; false when it does not. */
  async file(res: ServerResponse, path: string): Promise<boolean> {
    const { web } = this.#o
    return !!web && (await sharePageFile(web, path)) && sendWebFile(res, web, path)
  }
}
