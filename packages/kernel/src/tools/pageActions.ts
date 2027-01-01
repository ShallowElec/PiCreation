/** At most a destination, never a page command to execute with the person's rights. */
import { z } from 'zod'
import { OWNER } from '../auth'
import { selectedFor } from '../pointed'
import { ADMIN_CALLS } from '../shared/admin'
import type { CatalogueEntry } from '../shared/catalogue'
import { GATEWAY_CALLS } from '../shared/gateway'
import { readImage } from '../shared/image'
import { KernelError, parseArgs } from '../shared/rpc'
import { savedViews } from '../shared/savedView'
import { SETTING_ROWS } from '../shared/settingsIndex'
import { needsPersonalForm, type CanvasTarget, type ClientView, type ViewTarget } from '../shared/view'
import type { PageNeeds, Views } from '../views'
import type { ToolContext } from './registry'

const zoom = 'A relative camera key on the person’s device. Use page.fitSelection or page.fitAll to show something.'
const history = 'Only the person has this camera history. Name the cards with page.fitSelection instead.'
const group = 'A shortcut relative to the person’s camera. Name the frame with page.fitSelection instead.'
const step = 'A shortcut relative to the step under the person’s pointer. Use page.editPicture to show the picture.'
const result = 'A shortcut relative to the result the person is looking at. Use page.review to show the stack.'

export const pageOnly: Readonly<Record<string, string>> = {
  'page.zoomIn': zoom,
  'page.zoomOut': zoom,
  'page.zoomReset': zoom,
  'page.back': history,
  'page.forward': history,
  'page.nextGroup': group,
  'page.previousGroup': group,
  'page.previousStep': step,
  'page.nextStep': step,
  'page.reviewNext': result,
  'page.reviewPrevious': result,
}

/** Pointing at a card needs the document and handles, never the ability to write to either. */
type PageContext = Pick<ToolContext, 'actor' | 'name' | 'turn' | 'account' | 'client' | 'principal' | 'signal' | 'pointed'> & {
  session: { bus: Pick<ToolContext['session']['bus'], 'document'> }
  handles: Pick<ToolContext['handles'], 'id'>
}

interface Route {
  input: z.ZodType
  to(args: unknown, ctx: PageContext, view: ClientView): ViewTarget
}

function route<T>(input: z.ZodType<T>, to: (args: T, ctx: PageContext, view: ClientView) => ViewTarget): Route {
  return {
    input,
    to(args, ctx, view) {
      const parsed = input.safeParse(args === undefined ? {} : args)
      if (!parsed.success) throw new KernelError('invalid', 'Check the page arguments with find_action: ' + parsed.error.issues[0]!.message)
      return to(parsed.data, ctx, view)
    },
  }
}

const empty = z.strictObject({})
const fixed = (target: ViewTarget) => route(empty, () => target)
const item = z.string().min(1).describe('A card handle (p1, f1, x1, n1) or its document id. Omit items to use the current selection.')
const one = z.strictObject({ items: z.array(item).length(1).optional() })
const many = z.strictObject({ items: z.array(item).min(1).optional() })
const index = z.int().positive().describe('Position, starting at 1.')
const plugin = z.string().min(1).optional()
const general = fixed({ kind: 'place', place: 'settings', section: 'general' })
const servers = fixed({ kind: 'place', place: 'servers' })
const externalAgents = fixed({ kind: 'place', place: 'settings', section: 'external-agents' })

/** Use the settings search index, including rows that actually live in another place. */
function settingTarget(setting: string): ViewTarget {
  if (!Object.hasOwn(SETTING_ROWS, setting)) throw new KernelError('invalid', 'Unknown setting. Use find_action for its id.')
  const { section } = SETTING_ROWS[setting as keyof typeof SETTING_ROWS]
  const place = section === 'engine' ? 'engines' : section === 'server' ? 'members' : 'settings'
  return { kind: 'place', place, section, setting }
}

