/**
 * Getting a model of the library onto a remote machine. The machine downloads it itself, from the address it came from,
 * through its own queue, so the mirror rules, the network and the SHA-256 check are the machine's; only a file with no
 * address to download from is sent from this machine, once the person agreed to its size and time, as uploads from a
 * home connection are slow. A site's login goes to a machine only once the person agreed for that machine and site.
 */
import { basename, extname, relative, sep } from 'node:path'
import type { DownloadRequest } from '@picreation/plugin-api'
import { RunFailure } from '../runs'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { RESERVE } from '../shared/calls/machines'
import type { Account } from '../shared/calls/worker'
import { sourceOf, type LibraryEntry } from '../shared/models'
import { KernelError } from '../shared/rpc'
import { sizeText } from '../shared/size'
import type { Machine } from './machine'

/**
 * How long getting a model onto a machine waits for the machine to connect, as it does when nothing kept it connected:
 * past this, the person hears why rather than waiting on a machine that does not answer.
 */
const CONNECT_MS = 60_000

/** A time in words, in its largest unit: 40 秒, 12 分钟, 2.5 小时. */
const timeText = (seconds: number) =>
  seconds < 60
    ? `${Math.max(1, Math.round(seconds))} 秒`
    : seconds < 3600
      ? `${Math.round(seconds / 60)} 分钟`
      : `${(seconds / 3600).toFixed(1)} 小时`

/**
 * Why `machine` cannot run `model`, which it does not hold, with the fix that has it download the model there when
 * the library knows where from (`entry`): 「连接并下载」 while the machine is not connected.
 */
export function lacking(machine: { id: string; name: string; connected: boolean }, model: string, entry: LibraryEntry | undefined): Error {
  const message = `「${machine.name}」上没有模型「${entry?.card.name ?? model}」`
  if (!entry || sourceOf(entry) === undefined) return new Error(message)
  const label = machine.connected ? `在 ${machine.name} 上下载（${sizeText(entry.size)}）` : '连接并下载'
  return new RunFailure(message, {
    fixes: [{ label, action: { kind: 'machineDownload', machine: machine.id, model: entry.id, size: entry.size } }],
  })
}

/** A site's login as a download from it signs in: the site's name, and the headers sent to the download's origin. */
interface SiteLogin {
  site: string
  headers: Record<string, string>
}

/** Approval of one transfer, not a standing grant to send credentials for later downloads. */
export interface ModelTransfer {
  model: string
  signal: AbortSignal
  connect(machine: Machine): void
}

function reach(machine: Machine, model: string, transfer?: ModelTransfer) {
  const timeout = AbortSignal.timeout(CONNECT_MS)
  if (!transfer) return machine.reach(timeout)
  if (model !== transfer.model) throw new KernelError('conflict', '模型已更改，请重试')
  return machine.reach(AbortSignal.any([timeout, transfer.signal]), transfer.connect)
}
export interface MachineModelsDeps {
  /** The machine `id`, refused while machines are off or when there is none. */
  machine(id: string): Machine
  /** The library's models, those only machines hold among them. */
  models(): LibraryEntry[]
  /** The app's own models folder here, whose layout a model of it keeps in the machine's. */
  dir(): string
  /** The login `account` saved for site `site` (a rule's id), for a download of `url` on its hosts; null without one. */
  login(site: string, url: string, account: string): Promise<SiteLogin | null>
  ask(request: AskRequest): Promise<AskAnswer>
}

/**
 * Where model `m` goes in a machine's models folder, relative to it: where it is in the models folder here, else under
 * its own file's name, or its address's, with the extension of its format.
 */
function fileOf(m: LibraryEntry, dir: string): string {
  if (m.path !== undefined && m.path.startsWith(dir + sep)) return relative(dir, m.path).split(sep).join('/')
  const named = basename(m.path ?? URL.parse(m.source.url ?? '')?.pathname ?? '')
  const name = named.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '') || 'model'
  return `downloads/${extname(name) ? name : `${name}.${m.format}`}`
}

/** What a machine's library is told of a model it gets from here: what this library knows of it. */
const toldOf = (m: LibraryEntry) => ({ kind: m.kind, ...(m.architecture ? { architecture: m.architecture } : {}), card: m.card })

export class MachineModels {
  readonly #d: MachineModelsDeps

  constructor(deps: MachineModelsDeps) {
    this.#d = deps
  }

