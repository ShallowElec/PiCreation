import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, lstat, mkdtemp, open, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { equal } from '@picreation/core'
import { z } from 'zod'
import { BUNDLE_LIMIT } from '../bundle'
import type { Session } from '../session'
import type { Opened } from '../shared/film'
import { MEDIA_ID } from '../shared/mediaId'
import { inWords } from '../shared/reason'
import type { FilmSource } from '../shared/timeline'
import { peerMedia } from './document'
import type { Owner } from './sync'

const PREFIX = 'media:'
const CHUNK = 40 * 1024
const BATCH = 8
const FRAME_LIMIT = 64 * 1024
const asset = z.string().regex(MEDIA_ID)
const offset = z.int().min(0).max(BUNDLE_LIMIT)
const requestFrame = z.strictObject({ type: z.literal('request'), asset, offset })
const chunkFrame = z.strictObject({
  type: z.literal('chunk'),
  asset,
  offset,
  total: z.int().positive().max(BUNDLE_LIMIT),
  data: z.string().max(Math.ceil(CHUNK / 3) * 4),
  batch: z.boolean(),
  end: z.boolean(),
})
const ackFrame = z.strictObject({ type: z.literal('ack'), asset, offset })
const frame = z.discriminatedUnion('type', [requestFrame, chunkFrame, ackFrame])

type TransferStatus = { asset: string; done: number; total: number; state: 'loading' | 'ready' | 'failed'; error?: string }

interface OwnerTransfer {
  asset: string
  path: string
  total: number
  session: Session
  rev: number
  opened: Opened
  ack: number
  sent: number
}

interface MemberTransfer {
  asset: string
  directory: string
  file: string
  session: Session
  done: number
  confirmed: number
  total: number
  state: TransferStatus['state']
  error?: string
}

/** Files move only after an approved member explicitly asks for a timeline source. */
export class PeerFiles {
  readonly #owner?: Pick<Owner, 'current' | 'opened'>
  readonly #member?: () => Session
  readonly #out: string[] = []
  readonly #available = new Map<string, boolean>()
  #availableSession?: Session
  #ownerTransfer?: OwnerTransfer
  #memberTransfer?: MemberTransfer
  #closed = false

  constructor(options: { owner?: Pick<Owner, 'current' | 'opened'>; member?: () => Session }) {
    this.#owner = options.owner
    this.#member = options.member
  }

  get status(): TransferStatus | undefined {
    const transfer = this.#memberTransfer
    if (transfer)
      return {
        asset: transfer.asset,
        done: transfer.done,
        total: transfer.total,
        state: transfer.state,
        ...(transfer.error ? { error: transfer.error } : {}),
      }
    const owner = this.#ownerTransfer
    return owner && { asset: owner.asset, done: owner.ack, total: owner.total, state: 'loading' }
  }

  /** Returns only local, content-addressed media that has been checked for this member project. */
  async available(media: readonly FilmSource[]): Promise<string[]> {
    const session = this.#memberSession()
    if (this.#availableSession !== session) {
      this.#availableSession = session
      this.#available.clear()
    }
    const ids = [...new Set(media.map((source) => source.asset))]
    const available: string[] = []
    for (const id of ids) {
      let confirmed = this.#available.get(id)
      if (confirmed === undefined) {
        const path = session.project.assetPath(id)
        confirmed = path ? await this.#matchesAsset(path, id) : false
        this.#guardMemberSession(session)
        this.#available.set(id, confirmed)
      }
      if (confirmed) available.push(id)
    }
    return available
  }

  async request(id: string, media: readonly FilmSource[]): Promise<void> {
    const session = this.#memberSession()
    if (!MEDIA_ID.test(id) || !media.some((source) => source.asset === id)) throw new Error('媒体不在此项目中')
    let transfer = this.#memberTransfer
    if (!transfer || transfer.asset !== id || transfer.session !== session || transfer.state === 'failed') {
      await this.#discardMember()
      const directory = await mkdtemp(join(tmpdir(), 'picreation-peer-media-'))
      const file = join(directory, 'media')
      await writeFile(file, new Uint8Array(), { mode: 0o600 })
      transfer = { asset: id, directory, file, session, done: 0, confirmed: 0, total: 0, state: 'loading' }
      this.#memberTransfer = transfer
    } else {
      await truncate(transfer.file, transfer.confirmed)
      transfer.done = transfer.confirmed
      transfer.state = 'loading'
      delete transfer.error
    }
    this.#guardMember(transfer)
    this.#queue({ type: 'request', asset: id, offset: transfer.confirmed })
  }