/** Resolve a selection now: clicking a hint later must not act on whatever replaced it. */
function cards(kind: Extract<CanvasTarget, { nodes: string[] }>['kind'], input = one) {
  return route(input, ({ items }, ctx, view) => {
    const doc = ctx.session.bus.document
    const nodes = new Set<string>()
    for (const value of items ?? selectedFor(ctx.pointed, view.selection)) {
      const letter = value[0]
      const id =
        items && !Object.hasOwn(doc.nodes, value) && (letter === 'p' || letter === 'f' || letter === 'x' || letter === 'n')
          ? ctx.handles.id(letter, value, 'items')
          : value
      if (!Object.hasOwn(doc.nodes, id)) throw new KernelError('invalid', 'Card not found. Use canvas_view to pick its handle.')
      if ((kind !== 'select' || input === one) && !readImage(doc.nodes[id]))
        throw new KernelError('invalid', 'Choose a picture with canvas_view.')
      nodes.add(id)
    }
    if (!nodes.size || (input === one && nodes.size !== 1))
      throw new KernelError('invalid', input === one ? 'Give one picture in items.' : 'Give the cards to show in items.')
    if (kind === 'compare' && nodes.size > 4) throw new KernelError('invalid', 'The comparison shows up to four pictures at a time.')
    return { kind, nodes: [...nodes] }
  })
}

const routes: Readonly<Record<string, Route>> = {
  'page.fitAll': fixed({ kind: 'fitAll' }),
  'page.fitSelection': cards('select', many),
  'page.selectAll': fixed({ kind: 'selectAll' }),
  'page.search': route(z.strictObject({ query: z.string().optional() }), ({ query }) => ({ kind: 'search', query: query ?? '' })),
  'page.savedView': route(z.strictObject({ index }), ({ index }, ctx) => {
    const view = savedViews(ctx.session.bus.document)[index - 1]
    if (!view) throw new KernelError('invalid', 'No saved view at that position. Read the project’s views first.')
    return { kind: 'savedView', id: view.id }
  }),
  'page.minimap': fixed(settingTarget('minimap')),
  'page.inspector': cards('inspector'),
  'page.editPicture': cards('editPicture'),
  'page.openDepth': cards('openDepth'),
  'page.focusCard': route(z.strictObject({ index }), ({ index }) => ({ kind: 'focusCard', index })),
  'page.compareStep': fixed({ kind: 'compareStep' }),
  'page.compare': cards('compare', many),
  'page.onlyLiked': fixed({ kind: 'onlyLiked' }),
  'page.review': cards('review', many),
  'page.reviewGrid': cards('reviewGrid', many),
  'page.reviewLikedOnly': cards('reviewLikedOnly', many),
  'page.sweep': cards('sweep'),
  // Selecting the picture brings up its variant button. The page never starts a paid run for an agent.
  'page.variant': cards('select'),
  'page.importRecipes': fixed({ kind: 'importRecipes' }),
  'page.models': route(
    z.strictObject({ section: z.enum(['models', 'sites', 'downloads']).optional(), query: z.string().optional() }),
    ({ section, query }) => ({ kind: 'place', place: 'models', section: section ?? 'models', ...(query && { search: query }) }),
  ),
  'page.engines': route(z.strictObject({ plugin }), ({ plugin }) => ({ kind: 'place', place: 'engines', ...(plugin && { plugin }) })),
  'page.plugins': route(z.strictObject({ section: z.enum(['plugins', 'catalog']).optional(), plugin }), ({ section, plugin }) => ({
    kind: 'place',
    place: 'plugins',
    section: section ?? 'plugins',
    ...(plugin && { plugin }),
  })),
  'page.activity': route(z.strictObject({ entry: z.string().optional() }), ({ entry }) => ({
    kind: 'place',
    place: 'activity',
    ...(entry && { entry }),
  })),
  'page.settings': route(
    z.strictObject({
      section: z
        .enum(['general', 'canvas', 'motion', 'new', 'keys', 'network', 'agent', 'external-agents', 'devices', 'sharing'])
        .optional(),
      setting: z.string().min(1).optional().describe('A settings row id such as wheel or setting.wheel. Its section is automatic.'),
    }),
    ({ section, setting }) =>
      setting ? settingTarget(setting.replace(/^setting\./, '')) : { kind: 'place', place: 'settings', section: section ?? 'general' },
  ),
  'page.members': route(z.strictObject({ section: z.enum(['members', 'queue', 'server']).optional() }), ({ section }) => ({
    kind: 'place',
    place: 'members',
    section: section ?? 'members',
  })),
  'page.servers': servers,
  'shell.chooseServer': servers,
  'shell.addServer': servers,
  'shell.removeServer': servers,
  'shell.trustServer': servers,
  'shell.checkUpdates': general,
  'shell.installUpdate': general,
  'shell.rollback': general,
  'shell.resumeUpdates': general,
  'shell.setLocalPort': general,
  'shell.saveDeviceBackground': fixed(settingTarget('sky')),
  'shell.saveSkill': externalAgents,
  'shell.installAgent': externalAgents,
  'shell.disconnectAgent': externalAgents,
  'shell.removeAgent': externalAgents,
  'shell.openSite': fixed({ kind: 'place', place: 'models', section: 'sites' }),
  'shell.copyImage': cards('select'),
  'shell.dragOut': cards('select'),
  'shell.reveal': fixed({ kind: 'reveal' }),
  'shell.openExternal': route(z.strictObject({ url: z.string().describe('An HTTPS address without login information.') }), ({ url }) => {
    const parsed = URL.parse(url)
    if (parsed?.protocol !== 'https:' || parsed.username || parsed.password)
      throw new KernelError('invalid', 'Give an HTTPS address without login information.')
    return { kind: 'external', url: parsed.href }
  }),
}

