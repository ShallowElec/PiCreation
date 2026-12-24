/**
 * How a call to the kernel is defined: once, with the schemas of its arguments and the type of its result. The page's
 * client, the kernel's handlers, the HTTP routes and the checking of arguments all follow from that one definition.
 */
import type { Said } from '@picreation/core'
import { z } from 'zod'
import type { Needs, Principal } from './auth'

/** Why a call failed, from a closed set a client can act on; each stands for one HTTP status. */
export type ErrorCode = 'invalid' | 'forbidden' | 'not-found' | 'conflict' | 'folder-gone' | 'refused' | 'unavailable' | 'internal'

export const STATUS: Record<ErrorCode, number> = {
  invalid: 400,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
  // The projects folder a person chose is not there: they choose another, or bring its disk back.
  'folder-gone': 410,
  refused: 422,
  unavailable: 503,
  internal: 500,
}

/**
 * The `code` a server's gateway answers, with 503, for a project whose kernel has stopped: only opening the project's
 * page again starts it, so a page that hears it stops trying. Not an ErrorCode, since no kernel says it.
 */
export const PAUSED_CODE = 'paused'
/** What it says with that. */
export const PAUSED = '这个项目已暂停：重新打开页面'

/**
 * A failure the kernel can name. Anything else a call throws is a bug, and answers `internal`. `detail` is what the
 * system said of it (`reason.ts`), which the page shows behind 「详情」: it travels beside the message, as the `cause` it
 * comes from stays in the process.
 */
export class KernelError extends Error {
  readonly code: ErrorCode
  readonly detail: string | undefined

  constructor(code: ErrorCode, message: string, { detail, ...options }: ErrorOptions & { detail?: string | undefined } = {}) {
    super(message, options)
    this.name = 'KernelError'
    this.code = code
    this.detail = detail
  }
}

/** The header that names the browser tab making a call, so the kernel can tell its pages apart. */
export const CLIENT_HEADER = 'x-picreation-client'

/** Who made a call; an in-process caller is none of the pages, so it has no `client` and no `principal`, and may do anything. */
export interface CallContext {
  /** Set by the HTTP boundary for callers outside the local machine. */
  remote?: true
  client?: string
  /** Whose token the call came with. */
  principal?: Principal
  /** The id a server's gateway gave the request the call came in, which an owner's call on the server's worker cites. */
  request?: string
}

type Schemas = readonly z.ZodType[]

export interface CallDef<A extends Schemas = Schemas, R = unknown> {
  /** What the caller's token must allow; required, so no call is left open by forgetting it. */
  readonly scope: Needs
  readonly args: z.ZodTuple<A, null>
  /** What it is to the person; required, so no new call is left out of the catalogue of actions (`catalogue.ts`). */
  readonly said: Said
  /** Never set: it carries the result's type. */
  readonly result?: R
}

export type CallTable = Record<string, CallDef>

/** The arguments as a caller passes them, and as a handler gets them once checked (with defaults filled in). */
export type ArgsIn<D extends CallDef> = z.input<D['args']>
export type ArgsOut<D extends CallDef> = z.output<D['args']>
export type ResultOf<D extends CallDef> = D extends CallDef<Schemas, infer R> ? R : never

/** The calls as a caller makes them. */
export type ClientCalls<T extends CallTable> = { [K in keyof T]: (...args: ArgsIn<T[K]>) => Promise<ResultOf<T[K]>> }

/**
 * What answers each call: its checked arguments, every one in place (an optional one left out is `undefined`), then who
 * called.
 */
export type Handlers<T extends CallTable> = {
  [K in keyof T]: (...args: [...ArgsOut<T[K]>, ctx: CallContext]) => Promise<ResultOf<T[K]>> | ResultOf<T[K]>
}

/**
 * `call('own', z.string(), absolutePath('项目文件夹')).returns<void>({ title: '移动项目', … })`: a call that needs the scope
 * `own`, takes two arguments, answers nothing and is the action 移动项目.
 */
export function call<const A extends Schemas>(scope: Needs, ...args: A): { returns<R = void>(said: Said): CallDef<A, R> } {
  // z.tuple's overloads want a non-empty literal tuple or []; any list of schemas makes the same tuple.
  const schema = z.tuple(args as unknown as [z.ZodType]) as unknown as z.ZodTuple<A, null>
  return { returns: (said) => ({ scope, args: schema, said }) }
}

/** The arguments `def` takes, checked; refuses wrong ones and extra ones, naming the argument by its index. */
export function parseArgs<D extends CallDef>(def: D, args: unknown): ArgsOut<D> {
  const parsed = def.args.safeParse(args)
  if (!parsed.success) throw new KernelError('invalid', z.prettifyError(parsed.error))
  return parsed.data as ArgsOut<D>
}

// Arguments are only checked in the kernel, and what is absolute depends on its system: on Linux `C:\x` is a relative
// name that would quietly land in the kernel's own folder. So this reads the kernel's platform, as node:path would.
const onWindows = () => (globalThis as { process?: { platform?: string } }).process?.platform === 'win32'
const ABSOLUTE = { posix: /^\//, win32: /^([a-zA-Z]:)?[\\/]/ }

/**
 * The JSON Schema keyword `absolutePath` is marked with, so that every call taking a path can be found from `CALLS`:
 * each must keep a person on a server to their own folder (`jail.ts`).
 */
export const PATH_KEYWORD = 'x-picreation-path'

/**
 * A path on the kernel's machine; pages may run on another one, where a relative path means nothing. A member's page on
 * a server names it from their own folder, which the kernel makes absolute before it checks it (`ownFolder.ts`).
 */
export const absolutePath = (what: string) =>
  z
    .string()
    .refine((path) => (onWindows() ? ABSOLUTE.win32 : ABSOLUTE.posix).test(path), `${what}要用完整路径`)
    .meta({ [PATH_KEYWORD]: true })

export const nodeId = z.string().min(1)
export const nodeIds = z.array(nodeId)
