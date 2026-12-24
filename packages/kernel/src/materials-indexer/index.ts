// Reads files of 素材库 for the kernel in a process of its own (`materialsIndexer.ts`), which a large or a broken one may
// take as long as it likes, or end, without the kernel noticing more than a late answer.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { catchFaults } from '../faults.ts'
import { loadSharp } from '../loadSharp.ts'
import type { IndexerAnswer, IndexerNews, IndexerRequest, IndexerWork } from '../materialsIndexer.ts'
import { saidIn } from './container.ts'
import { readPicture } from './picture.ts'
import { rightsOf } from './rights.ts'
import { isWhole } from './whole.ts'

const sharp = await loadSharp()
// One core at most, of what others leave.
sharp.concurrency(1)

const send = (news: IndexerNews) => process.send?.(news)
catchFaults({ log: (fault) => void send({ fault }) })

/** Why a picture could not be read, in words for the person. */
function reasonOf(message: string): string {
  if (/unsupported image format/i.test(message)) return '不支持这种图片'
  if (/pixel limit/i.test(message)) return '图片过大，最多支持 2.6 亿像素'
  return '图片已损坏，无法读取'
}

async function read({ path, small, width, of, squashed }: IndexerRequest): Promise<IndexerAnswer> {
  try {
    const original = of === undefined ? undefined : await saidIn(of)
    if (squashed && !original?.size) throw new Error('nothing tells the shape it had')
    const { xmp, iptc, ...facts } = await readPicture(path, width, small, original)
    return { facts: { ...facts, ...(original ? rightsOf(original.xmp, original.iptc) : rightsOf(xmp, iptc)) } }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // What it says for the system, whose code it leaves out.
    return /no space left/i.test(detail) ? { code: 'ENOSPC', detail } : { reason: reasonOf(detail), detail }
  }
}

async function hash(path: string): Promise<IndexerAnswer> {
  const sha256 = createHash('sha256')
  await pipeline(createReadStream(path, { highWaterMark: 1024 * 1024 }), sha256)
  return { hash: sha256.digest('hex') }
}

async function work(asked: IndexerWork): Promise<IndexerAnswer> {
  if ('read' in asked) return read(asked.read)
  try {
    return 'hash' in asked ? await hash(asked.hash) : { whole: await isWhole(...asked.whole) }
  } catch (error) {
    const { code = 'UNKNOWN', message } = error as NodeJS.ErrnoException
    return { code, detail: message }
  }
}

process.on('message', (asked: IndexerWork) => void work(asked).then((answer) => send({ id: asked.id, answer })))
// The kernel is gone. Leaving in order would wait for the picture being decoded.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'))
send('ready')
