import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { GatewayLink } from '../gatewayLink'
import type { KernelParts } from '../parts'
import type { Principal } from '../shared/auth'
import type { SiteStep } from '../shared/sites'
import { SiteRegistry } from '../sites/registry'
import { sitesRoutes } from './sites'

/** Site `hub`, whose page `https://hub.example/m/<id>` offers the files its API lists. */
const HUB = {
  schemaVersion: 1,
  id: 'hub',
  name: 'Hub',
  home: 'https://hub.example/',
  hosts: ['hub.example'],
  pages: [
    {
      id: 'model',
      match: { hostname: 'hub.example', pathname: '/m/:id' },
      requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
      offer: {
        card: { name: '{{model.name}}' },
        files: { each: 'model.files[]', as: 'f', name: '{{f}}', path: '{{params.id}}/{{f}}', url: 'https://hub.example/files/{{f}}' },
      },
    },
  ],
}
const PERSON: Principal = { id: 'd', name: '阿明', kind: 'person', scopes: ['sites'], account: 'a', createdAt: 0, expiresAt: null }

let dir = ''
afterEach(() => rm(dir, { recursive: true, force: true }))

/**
 * A project kernel's sites calls on a server, whose gateway keeps offers in `kept` as `Lifecycle` does; what it sends the
 * worker to download goes to `sent`.
 */
function kernelOn(file: string, kept: Map<string, string>, sent: unknown[]) {
  const sites = new SiteRegistry(() => undefined)
  sites.read({ list: () => [{ plugin: 'test.hub', data: { file: 'hub.json' } }], fileOf: async () => file } as never)
  const gateway = {
    ask: async (op: string, ask: { account: string; id: string; offer?: string }) => {
      if (op !== 'keepOffer') return kept.get(`${ask.account} ${ask.id}`) ?? null
      kept.set(`${ask.account} ${ask.id}`, ask.offer!)
      return null
    },
  }
  return sitesRoutes({
    sites,
    library: { list: () => [] },
    plugins: {},
    logs: { add: () => undefined },
    base: '',
    serverDownload: async (request: unknown) => (sent.push(request), { id: 'd1', requested: false }),
    machines: { machine: () => ({ serverInfo: () => ({ online: true, view: null }) }) },
    gateway: gateway as unknown as GatewayLink,
  } as unknown as KernelParts)
}

it('downloads, on a kernel of a person’s, the offer of a page another kernel of theirs read, as the gateway keeps it', async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-sites-'))
  const file = join(dir, 'hub.json')
  await writeFile(file, JSON.stringify(HUB))
  const [kept, sent] = [new Map<string, string>(), [] as unknown[]]
  const answers = { model: { status: 200, body: { name: '像素', files: ['pixel.safetensors'] } } }
  const step = (await kernelOn(file, kept, sent).siteStep('hub', 'https://hub.example/m/1', answers, { principal: PERSON })) as SiteStep
  if (!('offer' in step)) throw new Error('no offer')
  const other = kernelOn(file, kept, sent)
  const result = await other.downloadModel({ offer: step.offer.id, files: [step.offer.files[0]!.id] }, { principal: PERSON })
  expect([result, sent]).toEqual([
    { queued: ['d1'], already: [], requested: [] },
    [expect.objectContaining({ urls: ['https://hub.example/files/pixel.safetensors'], file: 'hub/1/pixel.safetensors' })],
  ])
})