export const pageInputs: Readonly<Record<string, z.ZodType>> = Object.fromEntries(Object.entries(routes).map(([id, r]) => [id, r.input]))

/** An owner's open page is the only way to its worker. Pass just the destination, never credentials, paths or RPC arguments. */
function ownerTarget({ id, at }: CatalogueEntry, args: unknown): ViewTarget {
  const first: unknown = Array.isArray(args) ? args[0] : undefined
  const row = typeof first === 'string' ? { row: first } : {}
  switch (id) {
    case 'agentPrompt':
      if (typeof first !== 'string' || !first.trim()) throw new KernelError('invalid', 'Give the person a draft to review.')
      return { kind: 'agent', draft: first }
    case 'agentLogin':
    case 'agentLogout':
      return { kind: 'place', place: 'settings', section: 'agent' }
    case 'firstRun':
    case 'starterSize':
    case 'startStarter':
    case 'credentialHint':
      return { kind: 'place', place: 'engines' }
    case 'listFolder':
    case 'folderRoots':
      return settingTarget('modelsFolder')
    case 'libraryDisk':
      return { kind: 'place', place: 'models', section: 'models' }
    case 'jobsCancel':
    case 'jobsList':
    case 'jobsRestartEngine':
    case 'queuePause':
    case 'queueResume':
      return { kind: 'place', place: 'members', section: 'queue', ...(id === 'jobsCancel' && row) }
    case 'downloadsApprove':
    case 'downloadsDecline':
      return { kind: 'place', place: 'members', section: 'members', ...row }
    case 'setGpuRate':
    case 'downloadsAnyone':
    case 'carriedAnyone':
    case 'server.saveSettings':
      return settingTarget(id === 'setGpuRate' ? 'gpuRate' : id === 'server.saveSettings' ? 'idleProjects' : id)
    case 'tokens.create':
    case 'agentTokens.create': {
      const [{ name, scopes, ttlMs, limits }] = parseArgs(id === 'tokens.create' ? ADMIN_CALLS[id] : GATEWAY_CALLS[id], args)
      return {
        kind: 'place',
        place: 'settings',
        section: SETTING_ROWS.agentTokenNew.section,
        setting: 'agentTokenNew',
        form: { kind: 'token', name, scopes, ttlMs, ...(limits && { limits }) },
      }
    }
    case 'members.invite':
    case 'members.reinvite': {
      const [value] = parseArgs(GATEWAY_CALLS[id], args)
      const form = id === 'members.invite' ? { kind: 'invite' as const, name: value } : { kind: 'reinvite' as const, member: value }
      return { kind: 'place', place: 'members', section: 'members', form }
    }
    case 'tokens.revoke':
    case 'tokens.raise':
      return settingTarget('agentTokens')
    case 'lanShare.set':
      return { kind: 'shares' }
    case 'saveNetSettings':
    case 'probeMirrors':
      return { kind: 'place', place: 'settings', section: 'network' }
    case 'setDownloadFolder':
      return settingTarget('modelsFolder')
    case 'pauseDownload':
    case 'resumeDownload':
    case 'cancelSoonDownload':
    case 'undoCancelSoonDownload':
    case 'downloadFirst':
    case 'clearDownloads':
      return { kind: 'place', place: 'models', section: 'downloads' }
    case 'siteOffer':
    case 'downloadModel':
    case 'reproduceExample':
    case 'clearSiteLogin':
      return { kind: 'place', place: 'models', section: 'sites' }
    case 'installFromCatalog':
      return { kind: 'place', place: 'plugins', section: 'catalog' }
    case 'savePluginSetting':
    case 'enablePlugin':
    case 'updatePlugin':
    case 'removePlugin':
      return { kind: 'place', place: 'plugins', ...(typeof first === 'string' && { plugin: first }) }
    case 'envInstall':
    case 'envCancel':
    case 'envRemove':
    case 'envRepair':
    case 'envRollback':
      return { kind: 'place', place: 'engines', ...(typeof first === 'string' && { plugin: first }) }
  }
  if (at === 'settings' || at === 'members' || at === 'models' || at === 'plugins' || at === 'engines') return { kind: 'place', place: at }
  if (at === 'servers') return { kind: 'place', place: 'engines' }
  throw new KernelError('invalid', `No owner page for ${id}. Use find_action to look up the action.`)
}

