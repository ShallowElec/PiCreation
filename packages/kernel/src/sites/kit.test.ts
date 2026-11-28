import { readSite, type Site } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { isDownloadStart, type SiteAnswer } from '../shared/sites'
import { matchPage, shellRule, step, type KitOffer } from './kit'

const SHA = 'AB'.repeat(32)

function site(rule: object): Site {
  const read = readSite({ schemaVersion: 1, id: 'hub', name: 'Hub', home: 'https://hub.example/', hosts: ['hub.example'], ...rule })
  if (!read.ok) throw new Error(read.reason)
  return read.site
}

const files = (changes: object = {}) => ({
  each: 'model.files[]',
  as: 'f',
  name: '{{f.name}}',
  path: '{{f.path}}',
  url: '{{f.url}}',
  size: '{{f.size}}',
  sha256: '{{f.sha}}',
  ...changes,
})

/** A site whose page /m/<id> is described by one request, `model`. */
const oneRequest = (offer: object = {}, more: object = {}, rule: object = {}) =>
  site({
    ...rule,
    pages: [
      {
        id: 'model',
        match: { hostname: 'hub.example', pathname: '/m/:id' },
        requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
        offer: { card: { name: '{{model.name}}' }, files: files(), ...offer },
        ...more,
      },
    ],
  })

/** Steps through a page, answering each request from `answer`; the final step and the names fetched per round. */
async function drive(rule: Site, url: string, answer: (name: string, url: string) => SiteAnswer) {
  const match = matchPage([rule], url)
  if (!match) throw new Error(`${url} is no page of ${rule.id}`)
  const answers: Record<string, SiteAnswer> = {}
  const rounds: string[][] = []
  for (;;) {
    const next = await step(rule, match, answers)
    if (!('fetch' in next)) return { next, rounds }
    rounds.push(next.fetch.map((r) => r.name))
    for (const r of next.fetch) answers[r.name] = answer(r.name, r.url)
  }
}

async function offerOf(rule: Site, body: unknown, url = 'https://hub.example/m/1'): Promise<KitOffer> {
  const { next } = await drive(rule, url, () => ({ status: 200, body }))
  if (!('offer' in next)) throw new Error('no offer')
  return next.offer
}

