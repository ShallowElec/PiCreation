import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { countModels, findServers, plansFor } from './firstRun'

const GiB = 2 ** 30
const MiB = 2 ** 20

it.each([
  ['no NVIDIA GPU', undefined, []],
  ['4 GB', 4 * GiB, []],
  ['6 GB', 6 * GiB, ['sd15']],
  ['8 GB as a laptop reports it', 8188 * MiB, ['sdxl-turbo', 'sd15']],
  ['12 GB as the card reports it', 12_282 * MiB, ['sdxl', 'sdxl-turbo', 'sd15']],
  ['16 GB', 16 * GiB, ['flux-schnell', 'sdxl', 'sdxl-turbo', 'sd15']],
  ['24 GB', 24_564 * MiB, ['flux-schnell', 'sdxl', 'sdxl-turbo', 'sd15']],
])('with %s the plans that fit come largest first', (_, vram, ids) => {
  expect(plansFor(vram).map((p) => p.id)).toEqual(ids)
})

let dir: string
let server: Server | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-first-run-'))
})
afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
  await rm(dir, { recursive: true, force: true })
})

/** A server answering `/models` with two models and anything else with 404; resolves with its address. */
async function serve(): Promise<string> {
  server = createServer((request, response) => {
    if (request.url !== '/models') return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(['a.safetensors', 'b.safetensors']))
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

/** An address on a port just closed, which refuses the connection as one where nothing runs does. */
async function closedPort(): Promise<string> {
  const gone = createServer()
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve))
  const { port } = gone.address() as AddressInfo
  await new Promise((resolve) => gone.close(resolve))
  return `http://127.0.0.1:${port}`
}

it('finds a tool server that lists its models, and not one that answers otherwise or not at all', async () => {
  const url = await serve()
  const found = await findServers([
    { tool: 'ComfyUI', backend: 'comfyui', url, models: '/models' },
    { tool: 'Stable Diffusion WebUI', backend: 'a1111', url: await closedPort(), models: '/models' },
    { tool: 'Other', backend: 'other', url, models: '/sdapi/v1/sd-models' },
  ])
  expect(found).toEqual([{ tool: 'ComfyUI', backend: 'comfyui', url, models: 2 }])
})

it('counts each model file once, through links as in the Hugging Face cache, and a diffusers folder as one', async () => {
  await mkdir(join(dir, 'blobs'))
  await writeFile(join(dir, 'blobs/abc'), 'weights')
  await mkdir(join(dir, 'models/loras'), { recursive: true })
  await writeFile(join(dir, 'models/loras/film.safetensors'), '')
  await writeFile(join(dir, 'models/loras/notes.txt'), '')
  await symlink(join(dir, 'blobs/abc'), join(dir, 'models/loras/linked.safetensors'))
  await mkdir(join(dir, 'models/sdxl/unet'), { recursive: true })
  await writeFile(join(dir, 'models/sdxl/model_index.json'), '{}')
  await writeFile(join(dir, 'models/sdxl/unet/diffusion_pytorch_model.safetensors'), '')
  expect(await countModels(join(dir, 'models'))).toBe(3)
})
