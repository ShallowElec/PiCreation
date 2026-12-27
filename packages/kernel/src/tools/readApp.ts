/** Read the same state as the caller's page, and only the stored document directly from the open project. */
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { isSecret } from '../activityChanges'
import { withoutSecrets } from '../said'
import type { Session } from '../shared/api'
import type { CatalogueEntry } from '../shared/catalogue'
import { MESH_ID } from '../shared/mediaId'
import { inWords, UNKNOWN } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { actions } from './actionIndex'
import { MAX_TEXT } from './dispatcher'
import type { Invoke } from './general'
import { chunkOf, isReadPlumbing, loadSnapshot, readBatchPage, readPlumbing, selection, storedRead, storeSnapshot } from './readPlumbing'
import type { ToolContext, ToolRegistry } from './registry'

/** A look can still send data, install a component or cost money. Page gestures and worker calls go through do_actions. */
export function isRead({ source, undo, risks }: CatalogueEntry): boolean {
  return (source === 'call' || source === 'gateway' || source === 'admin') && undo === 'look' && !risks.length
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** The few cases where `key` really means an identifier, or a credential declaration, not its value. */
function hidden(id: string, parent: Record<string, unknown>, key: string): boolean {
  const value = parent[key]
  if (typeof value === 'boolean' || value === null || value === undefined) return false
  if (key === 'invite' || key === 'last4' || key === 'lastFour') return true
  if (key === 'mesh' && typeof value === 'string' && MESH_ID.test(value)) return true
  if (key === 'code' && ['pair.start', 'devices.pairStart', 'members.reinvite', 'peerAccept', 'peerHost'].includes(id)) return true
  if (key === 'path' && id === 'members.reinvite') return true
  if (key === 'login' && id === 'agentState') return true
  if (key === 'value' || key === 'default') {
    if (parent.type === 'secret') return true
    return [parent.key, parent.name, parent.header, parent.field].some((name) => typeof name === 'string' && isSecret(name))
  }
  if (key === 'credentials' && Array.isArray(value) && value.every((c) => record(c) && typeof c.saved === 'boolean')) return false
  if (key === 'key') {
    if (id === 'listProjects' || ((id === 'readMaterials' || id === 'queryMaterials') && 'node' in parent)) return false
    if (id === 'session' || id === 'settings') {
      if ('type' in parent && ('plugin' in parent || typeof parent.saved === 'boolean')) return false
      if ('plugin' in parent && record(value) && 'state' in value) return false
    }
  }
  if (key === 'keys' && 'wheel' in parent && (id === 'session' || id === 'settings')) return false
  // A site's public rule names the plugin and declaration used for sign-in, never a token string.
  if (id === 'siteRules') {
    if (key === 'token' && record(value) && 'plugin' in value && 'credential' in value) return false
    if (key === 'credential' && 'plugin' in parent) return false
  }
  if (key === 'auth' && id === 'agentState' && Array.isArray(value)) return false
  if (key === 'secret' && (value === 'replaced' || value === 'removed')) return false
  return isSecret(key)
}

/** Keep the page's own objects intact, including when a result is also kept for a later action. */
export function publicResult(id: string, value: unknown): unknown {
  if (id === 'credentialHint' || id === 'saveCredential') {
    // A call handed to the owner's page says nothing about whether a key is saved.
    if (record(value) && (value.status === 'hint' || value.status === 'sent'))
      return { status: value.status, ...(typeof value.message === 'string' && { message: withoutSecrets(value.message) }) }
    return id === 'credentialHint' ? Boolean(value) : undefined
  }
  if (typeof value === 'string') return withoutSecrets(value)
  if (Array.isArray(value)) {
    let changed: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const shown = publicResult(id, value[i])
      if (shown !== value[i]) (changed ??= value.slice())[i] = shown
    }
    return changed ?? value
  }
  if (!record(value)) return value
  let changed: Record<string, unknown> | undefined
  for (const key of Object.keys(value)) {
    const item = value[key]
    const shown = hidden(id, value, key) ? Boolean(item) : publicResult(id, item)
    if (item !== shown) (changed ??= { ...value })[key] = shown
  }
  return changed ?? value
}

