/**
 * Every action a person can take, generated from where each is defined: the calls, the document commands, the app's own
 * commands with their keys and menus, the shell's abilities and the settings index. Nothing is written here twice: a new
 * action is in it once it says what it is, which its definition does not compile without.
 *
 * Only what is in it may be offered to an agent, and nothing may carry out for one a call, a command or an ability that
 * is not: some plumbing has every effect there is and says no risk of its own, such as `execute`, which takes any
 * command, `serverWorker`, any call to a server's worker, or `cancelDownload`, a cancel nothing takes back.
 */
import type { Action, CommandDef, Effect, Place, Risk, Said, Undo } from '@picreation/core'
import { z } from 'zod'
import { fieldRisks, RISKS } from './actions'
import { ADMIN_CALLS } from './admin'
import type { AgentMode } from './agentMode'
import { CALLS } from './api'
import { APP_COMMAND_ACTIONS, APP_COMMANDS, APP_KEYBINDINGS, APP_MENUS } from './appContributions'
import type { Needs } from './auth'
import { UPLOAD_ACTIONS } from './calls/assets'
import { workerCalls } from './calls/worker'
import { GATEWAY_CALLS } from './gateway'
import type { CallTable } from './rpc'

export const PLACES: Readonly<Record<Place, string>> = {
  canvas: '画布',
  film: '剧本、分镜与剪辑',
  queue: '队列',
  export: '导出',
  agent: 'Agent',
  projects: '项目',
  materials: '素材库',
  models: '模型库',
  engines: '引擎与平台',
  plugins: '插件',
  activity: '活动',
  settings: '设置',
  members: '成员',
  servers: '服务器',
  collaboration: '协作',
}

/** What carries the action out; a setting is changed by the call of its `through`. */
type Source = 'call' | 'upload' | 'gateway' | 'admin' | 'worker' | 'command' | 'page' | 'shell' | 'setting'

type JsonSchema = z.core.JSONSchema.BaseSchema

export interface CatalogueEntry {
  /** The name of its call or document command; `upload.`, `page.`, `shell.` or `setting.` and its name for the others. */
  id: string
  source: Source
  title: string
  at: Place
  /** Where its result shows. */
  shows: Place
  /** All it can risk; `risksOf` tells what given arguments do. */
  risks: readonly Risk[]
  /** Its arguments differ in what they risk. */
  byField?: true
  undo: Undo
  note?: string
  /** The arguments, a call's as a list; none for the page's and the shell's own, which declare no schema. */
  args?: JsonSchema
  /** What the caller's token must allow. */
  scope?: Needs
  effect?: Effect
  /** The call and the fields of its first object that change a setting. */
  through?: { action: string; fields: readonly string[] }
  keys: string[]
  menus: string[]
  /** Other words for it: the names of the other ways to it, and what the settings index finds it by. */
  synonyms: string[]
}

/** A row of the settings index: one with `fields` is a setting of its own, one without leads to the whole action. */
export interface SettingRow {
  label: string
  note?: string
  synonyms?: readonly string[]
  change: { action: string; fields?: readonly string[] }
}

/**
 * What the kernel's shared definitions do not hold, each from where it lives: the document commands from the kernel, the
 * rest from the app. What is left out is not in the catalogue, nor are the ways to it.
 */
export interface CatalogueSources {
  commands?: readonly Pick<CommandDef, 'id' | 'title' | 'effect' | 'about' | 'args'>[]
  shell?: Readonly<Record<string, Said>>
  settings?: Readonly<Record<string, SettingRow>>
}

const TABLES: [Source, CallTable][] = [
  ['call', CALLS],
  ['gateway', GATEWAY_CALLS],
  ['admin', ADMIN_CALLS],
  ['worker', workerCalls],
]

const ALL_RISKS = Object.keys(RISKS) as Risk[]

/** A schema that JSON Schema has no word for, such as a file's bytes, takes anything. */
const schemaOf = (args: z.ZodType) => z.toJSONSchema(args, { io: 'input', unrepresentable: 'any' }) as JsonSchema

/** One patch, restricted to a row's own fields. Keep the original constraints and risk marks at the leaves. */
function settingFields(schema: JsonSchema, fields: readonly string[]): JsonSchema {
  // `still` takes either the whole list or a record of the individual switches.
  const object = (schema.anyOf as JsonSchema[] | undefined)?.find((part) => part.type === 'object') ?? schema
  const groups = Map.groupBy(fields, (field) => field.split('.')[0]!)
  const properties: Record<string, JsonSchema> = {}
  for (const [key, group] of groups) {
    const field = object.properties?.[key] ?? object.additionalProperties
    if (!field || typeof field !== 'object') throw new Error(`no setting ${key}`)
    properties[key] =
      group[0] === key
        ? field
        : settingFields(
            field,
            group.map((path) => path.slice(key.length + 1)),
          )
  }
  const keys = Object.keys(properties)
  return { type: 'object', properties, additionalProperties: false, ...(keys.length === 1 ? { required: keys } : { minProperties: 1 }) }
}

/**
 * The actions, in the order they are defined. Throws when a definition points at an action there is none of, or two have
 * one id, as nothing generated from a broken catalogue could be trusted.
 */