describe('matchPage and step', () => {
  const hub = site({
    pages: [
      {
        id: 'repo',
        match: { hostname: 'hub.example', pathname: '/:owner/:name{/tree/:tree}?{/blob/:blob}?{/*}?' },
        except: { owner: ['docs', 'api'] },
        requests: {
          model: {
            url: 'https://hub.example/api/models/{{params.owner|uri}}/{{params.name|uri}}{{params.tree|default:params.blob|uri|prefix:/revision/}}?blobs=true',
          },
        },
        offer: { card: { name: '{{model.id}}' }, files: files() },
      },
    ],
  })

  it.each([
    ['https://hub.example/a/b', 'https://hub.example/api/models/a/b?blobs=true'],
    ['https://hub.example/a/b/discussions', 'https://hub.example/api/models/a/b?blobs=true'],
    ['https://hub.example/a/b/tree/v1.0', 'https://hub.example/api/models/a/b/revision/v1.0?blobs=true'],
    [
      'https://hub.example/a/b/blob/refs%2Fpr%2F1/unet/x.safetensors',
      'https://hub.example/api/models/a/b/revision/refs%2Fpr%2F1?blobs=true',
    ],
    ['https://www.hub.example/a/b', null],
    ['https://hub.example/docs/b', null],
    ['https://hub.example/a', null],
    ['http://hub.example/a/b', null],
    ['https://hub.example.evil.example/a/b', null],
  ])('matches model pages and renders their requests: %s', async (url, request) => {
    const match = matchPage([hub], url)
    expect(match && (await step(hub, match, {}))).toEqual(request && { fetch: [{ name: 'model', url: request }] })
  })

  it('returns capture for a capture page', async () => {
    const rule = site({
      downloads: ['/dl/*'],
      pages: [{ id: 'model', match: { hostname: 'hub.example', pathname: '/m/:id' }, capture: true }],
    })
    const url = 'https://hub.example/m/1'
    expect(await drive(rule, url, () => ({ status: 200, body: {} }))).toEqual({ next: { capture: { page: url } }, rounds: [] })
  })

  it('returns the requests a later round needs only once their answers are in', async () => {
    const rule = site({
      pages: [
        {
          id: 'model',
          match: { hostname: 'hub.example', pathname: '/m/:id' },
          requests: {
            model: { url: 'https://hub.example/api/models/{{params.id}}' },
            stats: { url: 'https://hub.example/api/stats/{{params.id}}' },
            version: { url: 'https://hub.example/api/versions/{{model.latest}}?n={{stats.count}}', after: ['model', 'stats'] },
          },
          offer: { card: { name: '{{model.name}} {{version.name}}' }, files: files({ each: 'version.files[]' }) },
        },
      ],
    })
    const bodies: Record<string, unknown> = { model: { name: 'M', latest: 7 }, stats: { count: 2 }, version: { name: 'v7', files: [] } }
    const fetched: string[] = []
    const { next, rounds } = await drive(rule, 'https://hub.example/m/1', (name, url) => {
      fetched.push(url)
      return { status: 200, body: bodies[name] }
    })
    expect(rounds).toEqual([['model', 'stats'], ['version']])
    expect(fetched.at(-1)).toBe('https://hub.example/api/versions/7?n=2')
    expect(next).toMatchObject({ offer: { card: { name: 'M v7' } } })
  })

  it("lets a later round's request use a binding made from an earlier answer", async () => {
    const rule = site({
      pages: [
        {
          id: 'model',
          match: { hostname: 'hub.example', pathname: '/m/:id' },
          requests: {
            model: { url: 'https://hub.example/api/models/{{params.id}}' },
            images: { url: 'https://hub.example/api/images?version={{version.id}}', after: ['model'] },
          },
          let: { version: { from: 'model.versions[]', where: { id: '{{query.v|number}}' }, fallback: 'first' } },
          offer: { card: { name: '{{model.name}} {{images.title}}' }, files: files({ each: 'version.files[]' }) },
        },
      ],
    })
    const bodies: Record<string, unknown> = {
      model: { name: 'M', versions: [{ id: 7 }, { id: 9, files: [] }] },
      images: { title: 'pictures' },
    }
    const fetched: string[] = []
    const { next } = await drive(rule, 'https://hub.example/m/1?v=9', (name, url) => {
      fetched.push(url)
      return { status: 200, body: bodies[name] }
    })
    expect(fetched.at(-1)).toBe('https://hub.example/api/images?version=9')
    expect(next).toMatchObject({ offer: { card: { name: 'M pictures' } } })
  })

  it.each([404, 500, 0])('gives none when a required answer failed with %i', async (status) => {
    const { next } = await drive(oneRequest(), 'https://hub.example/m/1', () => ({ status, body: { name: 'M', files: [] } }))
    expect(next).toEqual({ none: true })
  })

  it('refuses an answer larger than 8 MiB', async () => {
    const huge = { name: 'x'.repeat(8 * 1024 * 1024) }
    await expect(offerOf(oneRequest(), huge)).rejects.toThrow('超过 8 MiB')
  })

  it('gives none for a request whose URL an answer takes off the site', async () => {
    const rule = site({
      pages: [
        {
          id: 'model',
          match: { hostname: 'hub.example', pathname: '/m/:id' },
          requests: { model: { url: 'https://hub.example/api/{{params.id}}' }, next: { url: '{{model.next}}', after: ['model'] } },
          offer: { card: { name: 'x' }, files: files() },
        },
      ],
    })
    const { next } = await drive(rule, 'https://hub.example/m/1', () => ({ status: 200, body: { next: 'https://evil.example/steal' } }))
    expect(next).toEqual({ none: true })
  })
})