  async receive(text: string): Promise<void> {
    if (!text.startsWith(PREFIX)) throw new Error('协作媒体数据无效')
    let value: z.infer<typeof frame>
    try {
      value = frame.parse(JSON.parse(text.slice(PREFIX.length)))
    } catch {
      await this.#failMember('协作媒体数据无效')
      throw new Error('协作媒体数据无效')
    }
    if (value.type === 'request') return this.#receiveRequest(value)
    if (value.type === 'ack') return this.#receiveAck(value)
    return this.#receiveChunk(value)
  }

  async poll(): Promise<string[]> {
    if (this.#closed) return []
    const owner = this.#ownerTransfer
    if (owner) {
      this.#guardOwner(owner)
      if (owner.sent === owner.ack) await this.#sendBatch(owner)
    }
    const member = this.#memberTransfer
    if (member && member.state === 'loading') this.#guardMember(member)
    return this.#out.splice(0, BATCH)
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#out.length = 0
    this.#ownerTransfer = undefined
    await this.#discardMember()
  }

  async #receiveRequest(value: z.infer<typeof requestFrame>) {
    const session = this.#ownerSession()
    const opened = this.#owner!.opened()
    const rev = session.bus.rev
    if (!peerMedia(session, opened).some((source) => source.asset === value.asset)) throw new Error('媒体未获批准')
    const path = session.project.assetPath(value.asset)
    if (!path) throw new Error('媒体不存在')
    const facts = await lstat(path)
    if (!facts.isFile() || facts.size < 1 || facts.size > BUNDLE_LIMIT) throw new Error('媒体无法传输')
    this.#guardOwnerSession(session)
    if (value.offset > facts.size) throw new Error('媒体续传位置无效')
    this.#ownerTransfer = { asset: value.asset, path, total: facts.size, session, rev, opened, ack: value.offset, sent: value.offset }
  }