export function catalogue({ commands, shell, settings = {} }: CatalogueSources): CatalogueEntry[] {
  const entries = new Map<string, CatalogueEntry>()
  /** What another way to an action brings it, once all are known. */
  const ways: { from: string; of: string; brings: Partial<Record<'keys' | 'menus' | 'synonyms', string[]>> }[] = []

  /** The plumbing that is part of an action, and which. */
  const parts: [from: string, of: string][] = []

  type Extra = Partial<Pick<CatalogueEntry, 'args' | 'scope' | 'effect' | 'keys' | 'menus'>>
  const add = (source: Source, id: string, said: Said, extra: Extra & { title?: string } = {}) => {
    const { title, ...more } = extra
    if ('plumbing' in said) {
      if (said.of !== undefined) parts.push([id, said.of])
      return
    }
    if ('of' in said) {
      const { keys = [], menus = [] } = more
      ways.push({ from: id, of: said.of, brings: { keys, menus, synonyms: title === undefined ? [] : [title] } })
      return
    }
    if (entries.has(id)) throw new Error(`two actions are ${id}`)
    const byField = said.risks === 'fields'
    entries.set(id, {
      id,
      source,
      title: said.title,
      at: said.at,
      shows: said.shows ?? said.at,
      risks: said.risks === 'fields' ? unsaidAsAll(fieldRisks(more.args ?? {})) : said.risks,
      ...(byField ? { byField } : {}),
      undo: said.undo,
      ...(said.note === undefined ? {} : { note: said.note }),
      ...more,
      keys: more.keys ?? [],
      menus: more.menus ?? [],
      synonyms: [],
    })
  }

  for (const [source, table] of TABLES)
    for (const [id, def] of Object.entries(table)) add(source, id, def.said, { args: schemaOf(def.args), scope: def.scope })

  for (const [path, said] of Object.entries(UPLOAD_ACTIONS)) add('upload', `upload.${path}`, said, { scope: 'edit' })

  for (const { id, title, effect, about, args } of commands ?? [])
    add('command', id, 'plumbing' in about ? about : { ...about, title, undo: 'step' }, { effect, args: schemaOf(args) })

  for (const command of APP_COMMANDS) {
    const about = APP_COMMAND_ACTIONS[command.id]
    const said: Said = 'of' in about || 'plumbing' in about ? about : { ...about, title: command.title }
    add('page', `page.${command.id}`, said, {
      title: command.title,
      effect: command.effect,
      keys: APP_KEYBINDINGS.flatMap((b) => (b.command === command.id ? b.keys : [])),
      menus: APP_MENUS.flatMap((m) => (m.command === command.id ? [m.menu] : [])),
    })
  }

  for (const [id, said] of Object.entries(shell ?? {})) add('shell', `shell.${id}`, said)

  const known = (id: string, from: string) => {
    const entry = entries.get(id)
    const leftOut = id.startsWith('shell.') ? !shell : !commands
    if (!entry && !leftOut) throw new Error(`${from} points at ${id}, which is no action`)
    return entry
  }
  for (const [row, { label, note, synonyms = [], change }] of Object.entries(settings)) {
    const { action, fields } = change
    const changed = known(action, `setting ${row}`)
    if (!changed) continue
    if (!fields) {
      ways.push({ from: `setting ${row}`, of: action, brings: { synonyms: [label, ...synonyms, ...(note ? [note] : [])] } })
      continue
    }
    const patch = changed.args?.prefixItems?.[0]
    if (!patch || typeof patch !== 'object') throw new Error(`${action} takes no settings patch`)
    const args = settingFields(patch, fields)
    const id = `setting.${row}`
    if (entries.has(id)) throw new Error(`two actions are ${id}`)
    entries.set(id, {
      id,
      source: 'setting',
      title: label,
      at: 'settings',
      shows: changed.shows,
      args,
      risks: changed.byField ? unsaidAsAll(fieldRisks(args)) : changed.risks,
      ...(changed.byField ? { byField: true } : {}),
      undo: changed.undo,
      ...(note === undefined ? {} : { note }),
      ...(changed.scope === undefined ? {} : { scope: fields.includes('remoteMachines') ? 'admin' : changed.scope }),
      through: { action, fields },
      keys: [],
      menus: [],
      synonyms: [...synonyms],
    })
  }

  for (const { from, of, brings } of ways) {
    const entry = known(of, from)
    if (!entry) continue
    entry.keys.push(...(brings.keys ?? []))
    entry.menus.push(...(brings.menus ?? []))
    for (const word of brings.synonyms ?? []) if (word !== entry.title && !entry.synonyms.includes(word)) entry.synonyms.push(word)
  }
  for (const [from, of] of parts) known(of, from)
  for (const { id, undo } of entries.values()) if (typeof undo === 'object') known(undo.by, id)
  return [...entries.values()]
}

const unsaidAsAll = ({ risks, unsaid }: ReturnType<typeof fieldRisks>): Risk[] => (unsaid.length ? ALL_RISKS : risks)

/** What `entry` risks with `args`: only those of the fields given, where its fields say it; all there are for one that does not. */
export const risksOf = (entry: Pick<CatalogueEntry, 'risks' | 'byField' | 'args'>, args: unknown): readonly Risk[] =>
  entry.byField ? unsaidAsAll(fieldRisks(entry.args ?? {}, args)) : entry.risks

/**
 * What an agent does with an action in `mode`: does it, puts it in the plan the person approves, or asks about it alone.
 * `own` says that what it interrupts is something the same agent started.
 */
export function gate(
  mode: AgentMode,
  { undo, risks, own }: { undo: Action['undo']; risks: readonly Risk[]; own: boolean },
): 'do' | 'plan' | 'ask' {
  if (mode === 'bypass') return 'do'
  if (mode === 'review') return undo === 'look' && risks.length === 0 ? 'do' : 'plan'
  return risks.some((risk) => risk !== 'interrupt' || !own) ? 'ask' : 'do'
}