describe('offers', () => {
  const file = (f: object) => ({ name: 'x.safetensors', path: 'a/x.safetensors', url: 'https://hub.example/f/x.safetensors', ...f })

  it.each([
    ['a file on the site', {}, 'hub/a/x.safetensors'],
    ['a file on a subdomain', { url: 'https://cdn.hub.example/x.safetensors' }, 'hub/a/x.safetensors'],
    ['a model extension in capitals', { path: 'a/X.SafeTensors' }, 'hub/a/X.SafeTensors'],
    ['a file off the site', { url: 'https://evil.example/x.safetensors' }, null],
    ['a host that only starts like the site', { url: 'https://hub.example.evil.example/x.safetensors' }, null],
    ['plain http', { url: 'http://hub.example/x.safetensors' }, null],
    ['a URL with a user name', { url: 'https://me:pw@hub.example/x.safetensors' }, null],
    ['a path that climbs out', { path: '../other/x.safetensors' }, null],
    ['a path that climbs out midway', { path: 'a/../../x.safetensors' }, null],
    ['a segment Windows reads as ..', { path: '.. /x.safetensors' }, null],
    ['an absolute path', { path: '/etc/x.safetensors' }, null],
    ['a backslash path', { path: 'a\\..\\..\\x.safetensors' }, null],
    ['a drive', { path: 'C:x.safetensors' }, null],
    ['an empty segment', { path: 'a//x.safetensors' }, null],
    ['a file that is not a model', { path: 'a/README.md' }, null],
    ['a JSON file outside a group', { path: 'a/config.json' }, null],
  ])('drops files that are off the site, escape its folder or are not model files: %s', async (_, f, path) => {
    const offer = await offerOf(oneRequest(), { name: 'M', files: [file(f)] })
    expect(offer.files.map((o) => o.path)).toEqual(path ? [path] : [])
  })

  it('keeps well-formed sizes and hashes, lower-cased, and leaves out the rest', async () => {
    const offer = await offerOf(oneRequest(), {
      name: 'M',
      files: [
        file({ path: 'a.safetensors', size: 12, sha: SHA }),
        file({ path: 'b.safetensors', size: -1, sha: 'abc' }),
        file({ path: 'c.safetensors', size: 1.5, sha: SHA.slice(1) }),
      ],
    })
    expect(offer.files.map(({ size, sha256 }) => ({ size, sha256 }))).toEqual([
      { size: 12, sha256: SHA.toLowerCase() },
      { size: undefined, sha256: undefined },
      { size: undefined, sha256: undefined },
    ])
  })

  it('maps kinds with cases and tables', async () => {
    const rule = oneRequest(
      {
        architecture: '{{model.base|table:bases}}',
        files: files({
          kind: [
            { when: { type: 'VAE' }, value: 'vae' },
            { when: { type: ['Model', 'Pruned Model'] }, value: '{{model.type|table:kinds}}' },
            { when: { type: { exists: true } }, value: 'not-a-kind' },
          ],
        }),
      },
      {},
      { tables: { kinds: { LORA: 'lora' }, bases: { 'SDXL 1.0': 'sdxl' } } },
    )
    const offer = await offerOf(rule, {
      name: 'M',
      type: 'LORA',
      base: 'SDXL 1.0',
      files: ['VAE', 'Model', 'Pruned Model', 'Training Data', undefined].map((type, i) => file({ path: `${i}.safetensors`, type })),
    })
    expect(offer.architecture).toBe('sdxl')
    expect(offer.files.map((f) => f.kind)).toEqual(['vae', 'lora', 'lora', undefined, undefined])
  })

  it.each([
    ['?version=2', 'v2'],
    ['?version=9', 'v3'],
    ['', 'v3'],
  ])('binds the version the page names, else the first: %s', async (query, version) => {
    const rule = oneRequest(
      { card: { name: '{{model.name}} {{version.name}}' }, files: files({ each: 'version.files[]' }) },
      { let: { version: { from: 'model.versions[]', where: { id: '{{query.version|number}}' }, fallback: 'first' } } },
    )
    const offer = await offerOf(
      rule,
      {
        name: 'M',
        versions: [
          { id: 3, name: 'v3' },
          { id: 2, name: 'v2' },
        ],
      },
      `https://hub.example/m/1${query}`,
    )
    expect(offer.card.name).toBe(`M ${version}`)
  })

  it.each([
    [{ lte: 1 }, 'one'],
    [{ gte: 1 }, 'two'],
    [{ gte: 1, lte: 1 }, 'one'],
    [{ lte: -1 }, undefined],
  ])('binds the first item whose number is within %j, never a number written as text', async (level, chosen) => {
    const rule = oneRequest(
      { card: { name: '{{model.name}}', notes: '{{image.name}}' } },
      { let: { image: { from: 'model.images[]', where: { level } } } },
    )
    const offer = await offerOf(rule, {
      name: 'M',
      files: [],
      images: [
        { level: '1', name: 'text' },
        { level: 2, name: 'two' },
        { level: 1, name: 'one' },
        { level: 0, name: 'zero' },
      ],
    })
    expect(offer.card.notes).toBe(chosen)
  })

  it('makes the card, resolving a relative cover and leaving out blank trigger words', async () => {
    const rule = oneRequest({
      page: 'https://hub.example/m/{{model.id}}',
      ref: { repo: '{{model.id}}' },
      card: {
        name: '{{model.name}}',
        cover: '{{model.cover}}',
        coverBase: 'https://hub.example/m/{{model.id}}/resolve/',
        triggerWords: [{ $each: 'model.words', do: '{{item|trim}}' }],
        licence: '{{model.licence}}',
      },
      files: files({ ref: { path: '{{f.path}}' } }),
    })
    const offer = await offerOf(rule, { id: 7, name: 'M', cover: 'img/a.png', words: ['pixel art, ', ' , ', 'retro'], files: [file({})] })
    expect(offer).toMatchObject({
      site: 'hub',
      page: 'https://hub.example/m/7',
      card: { name: 'M', cover: 'https://hub.example/m/7/resolve/img/a.png', triggerWords: ['pixel art', 'retro'] },
      files: [{ ref: { repo: '7', path: 'a/x.safetensors' } }],
    })
    expect(offer.card).not.toHaveProperty('licence')
  })

  it('lists only safe examples with their fields', async () => {
    const examples = {
      each: 'model.images[]',
      as: 'e',
      where: { level: 1 },
      picture: '{{e.url}}',
      fields: { prompt: '{{e.prompt}}', seed: '{{e.seed}}', cfg: '{{e.cfg}}', size: '{{e.size}}', height: '{{e.height}}' },
      resources: [
        { each: 'e.made[]', as: 'r', name: '{{r.name}}', kind: '{{r.kind}}', ref: { version: '{{r.version}}' } },
        {
          each: 'e.hashes[]',
          as: 'r',
          name: '{{r.name}}',
          kind: '{{r.kind}}',
          weight: '{{r.weight}}',
          sha256: '{{r.sha}}',
          autov2: '{{r.short}}',
        },
      ],
    }
    const rule = oneRequest({}, { examples })
    const picture = (n: number, more: object) => ({ url: `https://img.example/${n}.png`, level: 1, prompt: `cat ${n}`, ...more })
    const offer = await offerOf(rule, {
      name: 'M',
      files: [file({})],
      images: [
        picture(1, {
          seed: '42',
          cfg: 6.5,
          size: '512x768',
          made: [
            { name: 'Base', kind: 'model', version: 7 },
            { name: 'Emb', kind: 'embedding' },
          ],
        }),
        picture(2, { level: 4 }),
        picture(3, { prompt: ' ' }),
        picture(4, { url: 'http://img.example/4.png' }),
        picture(5, { size: '512x768', height: 640, hashes: [{ name: 'Ink', kind: 'lora', weight: '0.6', sha: SHA, short: 'not hex' }] }),
      ],
    })
    expect(offer.examples).toEqual([
      {
        index: 0,
        picture: 'https://img.example/1.png',
        fields: { prompt: 'cat 1', seed: 42, cfg: 6.5, width: 512, height: 768 },
        resources: [{ name: 'Base', kind: 'model', ref: { version: '7' } }],
      },
      {
        index: 1,
        picture: 'https://img.example/5.png',
        fields: { prompt: 'cat 5', width: 512, height: 640 },
        resources: [{ name: 'Ink', kind: 'lora', weight: 0.6, sha256: SHA.toLowerCase(), ref: {} }],
      },
    ])
  })
})