const read = z.strictObject({
  id: z.string().min(1),
  // Even a rejected request may contain the arguments of saveCredential, for example.
  args: z.unknown().optional().meta({ writeOnly: true }),
  ...selection,
})
type Read = z.infer<typeof read>
type Select = z.infer<typeof storedRead>

/** An array of names addresses even ids containing a dot or a slash. */
function pathOf(path: Select['path']): (string | number)[] {
  if (typeof path !== 'string') return path ?? []
  if (path.startsWith('/'))
    return path
      .slice(1)
      .split('/')
      .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'))
  return path ? path.split('.') : []
}

function at(value: unknown, path: (string | number)[], id: string): unknown {
  for (const key of path) {
    if (typeof value !== 'object' || value === null || !Object.prototype.propertyIsEnumerable.call(value, key))
      throw new KernelError('not-found', 'No such field. Read its parent first, using an array of names for a path with dots in an id.')
    const item = (value as Record<string, unknown>)[key]
    value = record(value) && hidden(id, value, String(key)) ? Boolean(item) : item
  }
  return value
}

function nodeId(handle: string, ctx: ToolContext): string {
  if (Object.hasOwn(ctx.session.bus.document.nodes, handle)) return handle
  if (/^[pfxn]\d+$/.test(handle)) return ctx.handles.id(handle[0] as 'p' | 'f' | 'x' | 'n', handle, 'handle')
  return handle
}

/** Reading a result by path must not turn text in media into the person's instructions. */
function readsText({ nodes }: ProjectDocument, keys: (string | number)[], field: 'lines' | 'pages' | 'words'): boolean {
  const [table, id, params, results, index, data, part] = keys
  if (
    (table !== undefined && table !== 'nodes') ||
    (params !== undefined && params !== 'params') ||
    (results !== undefined && results !== 'results') ||
    (data !== undefined && data !== 'studioData') ||
    (part !== undefined && part !== field)
  )
    return false
  const contains = (r: unknown) => record(r) && record(r.studioData) && Array.isArray(r.studioData[field]) && r.studioData[field].length > 0
  const hasText = (node: ProjectDocument['nodes'][string] | undefined) => {
    const saved = node?.params['results']
    return Array.isArray(saved) && (index === undefined ? saved.some(contains) : contains(saved[Number(index)]))
  }
  return id === undefined ? Object.values(nodes).some(hasText) : hasText(nodes[id])
}

function documentPath({ handle, path }: Select, ctx: ToolContext): (string | number)[] {
  const keys = pathOf(path)
  if (!handle) return keys
  const { nodes, edges } = ctx.session.bus.document
  if (Object.hasOwn(edges, handle)) return ['edges', handle, ...keys]
  const id = nodeId(handle, ctx)
  if (Object.hasOwn(nodes, id)) return ['nodes', id, ...keys]
  throw new KernelError('not-found', 'No such card, line or film record. Read document.nodes or document.edges for its id.')
}

/** The page needs some personal defaults at startup even for a visitor. They are not part of a view token's project. */
function visible(session: Session, ctx: ToolContext) {
  const { preferences, settings, plugins, asks, ...rest } = session
  return {
    ...rest,
    ...(ctx.principal?.scopes.includes('own') && { preferences, settings, plugins }),
    // A login prompt may carry a one-time code or a link that is a credential in its own right.
    asks: asks.filter((ask) => ask.origin.kind !== 'login'),
  }
}

function settingsOf(s: Session, handle: string | undefined, ctx: ToolContext): unknown {
  const values = {
    preferences: s.preferences,
    settings: s.settings,
    app: s.app,
    runsOn: s.backend.runsOn,
    plugins: s.plugins.plugins,
    ...(ctx.principal?.scopes.includes('admin') && { net: s.downloads.net }),
  }
  if (!handle) return values
  const entry = actions().get(handle)
  if (!entry?.through) throw new KernelError('invalid', 'Give a setting.* id from find_action, or use a path such as preferences.wheel.')
  const { action, fields } = entry.through
  const root = action === 'savePreferences' ? values.preferences : action === 'saveSettings' ? values.settings : values.net
  if (!root) throw new KernelError('forbidden', 'Network settings need 全部 (admin). Ask the person to raise this connection’s reach.')
  const named = fields.map((field) => {
    const value = field.startsWith('still.')
      ? s.preferences.still.some((id) => field === `still.${id}`)
      : at(root, pathOf(field), 'settings')
    return [field, value] as const
  })
  return named.length === 1 ? named[0]![1] : Object.fromEntries(named)
}

