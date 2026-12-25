/**
 * The one place that knows what a node type is: what its params hold, which version of them it is at and how older ones
 * are raised, and which lines it takes. The session checks every write against it, so a type is added by registering
 * it here, never by a branch in the session. A node of a type nobody registered is kept as it is: its plugin may be
 * missing or off, and the page shows it as a card that says so.
 */
import type { Change, EdgeRecord, NodeRecord, ProjectDocument, Restate } from '@picreation/core'
import { explainIssues } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import type { Contribution } from './shared/api'
import { filmPlace } from './shared/film'
import { APP, invalidParams, isFilmType, typeOf } from './shared/nodeTypes'

export interface NodeTypeDef {
  type: string
  /** What the user calls one, in messages: 图. */
  name: string
  /** Of its params; a node without one is at 1. */
  version: number
  params: z.ZodType
  /** Raises params stored at version `from` to this one. A type without it reads its older params as they are, and leaves their version as stored. */
  migrate?(params: Record<string, unknown>, from: number): Record<string, unknown>
  /** Whether params say something of each other that does not hold, which the schema lets pass; only a write that makes it so is refused. */
  isAtOdds?(params: Record<string, unknown>): boolean
  /** The ports lines leave and arrive by; a type without them takes lines at any port. */
  sockets?: { in: readonly string[]; out: readonly string[] }
  /** The param that says what the numbers in the others are counted in (`BusOptions.basis`), as a cut's `fps` does. */
  basis?: string
  /** Says what a write replaced and left the way another version of the node says it (`BusOptions.restate`). */
  restate?: Restate<NodeRecord>
  /** The params that hold prose, in which several people can write at once (`BusOptions.prose`); names and choices are none. */
  prose?: readonly string[]
  /** What `nodes` show in the place of `node` whenever they do not hold it, as its params would say it (`BusOptions.shown`). */
  shown?(node: NodeRecord, nodes: ProjectDocument['nodes']): Record<string, unknown> | undefined
}

/** A type only declared in a manifest: the plugin says nothing yet about its params or lines. */
const declared = (entry: Contribution<'nodeTypes'>): NodeTypeDef => ({
  type: typeOf(entry),
  name: entry.data.name,
  version: entry.data.version,
  params: z.record(z.string(), z.json()),
})

export class NodeTypes {
  readonly #types = new Map<string, { def: NodeTypeDef; owner: string }>()

  /** `app` are the app's own types, defined in its code. */
  constructor(app: NodeTypeDef[]) {
    for (const def of app) this.#types.set(def.type, { def, owner: APP })
  }

  /**
   * Registers the types the plugins turned on declare, in place of those declared before. A plugin's types carry its id,
   * so none can take the place of the app's or another plugin's.
   */
  declare(entries: Contribution<'nodeTypes'>[]): void {
    for (const [type, { owner }] of this.#types) if (owner !== APP) this.#types.delete(type)
    for (const entry of entries) {
      if (entry.plugin !== APP && entry.enabled) this.#types.set(typeOf(entry), { def: declared(entry), owner: entry.plugin })
    }
  }

  /** Why `node` cannot be stored as it is, in words for the user, or null when it can. */
  validate(node: Pick<NodeRecord, 'type' | 'params' | 'version'>): string | null {
    const def = this.#types.get(node.type)?.def
    if (!def) return null
    const at = node.version ?? 1
    // Params of a newer version would be written over by what this app knows of them.
    if (at > def.version) return `这个${def.name}来自更新的版本，这里改不了`
    if (at < def.version && def.migrate) return `这个${def.name}的参数还是旧版本的`
    const parsed = def.params.safeParse(node.params)
    if (parsed.success) return null
    return invalidParams(def.name, explainIssues({ issues: parsed.error.issues.slice(0, 1) }))
  }

  /**
   * `node` with its params raised to its type's version; as it is when it is there already, its type is unknown or the
   * type cannot raise them. A version is only stamped beside params raised to it, so it never claims a shape they lack.
   */
  migrate(node: NodeRecord): NodeRecord {
    const def = this.#types.get(node.type)?.def
    const from = node.version ?? 1
    if (!def?.migrate || from >= def.version) return node
    return { ...node, params: def.migrate(node.params, from), version: def.version }
  }

  /** What the params of `node` are counted in; see `BusOptions.basis`. */
  basis(node: NodeRecord): unknown {
    const param = this.#types.get(node.type)?.def.basis
    return param && node.params[param]
  }

  /** How a version of `node` says what another says; see `BusOptions.restate`. */
  restate(node: NodeRecord): Restate<NodeRecord> | undefined {
    return this.#types.get(node.type)?.def.restate
  }

  /** The params of `node` that hold prose; see `BusOptions.prose`. */
  prose(node: NodeRecord): readonly string[] | undefined {
    return this.#types.get(node.type)?.def.prose
  }

  /** What `doc` shows in the place of `node` whenever it does not hold it; see `BusOptions.shown`. */
  shown(node: NodeRecord, doc: ProjectDocument): NodeRecord | undefined {
    const params = this.#types.get(node.type)?.def.shown?.(node, doc.nodes)
    return params && { ...node, params }
  }

  /** Why the records a command leaves in `doc` cannot be kept, or null when they can; see `BusOptions.check`. */
  check(changes: readonly Change[], doc: ProjectDocument): string | null {
    for (const { table, before, after } of changes) {
      if (!after) continue
      const problem =
        table === 'nodes'
          ? this.#nodeProblem(before as NodeRecord | undefined, after as NodeRecord)
          : this.#edgeProblem(after as EdgeRecord, doc)
      if (problem) return problem
    }
    return null
  }

  #nodeProblem(before: NodeRecord | undefined, after: NodeRecord): string | null {
    // What a film record is stands in its id, so nothing else may take one, and no film record another.
    if (isFilmType(after.type) ? filmPlace(after.id)?.type !== after.type : filmPlace(after.id)) return `记录标识无效：${after.id}`
    // A move leaves the params as they were, so a node stored before its type checked them can still be moved.
    if (before && before.type === after.type && before.params === after.params && before.version === after.version) return null
    // One stored so before this was checked can still be changed.
    const isAtOdds = this.#types.get(after.type)?.def.isAtOdds
    if (before && isAtOdds?.(after.params) && !isAtOdds(before.params)) return `记录前后不一致：${after.id}`
    return this.validate(after)
  }

  #edgeProblem(edge: EdgeRecord, doc: ProjectDocument): string | null {
    for (const [end, side] of [
      [edge.from, 'out'],
      [edge.to, 'in'],
    ] as const) {
      const def = this.#types.get(doc.nodes[end.node]?.type ?? '')?.def
      if (def?.sockets && !def.sockets[side].includes(end.port)) return `${def.name}没有插口 ${end.port}`
    }
    return null
  }
}