  #model(id: string): LibraryEntry {
    const model = this.#d.models().find((m) => m.id === id)
    if (!model) throw new KernelError('not-found', '模型库中没有这个模型')
    return model
  }

  /**
   * Has `machine` download model `id` from where it came from, connecting to the machine first if need be, and answers
   * the download's id; null when the machine holds the model already. It is `account`'s, whose page asked and whom a
   * question on the way goes to.
   */
  async download(machine: string, id: string, account: Account, transfer?: ModelTransfer): Promise<string | null> {
    const on = this.#d.machine(machine)
    const model = this.#model(id)
    if (model.machines?.[machine]?.present) return null
    const url = sourceOf(model)
    if (url === undefined)
      throw new KernelError(
        'refused',
        model.format === 'folder' ? '模型文件夹不能下载到远程机器' : `「${model.card.name}」没有记下下载地址，请从这台电脑上传`,
      )
    const worker = await reach(on, id, transfer)
    await this.#fits(on, model)
    transfer?.signal.throwIfAborted()
    const headers = await this.#login(on, model, url, account.id, transfer)
    transfer?.signal.throwIfAborted()
    const { site, page, siteId, ref, version } = model.source
    const request: DownloadRequest = {
      urls: [url],
      file: fileOf(model, this.#d.dir()),
      into: 'models',
      name: model.card.name,
      size: model.size,
      ...(model.sha256 ? { sha256: model.sha256 } : {}),
      ...(headers ? { headers: { [new URL(url).origin]: headers } } : {}),
      model: {
        ...toldOf(model),
        ...(site ? { site } : {}),
        ...(page ? { page } : {}),
        ...(siteId ? { siteId } : {}),
        ...(ref ? { ref } : {}),
        ...(version ? { version } : {}),
      },
    }
    return on.startDownload(worker, request, account)
  }

  /**
   * Starts sending model `id`, a file here with no address to download it from, into `machine`'s library, once the
   * person agreed to its size and the time it is expected to take, as measured from what went there before; answers the
   * upload's id, which the downloads list shows it by. Null when the machine holds the model already. The question
   * goes to `account`, whose page asked.
   */
  async upload(machine: string, id: string, account: string, transfer?: ModelTransfer): Promise<string | null> {
    const on = this.#d.machine(machine)
    const model = this.#model(id)
    if (model.machines?.[machine]?.present) return null
    if (sourceOf(model) !== undefined) throw new KernelError('refused', `「${model.card.name}」可以由远程机器自己下载，不用上传`)
    if (model.format === 'folder') throw new KernelError('refused', '模型文件夹不能上传到远程机器')
    if (model.path === undefined || model.sha256 === undefined)
      throw new KernelError('refused', `这台电脑上没有「${model.card.name}」的文件，或校验值还在计算`)
    await reach(on, id, transfer)
    // Asked again while it goes, it is the same upload, not a second one beside it.
    const running = on.uploading(model.sha256)
    if (running !== undefined) return running
    await this.#fits(on, model)
    if (transfer) transfer.signal.throwIfAborted()
    else {
      const speed = on.uploadSpeed
      const answer = await this.#d.ask({
        title: `把「${model.card.name}」上传到 ${on.name}？`,
        message: `${sizeText(model.size)}，${speed ? `预计 ${timeText(model.size / speed)}` : '预计用时未知'}。`,
        accept: '上传',
        origin: { kind: 'machine', label: on.name },
        scope: 'admin',
        account,
      })
      if (answer.action !== 'accept') throw new KernelError('refused', '没有上传')
    }
    const { sha256, path, size, kind, card } = model
    const file = fileOf(model, this.#d.dir())
    return on.upload({ sha256, file: path, size, name: card.name, kind }, (worker) =>
      worker.call('libraryFromStore', [sha256, file, toldOf(model)]),
    )
  }

  /** Refused, saying how much is missing, when `model` does not fit the disk of the machine's models with its reserve. */
  async #fits(on: Machine, model: LibraryEntry): Promise<void> {
    const { free } = await on.call<{ free: number }>('libraryDisk', [])
    const left = free - RESERVE
    if (model.size > left)
      throw new KernelError(
        'refused',
        `「${on.name}」的磁盘空间不够：「${model.card.name}」要 ${sizeText(model.size)}，留出 ${sizeText(RESERVE)} 后只剩 ${sizeText(Math.max(0, left))}`,
      )
  }

  /**
   * The headers model `model`'s site signs a download of `url` in with, when the person agrees to send them to the
   * machine, or agreed before; none when they said no, which the download then goes without, failing as it would.
   */
  async #login(
    on: Machine,
    model: LibraryEntry,
    url: string,
    account: string,
    transfer?: ModelTransfer,
  ): Promise<Record<string, string> | undefined> {
    const site = model.source.siteId
    const login = site === undefined ? null : await this.#d.login(site, url, account)
    if (site === undefined || !login) return undefined
    const agreed = on.login(site)
    if (agreed !== undefined) return agreed ? login.headers : undefined
    if (transfer) return login.headers
    const answer = await this.#d.ask({
      title: `把 ${login.site} 的登录凭据发给 ${on.name}？`,
      message: `远程机器下载需要登录的模型时要用它。不发就不登录下载，这类模型会下载失败。这台机器会记住这次的选择。`,
      accept: '发送',
      decline: '不发送',
      origin: { kind: 'machine', label: on.name },
      scope: 'admin',
      account,
    })
    // Only an answer is kept: a question nobody saw is asked again next time.
    if (answer.action === 'accept' || answer.action === 'decline') on.rememberLogin(site, answer.action === 'accept')
    return answer.action === 'accept' ? login.headers : undefined
  }
}
