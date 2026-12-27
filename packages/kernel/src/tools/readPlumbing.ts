/** Only these calls may be read outside the action catalogue. A call needing just `view` can still execute commands. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ADMIN_CALLS } from '../shared/admin'
import { CALLS } from '../shared/api'
import type { Needs, Scope } from '../shared/auth'
import type { CatalogueEntry } from '../shared/catalogue'
import { GATEWAY_CALLS } from '../shared/gateway'
import { KernelError, type CallTable } from '../shared/rpc'
import type { ToolContext } from './registry'

const tables = { call: CALLS, gateway: GATEWAY_CALLS, admin: ADMIN_CALLS }
type Source = keyof typeof tables

// No worker protocol, handshakes, one-use uploads, draft changes or commands. The owner's page speaks to the worker.
const allowed: { [S in Source]: readonly (keyof (typeof tables)[S])[] } = {
  call: [
    'session',
    'agentModesHere',
    'agentState',
    'projectMedia',
    'pictureInfo',
    'unusedFiles',
    'colabPreview',
    'peerSettings',
    'check',
    'checkNew',
    'checkSteps',
    'libraryDisk',
    'listFolder',
    'folderRoots',
    'checkFilm',
    'filmHasSound',
    'firstRun',
    'starterSize',
    'machineParse',
    'machineJobs',
    'openMaterials',
    'countSavedSearches',
    'projectModels',
    'projectsIn',
    'installs',
    'siteRules',
    'siteStep',
  ],
  gateway: ['me', 'members.deletePreview', 'server.disk', 'server.settings'],
  admin: ['tokens.list', 'remote.get', 'lanShare.get'],
}

/** The same check on both sides of the gateway. Synthetic reads are never RPC methods. */
export function isReadPlumbing(source: string, id: string): boolean {
  return Object.hasOwn(allowed, source) && (allowed[source as Source] as readonly string[]).includes(id)
}

export const selection = {
  path: z.union([z.string(), z.array(z.union([z.string(), z.int().nonnegative()]))]).optional(),
  offset: z.int().nonnegative().optional(),
  limit: z.int().positive().optional(),
  chunk: z.int().nonnegative().optional(),
  cursor: z.string().min(1).optional(),
  rev: z.int().nonnegative().optional(),
}
export const storedRead = z.strictObject({ handle: z.string().min(1).optional(), ...selection })
export const batchRead = z.strictObject({ handle: z.string().min(1), chunk: selection.chunk })

let reads: Map<string, CatalogueEntry> | undefined

/** `find_action` can describe a read by id, but `do_actions` never sees these entries. */
export function readPlumbing(): ReadonlyMap<string, CatalogueEntry> {
  if (reads) return reads
  const list = new Map<string, CatalogueEntry>()
  const add = (source: Source, id: string, scope: Needs, schema: z.ZodType, note: string) => {
    list.set(id, {
      id,
      source,
      scope,
      args: z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }),
      title: id,
      note,
      at: 'agent',
      shows: 'agent',
      risks: [],
      undo: 'look',
      keys: [],
      menus: [],
      synonyms: [],
    })
  }
  add('call', 'document', 'view', storedRead, 'Read nodes and edges, a card handle, or a stored record id. Paths start at that record.')
  add('call', 'settings', 'own', storedRead, 'Read preferences, settings, runsOn, plugins, app or net, or a setting.* handle.')
  add(
    'call',
    'batch',
    'view',
    batchRead,
    'Read saved do_actions answers by handle. Join chunks as JSON, following nextChunk without rerunning.',
  )
  for (const source of Object.keys(allowed) as Source[]) {
    const calls: CallTable = tables[source]
    for (const id of allowed[source]) {
      const { scope, args, said } = calls[id]!
      if (!('plumbing' in said)) throw new Error(`${id} is an action: remove it from the list of read-only plumbing`)
      add(source, id, scope, id === 'filmHasSound' ? z.tuple([z.string().min(1), z.literal(false).optional()]) : args, said.plumbing)
    }
  }
  reads = list
  return list
}

interface Snapshot {
  actor: ToolContext['actor']
  account?: string
  principal?: string
  scopes?: Scope[]
  kind: string
  json: string
}

interface Pages {
  size: number
  entries: Map<string, Snapshot>
}

// Bound both the number and combined size of older snapshots. A larger answer can occupy the window alone:
// an action may already have run, and no part of its result can be recovered by asking for less.
const MAX_SNAPSHOTS = 32
const MAX_CHARS = 8 * 2 ** 20
const pages = new WeakMap<ToolContext['session'], Pages>()

/** Only the redacted JSON is kept, never the live object, input arguments or caller credentials. */
export function storeSnapshot(ctx: ToolContext, kind: string, json: string): string {
  const { session, principal, actor } = ctx
  let cache = pages.get(session)
  if (!cache) pages.set(session, (cache = { size: 0, entries: new Map() }))
  for (const [handle, older] of cache.entries) {
    if (cache.entries.size < MAX_SNAPSHOTS && cache.size + json.length <= MAX_CHARS) break
    cache.entries.delete(handle)
    cache.size -= older.json.length
  }
  const handle = randomUUID()
  cache.entries.set(handle, {
    actor,
    account: principal?.account ?? ctx.account,
    principal: principal?.id,
    scopes: principal?.scopes.slice(),
    kind,
    json,
  })
  cache.size += json.length
  return handle
}

export function loadSnapshot(ctx: ToolContext, kind: string, handle: string): string {
  const saved = pages.get(ctx.session)?.entries.get(handle)
  const { principal } = ctx
  if (
    !saved ||
    saved.kind !== kind ||
    saved.actor !== ctx.actor ||
    saved.account !== (principal?.account ?? ctx.account) ||
    saved.principal !== principal?.id ||
    saved.scopes?.some((scope) => !principal?.scopes.includes(scope))
  )
    throw new KernelError(
      'not-found',
      kind === 'batch'
        ? 'No such saved batch here. Check the handle, caller and open project. Do not rerun completed actions.'
        : 'No such saved page here. Start this read again without a cursor.',
    )
  return saved.json
}

/** A single record can exceed the tool's text limit. Allow for escaping the chunk itself inside another JSON string. */
export function chunkOf(text: string, start: number, room: number) {
  if (start >= text.length) throw new KernelError('invalid', 'Chunk past the end. Read again from chunk 0.')
  if (start && text.codePointAt(start - 1)! > 0xffff)
    throw new KernelError('invalid', 'Chunk splits a character. Use nextChunk from the preceding page.')
  let end = Math.min(start + room, text.length)
  while (end > start && JSON.stringify(text.slice(start, end)).length > room) end = start + Math.floor((end - start) / 2)
  if (text.codePointAt(end - 1)! > 0xffff) end--
  if (end <= start) throw new KernelError('invalid', 'No room for this chunk. Request this read on its own.')
  return { chunk: text.slice(start, end), ...(end < text.length && { nextChunk: end }) }
}

export function readBatchPage(ctx: ToolContext, args: unknown, options: z.infer<typeof storedRead>, room: number): string {
  const parsed = batchRead.safeParse(args)
  if (!parsed.success || Object.keys(options).some((key) => key !== 'chunk'))
    throw new KernelError('invalid', 'Use batch with args: {handle} from do_actions, and chunk: nextChunk for the next page.')
  const { handle, chunk } = parsed.data
  const text = loadSnapshot(ctx, 'batch', handle)
  return JSON.stringify({ id: 'batch', ...chunkOf(text, options.chunk ?? chunk ?? 0, room - 64) })
}