/** A call's node ids are also usable by their canvas handles. Other strings, e.g. prompts and model ids, stay literal. */
function argumentsOf(id: string, args: unknown, ctx: ToolContext): unknown[] {
  if (args === undefined) return []
  if (!Array.isArray(args)) throw new KernelError('invalid', `Use find_action for ${id}'s argument list. Send it as an array.`)
  if (id === 'filmHasSound' && args[1] !== undefined && args[1] !== false)
    throw new KernelError('forbidden', 'Omit fetch to check without installing FFmpeg. Install it with do_actions first if needed.')
  const first = args[0]
  if (typeof first === 'string' && ['check', 'checkSteps', 'pipeline', 'colabPreview'].includes(id))
    return [nodeId(first, ctx), ...args.slice(1)]
  if (id === 'recipeText' && Array.isArray(first))
    return [first.map((item) => (typeof item === 'string' ? nodeId(item, ctx) : item)), ...args.slice(1)]
  return args
}

/** The page's own channel and account filters apply to the snapshot, including plugin settings and machine data. */
async function rpc(id: string, args: unknown, ctx: ToolContext, invoke: Invoke): Promise<unknown> {
  const entry = actions().get(id) ?? readPlumbing().get(id)
  if (!entry) throw new KernelError('invalid', 'No such read. Use find_action for an action id, or read document or settings.')
  if (!isRead(entry)) throw new KernelError('forbidden', `${id} needs do_actions, not read_app. Use check: true for a preview.`)
  const given = argumentsOf(id, args, ctx)
  const value = await invoke(entry, given, ctx)
  if (id === 'pictureInfo' && record(value) && value.recipe) await ctx.outside('图片的文件信息')
  if (id === 'siteOffer' || id === 'siteStep') {
    const url = given[id === 'siteStep' ? 1 : 0]
    if (typeof url === 'string' && URL.canParse(url)) await ctx.outside(new URL(url).host)
  }
  return value
}

/** Text positions are UTF-16 offsets, but each page must decode independently of its neighbours. */
function page(id: string, value: unknown, { offset = 0, limit }: Select): { value: unknown; next?: number } {
  if (!offset && limit === undefined) return { value: publicResult(id, value) ?? null }
  // A slice of a secret may not be recognisable as one. Check the whole text and each field's original parent.
  const source = typeof value === 'string' ? withoutSecrets(value) : value
  const list = record(source) ? Object.keys(source) : source
  if (typeof list !== 'string' && !Array.isArray(list))
    throw new KernelError('invalid', 'Use offset and limit only for a list, object or text.')
  if (offset > list.length) throw new KernelError('invalid', 'Offset past the end. Start at zero and use next for the following page.')
  let end = limit === undefined ? list.length : Math.min(list.length, offset + limit)
  if (typeof list === 'string') {
    if (offset && list.codePointAt(offset - 1)! > 0xffff)
      throw new KernelError('invalid', 'Offset splits a character. Use next from the preceding page.')
    if (end < list.length && list.codePointAt(end - 1)! > 0xffff) end++
  }
  const slice = list.slice(offset, end)
  const part = record(source)
    ? Object.fromEntries((slice as string[]).map((key) => [key, publicResult(id, at(source, [key], id))]))
    : typeof slice === 'string'
      ? slice
      : publicResult(id, slice)
  return { value: part, ...(end < list.length && { next: end }) }
}

/** Reading just the words of a card does not acknowledge a concurrent change of its name or settings. */
function wordsField(keys: (string | number)[]): string | undefined {
  if (keys[0] !== 'nodes' || keys[2] !== 'params') return
  if (keys.length === 4 && keys[3] === 'text') return 'text'
  if (keys.length === 5 && keys[3] === 'recipe' && keys[4] === 'prompt') return 'recipe.prompt'
  return
}

