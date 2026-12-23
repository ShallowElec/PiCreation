/** For the tests of 素材库: one that finds in its files what a test says, and files for it to take. */
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { sha256Of } from '../download'
import { isWhole } from '../materials-indexer/whole'
import { MATERIAL_FORMATS, type MaterialDetail } from '../shared/materials'
import { Materials, type FileFacts, type MaterialsIndexer } from './materials'

/** What reading each file finds, by its name, or why it cannot be read. */
export const facts = new Map<string, FileFacts | Error | Promise<FileFacts>>()
/** What each file says it was made with, by its name. */
export const made = new Map<string, MaterialDetail['made']>()
/** The files read so far, and those of linked folders hashed, by name, in turn. */
export const reads: string[] = []
export const hashed: string[] = []

/** How a file of each kind begins. Its name follows, so that no two are alike and the reader below knows them apart. */
const HEAD: Record<string, string> = {
  '.png': '\x89PNG',
  '.mp4': '\0\0\0\x14ftypisom\0\0\0\0isom',
  '.wav': 'RIFF\0\0\0\0WAVE',
  '.txt': 'text ',
}

/** The bytes of a file called `name`, or of one that was called `text` when it was made. */
export const bytesOf = (name: string, text = name) => Buffer.concat([Buffer.from(HEAD[extname(name)] ?? '', 'latin1'), Buffer.from(text)])

/** The name the file at `path` was made with, which follows its head. */
const nameOf = (path: string) => {
  const bytes = readFileSync(path)
  const head = Object.values(HEAD).find((known) => bytes.subarray(0, known.length).equals(Buffer.from(known, 'latin1'))) ?? ''
  return bytes.subarray(head.length).toString()
}

/** Reads the files of `kinds`, `atOnce` at a time. */
const reader = (atOnce: number, ...kinds: string[]): MaterialsIndexer => ({
  formats: Object.keys(MATERIAL_FORMATS).filter((format) => kinds.includes(MATERIAL_FORMATS[format]!.kind)),
  atOnce,
  width: 512,
  async read(path, small, width = 512) {
    const name = nameOf(path)
    reads.push(name)
    const found = (await facts.get(name)) ?? {}
    if (found instanceof Error) throw found
    if (small) await writeFile(small, `${width === 512 ? 'small' : 'wide'} ${name}`)
    return found
  },
})

/** The library in `folder`, with `options` other than those of the stand-ins. */
export async function openLibrary(folder: string, options: Partial<ConstructorParameters<typeof Materials>[0]> = {}): Promise<Materials> {
  const library = new Materials({
    dir: folder,
    own: folder,
    indexers: [reader(1, 'image'), reader(2, 'video', 'audio')],
    hash: (path) => {
      hashed.push(basename(path))
      return sha256Of(path)
    },
    whole: isWhole,
    projects: () => Promise.resolve([]),
    made: (path) => Promise.resolve(made.get(nameOf(path)) ?? null),
    dropped: () => Promise.resolve(),
    changed: () => {},
    warn: () => {},
    ...options,
  })
  await library.open()
  return library
}