describe('groups', () => {
  /** A rule with these group strategies over a listing of files by name, each in the folder `into` of the site's folder. */
  const grouped = (groups: string[]) => oneRequest({ groups })
  const listing = (names: string[], into = 'r/') => ({
    name: 'M',
    files: names.map((n) => ({ name: n, path: `${into}${n}`, url: `https://hub.example/f/${n}` })),
  })
  const shown = (offer: KitOffer) => ({
    alone: offer.files.map((f) => f.name),
    groups: offer.groups.map((g) => ({ name: g.name, files: g.files.map((f) => f.name), folder: g.folder })),
  })

  it('groups a diffusers repo into one folder, a pipeline inside it into another, and the weights diffusers loads', async () => {
    const offer = await offerOf(
      grouped(['diffusers']),
      listing([
        'README.md',
        'config.json',
        'single.safetensors',
        'model_index.json',
        'unet/config.json',
        'unet/diffusion_pytorch_model.safetensors',
        'unet/diffusion_pytorch_model.fp16.safetensors',
        'unet/model.onnx',
        'unet/openvino_model.bin',
        'text_encoder/config.json',
        'text_encoder/model.fp16.safetensors',
        'text_encoder_2/config.json',
        'text_encoder_2/model-00001-of-00001.safetensors',
        'text_encoder_2/model.safetensors.index.json',
        'text_encoder_2/model.safetensors.index.fp16.json',
        'text_encoder_2/pytorch_model-00001-of-00001.bin',
        'text_encoder_2/pytorch_model.bin.index.json',
        'tokenizer/tokenizer_config.json',
        'tokenizer/vocab.txt',
        'tokenizer/spiece.model',
        'refiner/model_index.json',
        'refiner/unet/config.json',
        'refiner/unet/diffusion_pytorch_model.safetensors',
      ]),
    )
    expect(shown(offer)).toEqual({
      alone: [
        'single.safetensors',
        'unet/diffusion_pytorch_model.safetensors',
        'unet/diffusion_pytorch_model.fp16.safetensors',
        'text_encoder/model.fp16.safetensors',
        'text_encoder_2/model-00001-of-00001.safetensors',
        'refiner/unet/diffusion_pytorch_model.safetensors',
      ],
      groups: [
        {
          name: 'M',
          files: [
            'model_index.json',
            'unet/config.json',
            'unet/diffusion_pytorch_model.safetensors',
            'text_encoder/config.json',
            'text_encoder/model.fp16.safetensors',
            'text_encoder_2/config.json',
            'text_encoder_2/model-00001-of-00001.safetensors',
            'text_encoder_2/model.safetensors.index.json',
            'tokenizer/tokenizer_config.json',
            'tokenizer/vocab.txt',
            'tokenizer/spiece.model',
          ],
          folder: 'hub/r',
        },
        {
          name: 'refiner',
          files: ['refiner/model_index.json', 'refiner/unet/config.json', 'refiner/unet/diffusion_pytorch_model.safetensors'],
          folder: 'hub/r/refiner',
        },
      ],
    })
  })

  it.each<[string, string[], string, string[] | undefined]>([
    [
      'a subfolder with no component config, as SD 3.5 has ComfyUI’s text encoders, is no component',
      ['model_index.json', 'vae/config.json', 'vae/diffusion_pytorch_model.safetensors', 'text_encoders/clip_g.safetensors'],
      'r/',
      ['model_index.json', 'vae/config.json', 'vae/diffusion_pytorch_model.safetensors'],
    ],
    [
      'a component with pickled weights only, as older folders have, takes them',
      ['model_index.json', 'unet/config.json', 'unet/diffusion_pytorch_model.bin', 'unet/openvino_model.bin'],
      'r/',
      ['model_index.json', 'unet/config.json', 'unet/diffusion_pytorch_model.bin'],
    ],
    [
      'an index at the top of the site’s folder, which would make every model of the site one, makes no group',
      ['model_index.json', 'unet/config.json', 'unet/diffusion_pytorch_model.safetensors'],
      '',
      undefined,
    ],
  ])('groups a diffusers folder by its components: %s', async (_, names, into, group) => {
    const offer = await offerOf(grouped(['diffusers']), listing(names, into))
    expect(shown(offer).groups.map((g) => g.files)).toEqual(group ? [group] : [])
  })

  it.each<[string, string[], string[]]>([
    [
      'every component has fp16 weights, so it takes only those and the index of their parts',
      [
        'unet/diffusion_pytorch_model.safetensors',
        'unet/diffusion_pytorch_model.fp16.safetensors',
        'unet/diffusion_pytorch_model.non_ema.safetensors',
        'text_encoder/model.safetensors',
        'text_encoder/model.fp16.safetensors',
        'text_encoder/pytorch_model.fp16.bin',
        'transformer/diffusion_pytorch_model-00001-of-00001.safetensors',
        'transformer/diffusion_pytorch_model.safetensors.index.json',
        'transformer/diffusion_pytorch_model.fp16-00001-of-00001.safetensors',
        'transformer/diffusion_pytorch_model.safetensors.index.fp16.json',
      ],
      [
        'unet/diffusion_pytorch_model.fp16.safetensors',
        'text_encoder/model.fp16.safetensors',
        'transformer/diffusion_pytorch_model.fp16-00001-of-00001.safetensors',
        'transformer/diffusion_pytorch_model.safetensors.index.fp16.json',
      ],
    ],
    [
      'one component has none, so it keeps full precision',
      [
        'unet/diffusion_pytorch_model.safetensors',
        'unet/diffusion_pytorch_model.fp16.safetensors',
        'vae/diffusion_pytorch_model.safetensors',
      ],
      ['unet/diffusion_pytorch_model.safetensors', 'vae/diffusion_pytorch_model.safetensors'],
    ],
    [
      'a component has fp16 only as pickled weights beside safetensors, so it keeps full precision',
      ['unet/diffusion_pytorch_model.fp16.safetensors', 'text_encoder/model.safetensors', 'text_encoder/pytorch_model.fp16.bin'],
      ['unet/diffusion_pytorch_model.fp16.safetensors', 'text_encoder/model.safetensors'],
    ],
  ])('takes a diffusers folder’s weights by their variant: %s', async (_, weights, taken) => {
    const configs = [...new Set(weights.map((w) => `${w.split('/')[0]}/config.json`))]
    const offer = await offerOf(grouped(['diffusers']), listing(['model_index.json', ...configs, ...weights]))
    const files = shown(offer).groups.map((g) => g.files)[0] ?? []
    expect(files.filter((f) => weights.includes(f))).toEqual(taken)
    expect(files).toEqual(expect.arrayContaining(['model_index.json', ...configs]))
  })

  it.each([
    [
      'a set with its index',
      ['m-00001-of-00002.safetensors', 'm-00002-of-00002.safetensors', 'm.safetensors.index.json'],
      [{ name: 'm.safetensors', files: ['m-00001-of-00002.safetensors', 'm-00002-of-00002.safetensors', 'm.safetensors.index.json'] }],
      [],
    ],
    [
      'pickled parts',
      ['pytorch_model-00001-of-00002.bin', 'pytorch_model-00002-of-00002.bin', 'pytorch_model.bin.index.json'],
      [
        {
          name: 'pytorch_model.bin',
          files: ['pytorch_model-00001-of-00002.bin', 'pytorch_model-00002-of-00002.bin', 'pytorch_model.bin.index.json'],
        },
      ],
      [],
    ],
    [
      'a variant, whose index names the variant last',
      ['m.fp16-00001-of-00001.safetensors', 'm.safetensors.index.fp16.json'],
      [{ name: 'm.fp16.safetensors', files: ['m.fp16-00001-of-00001.safetensors', 'm.safetensors.index.fp16.json'] }],
      [],
    ],
    [
      'a set missing a part, whose parts stay files and whose index goes',
      ['m-00001-of-00003.safetensors', 'm-00003-of-00003.safetensors', 'm.safetensors.index.json'],
      [],
      ['m-00001-of-00003.safetensors', 'm-00003-of-00003.safetensors'],
    ],
  ])('groups sharded weights with their index: %s', async (_, names, groups, alone) => {
    const offer = await offerOf(grouped(['shards']), listing(names))
    expect(shown(offer)).toEqual({ alone, groups: groups.map((g) => ({ ...g, folder: undefined })) })
  })
})

describe('the shell', () => {
  const rule = site({ downloads: ['/api/download/*'], pages: oneRequest().pages })

  it('gets the hosts, sign-in hosts and download paths, an empty list where the rule has none', () => {
    expect(shellRule(rule)).toEqual({
      id: 'hub',
      name: 'Hub',
      home: 'https://hub.example/',
      hosts: ['hub.example'],
      signIn: [],
      downloads: ['/api/download/*'],
    })
  })

  it.each([
    ['https://hub.example/api/download/models/12', true],
    ['https://cdn.hub.example/api/download/models/12', true],
    ['https://hub.example/api/models/12', false],
    ['https://evil.example/api/download/models/12', false],
  ])('%s starts a download: %s', (url, starts) => {
    expect(isDownloadStart(rule, url)).toBe(starts)
  })
})