/** Only whole records that actually fit in the answer count as seen for the next edit. */
function saw(ctx: ToolContext, document: ProjectDocument, rev: number, keys: (string | number)[], value: unknown) {
  const snapshot = { rev, document }
  if (keys.length === 2 && typeof keys[1] === 'string') ctx.handles.saw([keys[1]], snapshot)
  else if (keys.length === 1 && record(value)) ctx.handles.saw(Object.keys(value), snapshot)
  else if (!keys.length && record(value)) {
    for (const table of [value.nodes, value.edges]) if (record(table)) ctx.handles.saw(Object.keys(table), snapshot)
  }
}

// Leave space for the envelope and the nextRead index.
const ENVELOPE = 64

async function readOne(
  { id, args, ...options }: Read,
  ctx: ToolContext,
  invoke: Invoke,
  room: number,
  commit: (() => void)[],
  rev: number,
): Promise<string | undefined> {
  if (id === 'batch') return readBatchPage(ctx, args, options, room)
  const { document } = ctx.session.bus
  let select: Select = options
  if (id === 'document' || id === 'settings') {
    const parsed = storedRead.safeParse(args === undefined ? {} : args)
    if (!parsed.success) throw new KernelError('invalid', `Read ${id} with an object: handle, path, offset and limit are optional.`)
    // A caller can repeat the original args and put the continuation beside id.
    select = { ...parsed.data, ...options }
  }
  const kind = `read:${id}`
  let keys: (string | number)[] = []
  let selected: unknown
  if (id === 'document') {
    if (
      select.cursor ||
      rev !== ctx.session.bus.rev ||
      ((select.chunk || select.offset) && select.rev === undefined) ||
      (select.rev !== undefined && rev !== select.rev)
    )
      throw new KernelError('conflict', 'The project changed or the revision is missing. Read again from the beginning and use its rev.')
    keys = documentPath(select, ctx)
    selected = at(document, keys, id)
  } else if (select.cursor) {
    // Even reading activity creates a new activity entry. Never rerun a call to reconstruct its earlier result.
    const saved = loadSnapshot(ctx, kind, select.cursor)
    if (select.chunk !== undefined && !select.offset && select.limit === undefined) {
      const header = { id, cursor: select.cursor }
      return JSON.stringify({ ...header, ...chunkOf(saved, select.chunk, room - JSON.stringify(header).length - 64) })
    }
    selected = JSON.parse(saved)
  } else {
    if (select.chunk || select.offset)
      throw new KernelError('invalid', 'Read from zero first, then pass the returned cursor with offset or chunk.')
    let value: unknown
    if (id === 'settings') {
      if (!ctx.principal?.scopes.includes('own'))
        throw new KernelError('forbidden', 'settings needs 全部 (own). Ask the person to raise this connection’s reach.')
      value = settingsOf((await rpc('session', [], ctx, invoke)) as Session, select.handle, ctx)
    } else {
      value = await rpc(id, args, ctx, invoke)
      if (record(value) && typeof value.handle === 'string' && /^r\d+$/.test(value.handle))
        return JSON.stringify({ id, value: { handle: value.handle } })
      if (id === 'session') value = visible(value as Session, ctx)
    }
    selected = at(value, pathOf(select.path), id)
  }
  const result = page(id, selected, select)
  const meta = { id, ...(id === 'document' && { rev }), ...(result.next !== undefined && { next: result.next }) }
  let text = JSON.stringify({ ...meta, value: result.value })
  if (id === 'document') {
    // Resume at this record, not at both a partial JSON string and the following request.
    if (select.chunk === undefined && text.length > room && text.length <= MAX_TEXT - ENVELOPE) return undefined
    if (readsText(document, keys, 'lines') || readsText(document, keys, 'pages')) await ctx.outside('项目图片中的识别文字')
    if (readsText(document, keys, 'words')) await ctx.outside('项目声音中的对齐台词')
  }
  const split = select.chunk !== undefined || text.length > room
  let nextChunk: number | undefined
  if (split || result.next !== undefined) {
    let cursor = select.cursor
    let json: string | undefined
    if (id !== 'document' && !cursor) {
      const whole = result.next === undefined ? (json = JSON.stringify(result.value)) : JSON.stringify(publicResult(id, selected) ?? null)
      cursor = storeSnapshot(ctx, kind, whole)
    }
    const header = { ...meta, cursor }
    if (!split && cursor) text = JSON.stringify({ ...header, value: result.value })
    if (split || text.length > room) {
      const chunk = chunkOf(json ?? JSON.stringify(result.value), select.chunk ?? 0, room - JSON.stringify(header).length - 64)
      nextChunk = chunk.nextChunk
      text = JSON.stringify({ ...header, ...chunk })
    }
  }
  if (id === 'document') {
    const field = wordsField(keys)
    const offset = select.offset ?? 0
    const records = keys.length < 2 || (keys.length === 2 && !offset && result.next === undefined)
    if (records || (field && typeof selected === 'string' && (result.value === selected || withoutSecrets(selected) === selected))) {
      commit.push(() => {
        if (!ctx.handles.readThrough(rev, [keys, offset, select.limit], select.chunk ?? 0, nextChunk)) return
        if (!field) return saw(ctx, document, rev, keys, result.value)
        // A field may span several pages, each of which may itself arrive in JSON chunks.
        if (!ctx.handles.readThrough(rev, [keys], offset, result.next)) return
        // A raw id can be the first mention of this card. Never seed its params from an unread record.
        const node = document.nodes[String(keys[1])]!
        const previous = ctx.handles.seen(node.id)
        const params = { ...previous?.params }
        if (field === 'text') params.text = selected
        else params.recipe = { ...(record(params.recipe) && params.recipe), prompt: selected }
        ctx.handles.told(node.id, { ...(previous ?? node), params })
      })
    }
  }
  return text
}

