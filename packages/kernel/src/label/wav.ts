/**
 * The AI label of a WAV (TC260-PG-202510A): a chunk `AIGC` of its own before the sound, which changes no sample of it. The
 * layout is that of RIFF in IBM and Microsoft's "Multimedia Programming Interface and Data Specifications 1.0" (1991).
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { read, type Carrier } from './bytes'

export async function wav(file: FileHandle, size: number): Promise<Carrier> {
  let label: string | undefined
  let credentials = false
  let sound: number | undefined
  for (let at = 12; at + 8 <= size;) {
    const head = await read(file, at, 8)
    const type = head.toString('latin1', 0, 4)
    const length = head.readUInt32LE(4)
    if (type === 'AIGC') label ??= labelAt((await read(file, at + 8, length)).toString())
    if (type === 'C2PA') credentials = true
    if (type === 'data') sound ??= at
    at += 8 + length + (length % 2)
  }
  const riff = await read(file, 0, 12)
  return {
    ...(label === undefined ? {} : { label }),
    credentials,
    write(value) {
      if (sound === undefined) throw new Error('a WAV without sound')
      const text = Buffer.from(value)
      const chunk = Buffer.concat([Buffer.from('AIGC'), Buffer.alloc(4), text, Buffer.alloc(text.length % 2)])
      chunk.writeUInt32LE(text.length, 4)
      const head = Buffer.from(riff)
      const length = head.readUInt32LE(4)
      // A sound written as it was made stands as the longest there is, its length not known as it started.
      if (length !== 0xffffffff) head.writeUInt32LE(length + chunk.length, 4)
      return [head, [12, sound], chunk, [sound, size]]
    },
  }
}
