import { open } from 'node:fs/promises'

const invalid = () => Object.assign(new Error('引擎没有返回完整的 WAV 音频，请检查模型文件和磁盘空间'), { code: 'invalid_output' })

/** Both speech engines write PCM WAV. Skip metadata chunks without loading the recording into memory. */
export async function wavDuration(path: string): Promise<number> {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw invalid()
    throw error
  })
  try {
    const { size } = await file.stat()
    const head = Buffer.alloc(16)
    const read = async (at: number, length: number) => {
      if ((await file.read(head, 0, length, at)).bytesRead !== length) throw invalid()
    }
    await read(0, 12)
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE' || head.readUInt32LE(4) + 8 !== size)
      throw invalid()
    let rate = 0
    let block = 0
    for (let at = 12; at + 8 <= size;) {
      await read(at, 8)
      const type = head.toString('latin1', 0, 4)
      const length = head.readUInt32LE(4)
      at += 8
      if (at + length > size) throw invalid()
      if (type === 'fmt ') {
        if (length < 16) throw invalid()
        await read(at, 16)
        const format = head.readUInt16LE(0)
        const channels = head.readUInt16LE(2)
        rate = head.readUInt32LE(4)
        block = head.readUInt16LE(12)
        if ((format !== 1 && format !== 3) || channels * head.readUInt16LE(14) !== block * 8 || rate * block !== head.readUInt32LE(8))
          throw invalid()
      } else if (type === 'data') {
        if (!rate || !block || !length || length % block) throw invalid()
        return length / block / rate
      }
      at += length + (length % 2)
    }
    throw invalid()
  } finally {
    await file.close()
  }
}
