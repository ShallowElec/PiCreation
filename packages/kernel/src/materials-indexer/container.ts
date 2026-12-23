/** What a file says beside its pixels, for one that FFmpeg decoded, which passes little of it on. */
import { open } from 'node:fs/promises'
import { crc32, deflateSync } from 'node:zlib'
import { loadSharp } from '../loadSharp.ts'

export interface Original {
  /** How large its picture shows. */
  size?: { width: number; height: number }
  /** Its colour profile. */
  icc?: Buffer | undefined
  xmp?: string | undefined
  /** Its IPTC records. */
  iptc?: Buffer | undefined
}

/** How much of a file is looked through: its descriptions come near its start, and one of many layers takes gigabytes. */
const LOOKED_THROUGH = 16 * 1024 * 1024

/** The colour profile lying in `bytes`: it begins with its length and has a mark of its own 36 bytes in. */
function profileIn(bytes: Buffer): Buffer | undefined {
  const start = bytes.indexOf('acsp', 36, 'latin1') - 36
  const length = start >= 0 ? bytes.readUInt32BE(start) : 0
  return length >= 128 && start + length <= bytes.length ? bytes.subarray(start, start + length) : undefined
}

/** What the picture file at `path` says. sharp reads that of a HEIC, if not its pixels; in others it lies there as it is. */
export async function saidIn(path: string): Promise<Original> {
  const sharp = await loadSharp()
  const told = await sharp(path)
    .metadata()
    .catch(() => null)
  if (told) return { size: told.autoOrient, icc: told.icc, xmp: told.xmpAsString, iptc: told.iptc }
  const file = await open(path)
  try {
    const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(Math.min(LOOKED_THROUGH, (await file.stat()).size)), { position: 0 })
    const bytes = buffer.subarray(0, bytesRead)
    // A file may have a packet for each picture in it.
    const packets = bytes.toString('latin1').match(/<rdf:RDF[\s\S]*?<\/rdf:RDF>/g) ?? []
    const records = bytes.indexOf('8BIM\x04\x04', 0, 'latin1')
    return {
      icc: profileIn(bytes),
      xmp: Buffer.from(packets.join('\n'), 'latin1').toString(),
      ...(records === -1 ? {} : { iptc: bytes.subarray(records) }),
    }
  } finally {
    await file.close()
  }
}

/** `png`, which has no colour profile, with `icc` as its. */
export function withProfile(png: Buffer, icc: Buffer): Buffer {
  // In a chunk of its own after the header, which comes first and is always 33 bytes long.
  const header = 33
  const chunk = Buffer.concat([Buffer.from('iCCPicc\0\0', 'latin1'), deflateSync(icc)])
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
  length.writeUInt32BE(chunk.length - 4)
  sum.writeUInt32BE(crc32(chunk))
  return Buffer.concat([png.subarray(0, header), length, chunk, sum, png.subarray(header)])
}