export function sendView(
  ctx: PageContext,
  views: Pick<Views, 'active' | 'command'>,
  title: string,
  target: ViewTarget | ((view: ClientView) => ViewTarget),
  manual: boolean,
  needs: PageNeeds = {},
): void {
  ctx.signal.throwIfAborted()
  const account = ctx.account ?? ctx.principal?.account ?? OWNER
  const agent = ctx.actor.startsWith('agent:') && ctx.turn !== undefined ? ctx.turn : ctx.actor
  // An external agent has no tab. Its most recent one may be a browser even when a capable desktop window is open.
  const specific = ctx.client !== undefined && !(needs.desktop && ctx.actor.startsWith('external:'))
  const page = views.active(account, specific ? { ...needs, client: ctx.client } : needs)
  if (!page) {
    const where = needs.desktop === 'local' ? 'the local desktop app' : needs.desktop ? 'the desktop app' : 'PiCreation'
    throw new KernelError('unavailable', `Ask the person to open this project in ${where} with access to that page, then try again.`)
  }
  const command = {
    client: page.client,
    account,
    agent,
    ...(ctx.name && { name: ctx.name }),
    title,
    manual,
    target: typeof target === 'function' ? target(page.view) : target,
  }
  if (!views.command(command, needs)) throw new KernelError('unavailable', 'The page closed. Ask the person to reopen it.')
}

function requirements({ id, source }: CatalogueEntry, ctx: PageContext): PageNeeds {
  const server = ctx.principal?.account !== undefined
  if (id === 'page.servers' || id === 'shell.chooseServer' || id === 'shell.removeServer' || id === 'shell.dragOut')
    return { desktop: 'either' }
  if (id === 'shell.copyImage' || id === 'shell.openExternal' || id === 'agentPrompt') return {}
  if (id === 'agentLogin' || id === 'agentLogout' || id === 'agentTokens.create') return { scope: 'own' }
  if (server && id.startsWith('tokens.')) return { scope: 'admin' }
  if (id === 'shell.saveDeviceBackground' || id === 'page.minimap' || id === 'page.engines') return { scope: 'own' }
  if (id === 'page.models' || id === 'shell.saveSkill') return { scope: server ? 'own' : 'admin' }
  if (id === 'page.members' || id === 'page.plugins') return { scope: 'admin' }
  if (id === 'page.variant' || id === 'page.sweep') return { scope: 'run' }
  if (source === 'shell' || source === 'admin') return { scope: 'admin', desktop: 'local' }
  return source === 'page' ? {} : { scope: 'admin' }
}

export async function pageAction(entry: CatalogueEntry, args: unknown, ctx: PageContext, views: Views): Promise<unknown> {
  const { id, source, title } = entry
  const route = routes[id]
  if ((source === 'page' || source === 'shell') && !route)
    throw new KernelError('invalid', pageOnly[id] ?? 'No page action by that name. Use find_action.')
  const manual = source !== 'page' || entry.undo !== 'look'
  sendView(ctx, views, title, (view) => (route ? route.to(args, ctx, view) : ownerTarget(entry, args)), manual, requirements(entry, ctx))
  if (needsPersonalForm(id))
    return { status: 'hint', created: false, message: 'Not created. The person must submit the form to see the one-time result.' }
  return manual
    ? { status: 'hint', message: 'Sent a hint for the person to press. The action was not executed.' }
    : { status: 'sent', message: 'Opens only while the person follows you. Otherwise they get a hint to press.' }
}
