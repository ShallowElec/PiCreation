import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { download } from './download'

const CHUNK = 8
const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const sha256 = createHash('sha256').update(content).digest('hex')
let dir: string
let server: Server
let url: string
const ranges: string[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-download-'))
  ranges.length = 0
  server = createServer((request, response) => {
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-length': content.length })
      response.end()
      return
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')!.map(Number) as [number, number, number]
    ranges.push(`${start}-${end}`)
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` })
    response.end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`
})
afterEach(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})

describe('download', () => {
  it('fetches only the chunks an earlier attempt did not finish, and checks the whole file', async () => {
    const target = join(dir, 'model.safetensors')
    await writeFile(`${target}.part`, Buffer.concat([content.subarray(0, 16), Buffer.alloc(content.length - 16)]))
    await writeFile(`${target}.part.json`, JSON.stringify({ size: content.length, chunk: CHUNK, sha256, done: [0, 1] }))
    await download({ urls: [url], target, size: content.length, sha256 }, new AbortController().signal, () => {}, { chunk: CHUNK })
    expect(ranges.sort()).toEqual(['16-23', '24-31', '32-35'])
    expect(await readFile(target)).toEqual(content)
    await expect(stat(`${target}.part.json`)).rejects.toThrow()
  })

  it('asks the server for the size when it is not given', async () => {
    const target = join(dir, 'uv.tar.gz')
    const totals: (number | undefined)[] = []
    await download({ urls: [url], target, sha256 }, new AbortController().signal, (_, total) => totals.push(total), { chunk: CHUNK })
    expect(await readFile(target)).toEqual(content)
    expect(totals.at(-1)).toBe(content.length)
  })

  it('refuses a file whose checksum is wrong and keeps nothing of it', async () => {
    const target = join(dir, 'model.safetensors')
    const wrong = 'f'.repeat(64)
    await expect(
      download({ urls: [url], target, size: content.length, sha256: wrong }, new AbortController().signal, () => {}, { chunk: CHUNK }),
    ).rejects.toThrow('SHA-256')
    for (const path of [target, `${target}.part`, `${target}.part.json`]) await expect(stat(path)).rejects.toThrow()
  })
})
