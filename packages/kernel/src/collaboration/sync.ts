import { randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { z } from 'zod'
import type { Vault } from '../secrets'
import type { Session } from '../session'
import { peerDocument, type PeerDocument, type PeerDraft, type PeerPermission } from '../shared/calls/collaboration'
import type { Opened } from '../shared/film'
import { canonical, type CollaborationClient } from './client'
import { editType, hash, snapshot, writeItem } from './document'
import { PeerFiles } from './peerMedia'

const checksum = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().min(1).max(512)
const count = z.int().positive()
const receipt = z.strictObject({
  id: z.uuid(),
  sequence: count,
  digest: checksum,
  key: id,
  before: checksum,
  after: checksum,
  status: z.enum(['pending', 'committed', 'rejected']),
})
const local = z.strictObject({
  key: id,
  value: z.string().max(100000),
  before: checksum,
  sent: z.uuid().optional(),
  conflict: z.boolean().optional(),
})
const change = z.strictObject({
  key: id,
  value: z.string().max(100000),
  before: checksum,
  project: z.uuid(),
  document: z.uuid(),
  rev: z.int().nonnegative(),
})
const operation = z.strictObject({
  edit: change,
  claim: z.strictObject({
    signature: z.string().max(256),
    payload: z.strictObject({
      version: z.literal(1),
      serviceId: z.uuid(),
      room: z.uuid(),
      generation: count,
      sender: id,
      recipient: id,
      sequence: count,
      operationId: z.uuid(),
      digest: checksum,
      type: z.enum(['text.set', 'shot.set', 'node.move', 'cut.set']),
    }),
  }),
})
const transfer = z.strictObject({ doc: peerDocument, last: receipt.optional() })
const packet = z.strictObject({ offset: z.int().nonnegative(), end: z.boolean(), part: z.string().max(16384) })
const LIMIT = 2 * 1024 * 1024
type Stored = z.infer<typeof local>
type Receipt = z.infer<typeof receipt>

export interface LinkKeys {
  serviceId: string
  room: string
  generation: number
  permission: PeerPermission
  self: string
  peer: string
}

export interface Owner {
  project: string
  current: () => Session
  /** What is open at the owner's page, which is what the member sees of a series. */
  opened: () => Opened
}

function read<T>(vault: Vault, key: string, schema: z.ZodType<T>) {
  const saved = vault.read().edits?.[key]
  return saved ? schema.parse(JSON.parse(saved)) : undefined
}

function save(vault: Vault, key: string, value?: Stored | Receipt) {
  return vault.change((data) => {
    const edits = { ...data.edits }
    if (value) edits[key] = JSON.stringify(value)
    else delete edits[key]
    if (Object.keys(edits).length > 256 || Buffer.byteLength(JSON.stringify(edits)) > 4 * LIMIT) throw new Error('本地协作记录已满')
    return { ...data, edits }
  })
}

function visibleDraft(draft: Stored): PeerDraft {
  return { key: draft.key, value: draft.value, status: draft.conflict ? 'conflict' : draft.sent ? 'sent' : 'draft' }
}

/** Old storage keys name neither the project nor the peer in clear. Recover the words locally, never by guessing a match. */
export function savedDrafts(vault: Vault) {
  const drafts: PeerDraft[] = []
  let unreadable = false
  for (const raw of Object.values(vault.read().edits ?? {})) {
    let entry: unknown
    try {
      entry = JSON.parse(raw)
    } catch {
      // Parsing errors can quote private text. A damaged entry must not hide the others.
      unreadable = true
      continue
    }
    const draft = local.safeParse(entry)
    if (draft.success) drafts.push(visibleDraft(draft.data))
    else if (!receipt.safeParse(entry).success) unreadable = true
  }
  return { drafts, unreadable }
}

/** One authenticated, ordered data channel. Never replay an unacknowledged edit on reconnect. */
export class PeerSync {
  readonly #vault: Vault
  readonly #client: CollaborationClient
  readonly #keys: LinkKeys
  readonly #owner?: Owner
  #document?: PeerDocument
  #last?: Receipt
  #dirty = true
  #sentRev = -1
  #sentOpened?: Opened
  #buffer = ''
  readonly #out: string[] = []
  readonly #files: PeerFiles
  constructor(vault: Vault, client: CollaborationClient, keys: LinkKeys, owner?: Owner, member?: () => Session) {
    this.#files = new PeerFiles({ ...(owner ? { owner } : {}), ...(member ? { member } : {}) })
    this.#vault = vault
    this.#client = client
    this.#keys = keys
    this.#owner = owner
  }

  #key(project: string) {
    return hash([project, this.#keys.peer, this.#owner ? 'receipt' : 'draft'].join('\n'))
  }
  #queue(value: unknown) {
    const data = Buffer.from(JSON.stringify(value)).toString('base64')
    if (data.length > LIMIT) throw new Error('协作内容过大')
    for (let offset = 0; offset < data.length; offset += 16384) {
      const part = data.slice(offset, offset + 16384)
      this.#out.push(JSON.stringify({ offset, part, end: offset + part.length === data.length }))
    }
  }
  /** Keep a poll below RTC's backpressure threshold. Coalesce intermediate views. */
  async poll() {
    const owner = this.#owner
    const opened = owner?.opened()
    const changed = () => this.#sentRev !== owner?.current().bus.rev || !equal(this.#sentOpened, opened)
    if (owner && opened && !this.#out.length && (this.#dirty || changed())) {
      const doc = snapshot(owner.current(), owner.project, opened)
      const key = this.#key(owner.project)
      let last = read(this.#vault, key, receipt)
      if (last?.status === 'pending') {
        const target = doc.items.find((item) => item.key === last?.key)
        await owner.current().written(doc.rev)
        const applied = target && !target.closed && hash(target.value) === last.after
        last = { ...last, status: applied ? 'committed' : 'rejected' }
        await save(this.#vault, key, last)
      }
      this.#queue({ doc, last })
      this.#sentRev = doc.rev
      this.#sentOpened = opened
      this.#dirty = false
    }
    const document = this.#document
    const draft = document ? read(this.#vault, this.#key(document.project), local) : undefined
    const availableMedia = document && !this.#owner ? await this.#files.available(document.media ?? []) : undefined
    return {
      outgoing: [...this.#out.splice(0, 6), ...(await this.#files.poll())],
      document,
      draft: draft && visibleDraft(draft),
      transfer: this.#files.status,
      availableMedia,
    }
  }

  async requestMedia(asset: string) {
    if (this.#owner || !this.#document) throw new Error('未连接到项目')
    await this.#files.request(asset, this.#document.media ?? [])
  }

  close() {
    return this.#files.close()
  }

  async receive(text: string) {
    if (text.startsWith('media:')) return this.#files.receive(text)
    const { offset, end, part } = packet.parse(JSON.parse(text))
    if (!part || offset !== this.#buffer.length || offset + part.length > LIMIT) throw new Error('协作数据不完整')
    this.#buffer += part
    if (!end) return
    const value: unknown = JSON.parse(Buffer.from(this.#buffer, 'base64').toString('utf8'))
    this.#buffer = ''
    if (this.#owner) {
      if (this.#keys.permission !== 'edit') throw new Error('仅查看')
      await this.#apply(this.#owner, operation.parse(value))
      this.#dirty = true
      return
    }
    const { doc, last } = transfer.parse(value)
    const prev = this.#document
    if (prev && (doc.project !== prev.project || doc.document !== prev.document || doc.rev < prev.rev)) throw new Error('项目已更改')
    const key = this.#key(doc.project)
    const draft = read(this.#vault, key, local)
    if (draft) {
      const target = doc.items.find((item) => item.key === draft.key)
      if (
        draft.sent &&
        last?.id === draft.sent &&
        last.status === 'committed' &&
        last.key === draft.key &&
        last.after === hash(draft.value)
      ) {
        await save(this.#vault, key)
      } else if (!target || target.closed || hash(target.value) !== draft.before || (draft.sent && (!prev || last?.id === draft.sent))) {
        await save(this.#vault, key, { ...draft, conflict: true })
      }
    }
    this.#document = doc
    this.#last = last
  }

  async #apply(owner: Owner, { edit, claim }: z.infer<typeof operation>) {
    const { serviceId, room, generation, self, peer } = this.#keys
    const proof = claim.payload
    if (
      proof.serviceId !== serviceId ||
      proof.room !== room ||
      proof.generation !== generation ||
      proof.sender !== peer ||
      proof.recipient !== self ||
      edit.project !== owner.project ||
      proof.digest !== hash(canonical(edit))
    )
      throw new Error('协作身份不符')
    this.#client.verifyOperation(claim, peer)
    const key = this.#key(owner.project)
    const last = read(this.#vault, key, receipt)
    if (last?.id === proof.operationId && last.digest === proof.digest && last.sequence === proof.sequence) return
    if (last?.id === proof.operationId || last?.status === 'pending' || proof.sequence !== (last?.sequence ?? 0) + 1)
      throw new Error('协作版本不符')
    const entry: Receipt = {
      id: proof.operationId,
      digest: proof.digest,
      key: edit.key,
      sequence: proof.sequence,
      before: edit.before,
      after: hash(edit.value),
      status: 'pending',
    }
    await save(this.#vault, key, entry)
    // The host may have changed project, revoked this device or edited the text while its journal was being saved.
    const session = owner.current()
    const opened = owner.opened()
    const doc = snapshot(session, owner.project, opened)
    const item = doc.items.find((item) => item.key === edit.key)
    if (
      doc.document !== edit.document ||
      doc.rev !== edit.rev ||
      !item ||
      item.closed ||
      editType(item.kind) !== proof.type ||
      hash(item.value) !== edit.before
    ) {
      await save(this.#vault, key, { ...entry, status: 'rejected' })
      return
    }
    await writeItem(session, peer, item, edit.value, opened)
    await save(this.#vault, key, { ...entry, status: 'committed' })
  }

  async draft(key: string, value: string) {
    const doc = this.#document
    if (!doc || this.#keys.permission !== 'edit') throw new Error('仅查看')
    const target = doc.items.find((item) => item.key === key)
    if (!target) throw new Error('内容已删除')
    if (target.closed) throw new Error(`无法读取${target.name}`)
    const storage = this.#key(doc.project)
    const old = read(this.#vault, storage, local)
    if (old && (old.key !== key || (old.sent && !old.conflict))) throw new Error('请先处理上一项修改')
    await save(this.#vault, storage, { key, value, before: old?.before ?? hash(target.value), conflict: old?.conflict })
  }

  async discard() {
    if (this.#document) await save(this.#vault, this.#key(this.#document.project))
  }

  async submit(overwrite: boolean, revision: number) {
    const doc = this.#document
    const { serviceId, room, generation, self, peer, permission } = this.#keys
    if (!doc || permission !== 'edit') throw new Error('仅查看')
    if (doc.rev !== revision) throw new Error('项目已更新，请重新核对')
    const key = this.#key(doc.project)
    const draft = read(this.#vault, key, local)
    const item = doc.items.find((i) => i.key === draft?.key)
    if (!draft || !item) throw new Error('找不到修改的内容')
    if (item.closed) throw new Error(`无法读取${item.name}`)
    if ((draft.sent && !draft.conflict) || this.#out.length) throw new Error('正在同步')
    if ((draft.conflict || draft.before !== hash(item.value)) && !overwrite) throw new Error('请先核对项目版本')
    let value = draft.value
    if (item.kind === 'position') {
      const parts = value.split(',')
      if (parts.length !== 2 || parts.some((v) => !v.trim() || !Number.isFinite(Number(v)) || Math.abs(Number(v)) > 1e7))
        throw new Error('坐标无效')
      value = parts.map(Number).join(',')
    }
    if (value === item.value) return this.discard()
    const edit = { key: item.key, value, before: hash(item.value), project: doc.project, document: doc.document, rev: doc.rev }
    const sent = randomUUID()
    const claim = this.#client.signOperation({
      version: 1,
      serviceId,
      room,
      generation,
      sender: self,
      recipient: peer,
      sequence: (this.#last?.sequence ?? 0) + 1,
      operationId: sent,
      type: editType(item.kind),
      digest: hash(canonical(edit)),
    })
    await save(this.#vault, key, { key: item.key, value, before: edit.before, sent })
    this.#queue({ edit, claim })
  }
}
