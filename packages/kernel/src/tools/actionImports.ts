import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { BUNDLE_LIMIT } from '../bundle'
import type { CatalogueEntry } from '../shared/catalogue'
import { inWords, worded } from '../shared/reason'
import { absolutePath, KernelError, PATH_KEYWORD } from '../shared/rpc'
import type { ToolContext } from './registry'

const INLINE_LIMIT = 20 * 1024 * 1024

// Buffer.from accepts stray characters and silently truncates malformed input. Check before allocating the bytes.
const base64 = z
  .string()
  .max(4 * Math.ceil(INLINE_LIMIT / 3), { abort: true })
  .regex(/^[a-zA-Z0-9+/]+={0,2}$/)
  .refine((text) => text.length % 4 === 0 && Buffer.byteLength(text, 'base64') <= INLINE_LIMIT)
  .meta({ writeOnly: true, description: 'Base64 file contents, up to 20 MiB decoded. Do not include a data URL prefix.' })

const path = absolutePath('文件')
  .refine((value) => !value.includes('\0') && (process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(value)))
  .meta({ writeOnly: true, [PATH_KEYWORD]: true, description: 'Absolute file path on the desktop owner’s computer. Local tokens only.' })

export const importArgs = z.union([z.strictObject({ base64 }), z.strictObject({ path })])

interface Uploads {
  image(bytes: Uint8Array): Promise<string>
  media(body: AsyncIterable<Uint8Array>): Promise<string>
}

async function* inline(bytes: Uint8Array) {
  yield bytes
}

/** Read only the descriptor we checked. Opening a pipe must not wait for a writer before we can turn it away. */
async function fromFile(path: string, image: boolean, signal: AbortSignal, uploads: Uploads): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size) throw new KernelError('invalid', 'Choose a non-empty regular file.')
    if (stat.size > BUNDLE_LIMIT) throw new KernelError('invalid', 'Choose a file smaller than 4 GiB.')
    if (image) return await uploads.image(await file.readFile({ signal }))
    // The route prepares its temporary file first. Do not start an abortable stream before it has a reader.
    async function* chunks() {
      signal.throwIfAborted()
      const stream = file.createReadStream({ autoClose: false, end: stat.size - 1, signal })
      yield* stream
      if (stream.bytesRead !== stat.size) throw new KernelError('conflict', 'The file changed during import. Send it again.')
    }
    return await uploads.media(chunks())
  } finally {
    await file.close()
  }
}

/** The same two uploads as the page. Only the resulting project asset id can be passed to another action. */
export async function importAction(
  entry: CatalogueEntry,
  args: unknown,
  { principal, local, signal }: Pick<ToolContext, 'principal' | 'local' | 'signal'>,
  uploads: Uploads,
): Promise<{ id: string }> {
  const image = entry.id === 'upload.assets'
  if (!image && entry.id !== 'upload.media') throw new KernelError('invalid', 'Use upload.assets or upload.media.')
  if (!principal?.scopes.includes('edit')) throw new KernelError('forbidden', 'Importing a file needs edit access.')
  const parsed = importArgs.safeParse(args)
  if (!parsed.success) throw new KernelError('invalid', 'Give either base64 (up to 20 MiB decoded) or an absolute local path, not both.')
  const source = parsed.data
  if (
    'path' in source &&
    (!local ||
      (principal.kind !== 'owner' && principal.kind !== 'agent') ||
      principal.root !== undefined ||
      principal.account !== undefined ||
      !principal.scopes.includes('own'))
  )
    throw new KernelError('forbidden', 'A path needs the desktop owner’s local token with own access. Send base64 instead.')
  try {
    signal.throwIfAborted()
    if ('path' in source) return { id: await fromFile(source.path, image, signal, uploads) }
    const bytes = Buffer.from(source.base64, 'base64')
    return { id: image ? await uploads.image(bytes) : await uploads.media(inline(bytes)) }
  } catch (error) {
    if (signal.aborted) throw new KernelError('refused', 'Import cancelled.')
    // System errors include file names; even the detail or cause could end up in the tool result or the log.
    if (error instanceof KernelError) throw new KernelError(error.code, worded(error).message)
    const reason = error instanceof Error && 'code' in error ? inWords({ code: error.code }) : undefined
    throw new KernelError('refused', reason ?? 'Could not import the file. Check its format and read permissions.')
  }
}