  async #receiveAck(value: z.infer<typeof ackFrame>) {
    const transfer = this.#ownerTransfer
    if (!transfer || value.asset !== transfer.asset) throw new Error('协作媒体状态不符')
    this.#guardOwnerSession(transfer.session)
    if (value.offset < transfer.ack || value.offset > transfer.sent || value.offset > transfer.total) throw new Error('媒体确认位置无效')
    transfer.ack = value.offset
    if (transfer.ack === transfer.total) this.#ownerTransfer = undefined
  }

  async #receiveChunk(value: z.infer<typeof chunkFrame>) {
    const transfer = this.#memberTransfer
    if (!transfer || value.asset !== transfer.asset || transfer.state !== 'loading') throw new Error('协作媒体状态不符')
    try {
      this.#guardMember(transfer)
      if (
        value.total > BUNDLE_LIMIT ||
        value.offset !== transfer.done ||
        value.offset + Buffer.byteLength(value.data, 'base64') > value.total
      )
        throw new Error('媒体数据不连续')
      if (transfer.total && transfer.total !== value.total) throw new Error('媒体大小不符')
      const bytes = Buffer.from(value.data, 'base64')
      if (!bytes.length || bytes.length > CHUNK || value.offset + bytes.length > value.total) throw new Error('媒体数据无效')
      transfer.total = value.total
      await appendFile(transfer.file, bytes, { mode: 0o600 })
      this.#guardMember(transfer)
      transfer.done += bytes.length
      if (value.batch) {
        transfer.confirmed = transfer.done
        this.#queue({ type: 'ack', asset: transfer.asset, offset: transfer.confirmed })
      }
      if (value.end) {
        if (!value.batch || transfer.done !== transfer.total) throw new Error('媒体结束位置无效')
        await this.#commit(transfer)
      }
    } catch (error) {
      await this.#failMember(inWords(error) ?? '媒体下载失败')
      throw error
    }
  }

  async #sendBatch(transfer: OwnerTransfer) {
    const total = Math.min(CHUNK * BATCH, transfer.total - transfer.ack)
    if (!total) return
    let at = transfer.ack
    const end = transfer.ack + total
    const handle = await open(transfer.path)
    try {
      while (at < end) {
        const next = Math.min(at + CHUNK, end)
        const data = Buffer.allocUnsafe(next - at)
        const result = await handle.read(data, 0, data.length, at)
        if (result.bytesRead !== data.length) throw new Error('媒体已更改')
        this.#guardOwnerSession(transfer.session)
        this.#queue({
          type: 'chunk',
          asset: transfer.asset,
          offset: at,
          total: transfer.total,
          data: data.toString('base64'),
          batch: next === end,
          end: next === transfer.total,
        })
        at = next
      }
    } finally {
      await handle.close()
    }
    this.#guardOwner(transfer)
    transfer.sent = end
  }

  async #commit(transfer: MemberTransfer) {
    this.#guardMember(transfer)
    const checksum = createHash('sha256')
    for await (const piece of createReadStream(transfer.file)) checksum.update(piece as Buffer)
    if (checksum.digest('hex') !== transfer.asset.slice(0, 64)) throw new Error('媒体校验失败')
    this.#guardMember(transfer)
    const stored = await transfer.session.project.putFile(transfer.file)
    this.#guardMember(transfer)
    if (stored !== transfer.asset) throw new Error('媒体格式不符')
    if (this.#availableSession === transfer.session) this.#available.set(transfer.asset, true)
    transfer.state = 'ready'
  }

  async #matchesAsset(path: string, asset: string): Promise<boolean> {
    try {
      const facts = await lstat(path)
      if (!facts.isFile() || facts.size < 1 || facts.size > BUNDLE_LIMIT) return false
      const checksum = createHash('sha256')
      for await (const piece of createReadStream(path)) checksum.update(piece as Buffer)
      return checksum.digest('hex') === asset.slice(0, 64)
    } catch {
      return false
    }
  }

  #queue(value: unknown) {
    const text = PREFIX + JSON.stringify(value)
    if (Buffer.byteLength(text) >= FRAME_LIMIT) throw new Error('协作媒体帧过大')
    this.#out.push(text)
  }

  #ownerSession() {
    if (this.#closed || !this.#owner) throw new Error('协作已暂停')
    return this.#owner.current()
  }

  #memberSession() {
    if (this.#closed || !this.#member) throw new Error('协作已暂停')
    return this.#member()
  }

  #guardMemberSession(session: Session) {
    if (this.#memberSession() !== session) throw new Error('项目已切换')
  }

  #guardOwner(transfer: OwnerTransfer) {
    const { session, asset } = transfer
    this.#guardOwnerSession(session)
    // A page can switch cuts without writing a revision, even while a batch is being read.
    const opened = this.#owner!.opened()
    if (transfer.rev === session.bus.rev && equal(transfer.opened, opened)) return
    if (!peerMedia(session, opened).some((source) => source.asset === asset)) {
      this.#ownerTransfer = undefined
      this.#out.length = 0
      throw new Error('媒体未获批准')
    }
    transfer.rev = session.bus.rev
    transfer.opened = opened
  }

  #guardOwnerSession(session: Session) {
    if (this.#ownerSession() !== session) throw new Error('项目已切换')
  }

  #guardMember(transfer: MemberTransfer) {
    this.#guardMemberSession(transfer.session)
  }

  async #failMember(error: string) {
    const transfer = this.#memberTransfer
    if (transfer && transfer.state !== 'ready') {
      transfer.state = 'failed'
      transfer.error = error
      await rm(transfer.directory, { recursive: true, force: true })
    }
  }

  async #discardMember() {
    const transfer = this.#memberTransfer
    this.#memberTransfer = undefined
    if (transfer) await rm(transfer.directory, { recursive: true, force: true })
  }
}