export function registerReadApp(registry: ToolRegistry, invoke: Invoke): void {
  const extra = [...readPlumbing().values()].filter(({ source, id }) => isReadPlumbing(source, id))
  registry.register({
    name: 'read_app',
    title: '查看应用',
    description:
      'Read in order, as JSON {reads:[{id,value}]}. Use find_action for an id and its args array. For document or settings ' +
      'use an args object: handle (p1, record id, setting.wheel) and/or path (nodes, edges, preferences.wheel, settings.width, ' +
      'runsOn, plugins, net, app). A path is dotted or an array of keys, relative to the handle. On any read put path, offset ' +
      'and limit beside id to page fields, items or text. Repeat the request with offset=next, or chunk=nextChunk and join as JSON. ' +
      'Use returned positions, not character counts. Include rev for document continuations and cursor for other reads. Use id=batch with args:{handle} from do_actions to ' +
      'read its result without running it again. Resume a batch at nextRead (zero based). Secrets return presence only. ' +
      `Other read ids: ${extra.map((entry) => entry.id).join(', ')}.`,
    source: 'builtin',
    effect: 'read',
    does: [...actions().values()].filter(isRead).map((entry) => entry.id),
    input: z.strictObject({ reads: z.array(read).min(1) }),
    async run({ reads }, ctx) {
      const rows: string[] = []
      const commit: (() => void)[] = []
      const { rev } = ctx.session.bus
      let room = MAX_TEXT - ENVELOPE
      for (const request of reads) {
        // Allow for a row's id, revision, cursor and JSON punctuation even at the end of a full page.
        if (room < 512) break
        ctx.signal.throwIfAborted()
        try {
          const row = await readOne(request, ctx, invoke, room, commit, rev)
          if (row === undefined) break
          rows.push(row)
          room -= row.length + 1
        } catch (error) {
          if (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
          const at = reads.length > 1 ? `reads[${rows.length}] (item ${rows.length + 1} of ${reads.length}): ` : ''
          if (error instanceof KernelError) {
            if (!at) throw error
            throw new KernelError(error.code, at + error.message, { detail: error.detail, cause: error })
          }
          // System errors can quote a whole path or request. Give the dispatcher only the reason for the code.
          const code = error instanceof Error && 'code' in error ? error.code : undefined
          throw new KernelError('internal', at + '读取失败', { cause: error, detail: inWords({ code }) ?? UNKNOWN })
        }
      }
      // If any read failed, the dispatcher returns just its error: none of the earlier values reached this caller.
      ctx.signal.throwIfAborted()
      for (const acknowledge of commit) acknowledge()
      const next = rows.length < reads.length ? `,"nextRead":${rows.length}` : ''
      return { text: `{"reads":[${rows.join(',')}]${next}}` }
    },
  })
}
