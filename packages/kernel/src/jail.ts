/**
 * Keeps a person on a server to their own folder. Every call that takes a path on the kernel's machine passes it
 * through `jailed` with the caller's principal, and goes on with the path it answers: the one the file system resolves
 * the given one to, so that a link, or a `..` after one, cannot lead it anywhere the check did not look.
 */
import { readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { PERSON_FILES } from './secrets'
import type { Principal } from './shared/auth'
import { KernelError } from './shared/rpc'

export const OUTSIDE = '只能使用你自己的文件夹'

const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

/**
 * `path` with every link in it followed, as the file system would follow it. What does not exist yet is taken as
 * written under its nearest parent that does; a link to something not there yet leads where it points, as writing
 * through it would.
 */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
  const parent = dirname(path)
  if (parent === path) return path
  const link = await readlink(path).catch((error: unknown) => {
    // EINVAL: it is there and no link, so only a part above it is missing.
    if (missing(error) || (error as NodeJS.ErrnoException).code === 'EINVAL') return null
    throw error
  })
  const above = await real(parent)
  // Joined as text, not with `join`, which would take a `..` in the link back over a link before it.
  if (link !== null) return real(isAbsolute(link) ? link : `${above}${sep}${link}`)
  return join(above, basename(path))
}

/** Whether `path` is `folder` or in it, both as the file system resolves them. */
export const inside = (folder: string, path: string): boolean => {
  const rest = relative(folder, path)
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

/**
 * The path `principal` may use for `path`: `path` itself for anyone without a `root`; for anyone with one, the path it
 * resolves to, when that is inside the root, or with `shared` (opening and reading, never writing) inside one of the
 * folders granted to them. Refuses any other, and what the server keeps for them at the top of the root
 * (`PERSON_FILES`), wherever the path led there from.
 */
export async function jailed(principal: Pick<Principal, 'root' | 'granted'> | undefined, path: string, shared = false): Promise<string> {
  if (!principal?.root) return path
  const at = await real(path)
  const root = await real(principal.root)
  if (Object.values(PERSON_FILES).some((name) => inside(join(root, name), at))) throw new KernelError('refused', OUTSIDE)
  for (const folder of [principal.root, ...(shared ? (principal.granted ?? []) : [])]) if (inside(await real(folder), at)) return at
  throw new KernelError('refused', OUTSIDE)
}

/** `path` as the file system resolves it, when that is inside `folder`, as `jailed` judges a principal's root; refused otherwise. */
export const jailedTo = (folder: string, path: string): Promise<string> => jailed({ root: folder }, path)

/**
 * Refuses `principal` `doing` what only the owner of the project the kernel serves does, when on a server that project
 * is another's shared with them. It says whose the project is, where `jailed` would only say the folder is not theirs.
 */
export function ownersOnly(principal: Pick<Principal, 'projectOwner'> | undefined, doing: string): void {
  const owner = principal?.projectOwner
  if (owner !== undefined) throw new KernelError('refused', `只有项目所有者${owner}能${doing}`)
}
