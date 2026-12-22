// Reads files of 素材库 for the kernel, one after the other, in a process of its own (`materialsIndexer.ts`), which a
// large or a broken one may take as long as it likes, or end, without the kernel noticing more than a late answer.
import { loadSharp } from '../loadSharp.ts'
import type { IndexerAnswer, IndexerRequest } from '../materialsIndexer.ts'
import { saidIn } from './container.ts'
import { readPicture } from './picture.ts'
import { rightsOf } from './rights.ts'

const sharp = await loadSharp()
// One core at most, of what others leave. A cache would answer for a file that was written over with what it was before.
sharp.concurrency(1)
sharp.cache(false)

const send = (answer: IndexerAnswer) => process.send?.(answer)

/** Why a file could not be read, in words for the person. */
function reasonOf(message: string): string {
  if (/unsupported image format/i.test(message)) return '不支持这种图片'
  if (/pixel limit/i.test(message)) return '图片过大，最多支持 2.6 亿像素'
  if (/no space left/i.test(message)) return '磁盘空间不足，腾出空间后重试'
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
    return { reason: reasonOf(detail), detail }
  }
}

process.on('message', (request: IndexerRequest) => void read(request).then(send))
// The kernel is gone. Leaving in order would wait for the picture being decoded.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'))
send({ ready: true })
