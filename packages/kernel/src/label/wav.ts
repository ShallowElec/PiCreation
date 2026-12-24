/**
 * The AI label of a WAV (TC260-PG-202510A): a chunk `AIGC` of its own before the sound, which changes no sample of it. The
 * layout is that of RIFF in IBM and Microsoft's "Multimedia Programming Interface and Data Specifications 1.0" (1991).
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { endOf, heads, read, saysGenerated, startOf, type Carrier } from './bytes'

/** Whether nobody knew a length as it was written, ahead of a sound that was still being made. */
const unknown = (length: number) => length === 0 || length === 0xffffffff

export async function wav(file: FileHandle, size: number): Promise<Carrier> {
  let label: string | undefined
  let credentials = false
  let generated = false
  let sound: { at: number; end: number; open: boolean } | undefined
  let format: number | undefined
  let sizes: number | undefined
  let at = 12
  // Where the last chunk ends, before the byte that pads one of an odd length.
  let end = at
  const headAt = heads(file, 8)
  while (at + 8 <= size) {
    const head = await headAt(at)
    const type = head.toString('latin1', 0, 4)
    const length = head.readUInt32LE(4)
    // A sound of a length not known goes on to the end of the file.
    const open = type === 'data' && unknown(length)
    end = open ? size : at + 8 + length
    if (type === 'AIGC') label ??= labelAt((await read(file, at + 8, length)).toString())
    if (type === 'C2PA') {
      credentials = true
      generated ||= saysGenerated(await read(file, at + 8, length))
    }
    if (type === 'data') sound ??= { at, end, open }
    if (type === 'fmt ') format ??= at + 8
    if (type === 'ds64') sizes ??= at + 8
    at = end + ((end - at) % 2)
  }
  const riff = await read(file, 0, 12)
  const whole = riff.readUInt32LE(4)
  return {
    ...(label === undefined ? {} : { label }),
    credentials,
    generated,
    async seconds() {
      if (!sound || format === undefined) return undefined
      const bytesPerSecond = (await read(file, format + 8, 4)).readUInt32LE(0)
      const from = sound.at + 8
      // An RF64 has the length of its sound, which may be over 4 GB, in a chunk of sizes (EBU Tech 3306).
      const long = sound.open && sizes !== undefined ? Number((await read(file, sizes + 8, 8)).readBigUInt64LE(0)) : 0
      const end = long ? from + long : sound.end
      // One cut short lasts as long as what is there.
      return (Math.min(end, size) - from) / bytesPerSecond
    },
    media() {
      // With the length of the sound not known, that of the whole says nothing: some write it as if there were none.
      const told = !unknown(whole) && !sound?.open
      // Some leave out the byte that pads the last chunk, or do not count it.
      const fits = end <= size && size <= at && (!told || (end <= whole + 8 && whole + 8 <= at))
      if (!fits) throw new Error('a WAV that does not end where its parts do')
      return sound ? [startOf(sound.at + 8, sound.end), endOf(sound.at + 8, sound.end)] : []
    },
    write(value) {
      if (!sound) throw new Error('a WAV without sound')
      const text = Buffer.from(value)
      const chunk = Buffer.concat([Buffer.from('AIGC'), Buffer.alloc(4), text, Buffer.alloc(text.length % 2)])
      chunk.writeUInt32LE(text.length, 4)
      const head = Buffer.from(riff)
      if (!unknown(whole)) head.writeUInt32LE(whole + chunk.length, 4)
      return [head, [12, sound.at], chunk, [sound.at, size]]
    },
  }
}
