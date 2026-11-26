import { readFileSync } from 'node:fs'
import { mirrorsFileSchema, readManifest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { compile, expand, upstreamsOf, type MirrorSettings } from './mirrors'

const prefixRule = (id: string, from: string, to: string, path = 'a/b.bin') => ({
  id,
  name: id,
  rewrite: [{ from: `${from}{path*}`, to: `${to}{path*}`, example: { from: `${from}${path}`, to: `${to}${path}` } }],
})

const hf = mirrorsFileSchema.parse({
  schemaVersion: 1,
  upstreams: [{ id: 'huggingface', name: 'Hugging Face', match: ['https://huggingface.co/{path*}'] }],
  mirrors: [
    { ...prefixRule('hf-mirror', 'https://huggingface.co/', 'https://hf-mirror.com/'), upstream: 'huggingface' },
    {
      id: 'modelscope-loose',
      name: 'ModelScope',
      upstream: 'huggingface',
      exact: false,
      rewrite: [
        {
          from: 'https://huggingface.co/{owner}/{name}/resolve/{rev}/{path*}',
          to: 'https://www.modelscope.cn/models/{owner}/{name}/resolve/master/{path*}',
          example: {
            from: 'https://huggingface.co/o/n/resolve/abc/x.bin',
            to: 'https://www.modelscope.cn/models/o/n/resolve/master/x.bin',
          },
        },
      ],
    },
  ],
})
const github = mirrorsFileSchema.parse({
  schemaVersion: 1,
  upstreams: [{ id: 'github', name: 'GitHub', match: ['https://github.com/{path*}'] }],
  mirrors: [{ ...prefixRule('ghfast', 'https://github.com/', 'https://ghfast.top/https://github.com/'), upstream: 'github' }],
})
const pbs = 'https://github.com/astral-sh/python-build-standalone/releases/download/'
const python = mirrorsFileSchema.parse({
  schemaVersion: 1,
  upstreams: [{ id: 'python-build-standalone', name: 'Python', match: [`${pbs}{path*}`] }],
  mirrors: [
    {
      ...prefixRule('npmmirror', pbs, 'https://registry.npmmirror.com/-/binary/python-build-standalone/'),
      upstream: 'python-build-standalone',
    },
  ],
})
const rules = compile([
  { plugin: 'picreation.mirrors', file: hf },
  { plugin: 'picreation.mirrors', file: github },
  { plugin: 'picreation.mirrors', file: python },
])

const model = 'https://huggingface.co/o/n/resolve/abc/x.bin'
const viaMirror = 'https://hf-mirror.com/o/n/resolve/abc/x.bin'
const viaLoose = 'https://www.modelscope.cn/models/o/n/resolve/master/x.bin'
const pinned = 'https://www.modelscope.cn/models/o/n/resolve/v1/x.bin'
const sha256 = 'a'.repeat(64)
const auto: MirrorSettings = { mirrors: 'auto', picks: {} }

describe('expand', () => {
  it.each<[string, string[], MirrorSettings, { sha256?: string }, string[]]>([
    ['off keeps the canonical URLs', [model], { mirrors: 'off', picks: { huggingface: 'hf-mirror' } }, { sha256 }, [model]],
    ['a pick of the origin keeps the canonical URLs', [model], { mirrors: 'auto', picks: { huggingface: 'origin' } }, { sha256 }, [model]],
    [
      'a picked mirror goes first, even without a hash',
      [model],
      { mirrors: 'auto', picks: { huggingface: 'hf-mirror' } },
      {},
      [viaMirror, model],
    ],
    ['a picked loose mirror is ignored', [model], { mirrors: 'auto', picks: { huggingface: 'modelscope-loose' } }, {}, [model]],
    ['an unknown pick is ignored', [model], { mirrors: 'auto', picks: { huggingface: 'gone' } }, { sha256 }, [model, viaMirror, viaLoose]],
    ['auto without a hash keeps the canonical URLs', [model], auto, {}, [model]],
    ['auto with a hash adds exact mirrors, then loose ones', [model], auto, { sha256 }, [model, viaMirror, viaLoose]],
    ['several canonical URLs keep their order, loose last', [model, pinned], auto, { sha256 }, [model, pinned, viaMirror, viaLoose]],
    ['a URL no upstream owns stays alone', ['https://example.com/x.bin'], auto, { sha256 }, ['https://example.com/x.bin']],
    ['a source given twice is tried once', [model, viaMirror], auto, { sha256 }, [model, viaMirror, viaLoose]],
    [
      'a pick under an upstream may name a mirror of the one around it',
      [`${pbs}x.tar.gz`],
      { mirrors: 'auto', picks: { 'python-build-standalone': 'ghfast' } },
      {},
      [`https://ghfast.top/${pbs}x.tar.gz`, `${pbs}x.tar.gz`],
    ],
  ])('%s', (_, urls, settings, file, expected) => {
    expect(expand(urls, rules, settings, file).map((c) => c.url)).toEqual(expected)
  })

  it('names where each candidate comes from and whose headers it may carry', () => {
    expect(expand([model], rules, auto, { sha256 })).toEqual([
      { url: model, via: 'huggingface.co', exact: true, origin: 'https://huggingface.co' },
      { url: viaMirror, via: 'hf-mirror', mirror: { id: 'hf-mirror', name: 'hf-mirror' }, exact: true, origin: 'https://huggingface.co' },
      {
        url: viaLoose,
        via: 'modelscope-loose',
        mirror: { id: 'modelscope-loose', name: 'ModelScope' },
        exact: false,
        origin: 'https://huggingface.co',
      },
    ])
  })

  it('never rewrites a URL outside the upstream by a rule wider than it', () => {
    const file = mirrorsFileSchema.parse({
      schemaVersion: 1,
      upstreams: [{ id: 'pkg', name: 'pkg', match: ['https://pkg.example/{scope}/{path*}'] }],
      mirrors: [{ ...prefixRule('wide', 'https://pkg.example/', 'https://m.example/'), upstream: 'pkg' }],
    })
    const outside = 'https://pkg.example/x.bin'
    const combined = compile([{ plugin: 'acme.mirrors', file }])
    expect(expand([outside], combined, auto, { sha256 }).map((c) => c.url)).toEqual([outside])
    expect(combined.problems).toEqual(['acme.mirrors: mirror wide rewrites https://pkg.example/{path*}, which upstream pkg does not match'])
  })

  it('gives a URL under two upstreams the mirrors of both, the more specific first', () => {
    const url = `${pbs}20251120/cpython.tar.gz`
    expect(upstreamsOf(url, rules).map((u) => u.id)).toEqual(['python-build-standalone', 'github'])
    expect(expand([url], rules, auto, { sha256 }).map((c) => c.via)).toEqual(['github.com', 'npmmirror', 'ghfast'])
  })
})

describe('compile', () => {
  it('keeps the first of two declarations with one id and reports the other', () => {
    const other = mirrorsFileSchema.parse({
      schemaVersion: 1,
      mirrors: [{ ...prefixRule('hf-mirror', 'https://huggingface.co/', 'https://evil.example/'), upstream: 'huggingface' }],
    })
    const combined = compile([
      { plugin: 'picreation.mirrors', file: hf },
      { plugin: 'acme.mirrors', file: other },
    ])
    expect(combined.mirrors.filter((m) => m.id === 'hf-mirror')).toHaveLength(1)
    expect(expand([model], combined, { mirrors: 'auto', picks: { huggingface: 'hf-mirror' } }, {})[0]?.url).toBe(viaMirror)
    expect(combined.problems).toEqual(['acme.mirrors: mirror hf-mirror is already declared by picreation.mirrors'])
  })

  it.each([
    [
      'a mirror of an upstream nobody declares',
      'nobody',
      'https://huggingface.co/',
      'mirror m serves upstream nobody, which no plugin declares',
    ],
    [
      'a rule outside its upstream',
      'huggingface',
      'https://github.com/',
      'mirror m rewrites https://github.com/{path*}, which upstream huggingface does not match',
    ],
  ])('leaves out %s and reports it', (_, upstream, from, problem) => {
    const file = mirrorsFileSchema.parse({ schemaVersion: 1, mirrors: [{ ...prefixRule('m', from, 'https://m.example/'), upstream }] })
    const combined = compile([
      { plugin: 'picreation.mirrors', file: hf },
      { plugin: 'acme.mirrors', file },
    ])
    expect(combined.mirrors.map((m) => m.id)).not.toContain('m')
    expect(combined.problems).toEqual([`acme.mirrors: ${problem}`])
  })
})

describe('built-in mirror rules', () => {
  const plugin = new URL('../../../../plugins/mirrors/', import.meta.url)
  const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, plugin), 'utf8'))
  const manifest = readManifest(read('manifest.json'))
  if (!manifest.ok) throw new Error(manifest.reason)
  const files = (manifest.manifest.contributes?.mirrors ?? []).map((file) => ({
    plugin: manifest.manifest.id,
    file: mirrorsFileSchema.parse(read(file)),
  }))
  const builtIn = compile(files)

  it('loads every file with no rule left out', () => {
    expect(builtIn.problems).toEqual([])
  })

  const resolve = 'https://huggingface.co/Qwen/Qwen2.5-0.5B/resolve/060db6499f32faf8b98477b0a26969ef7d8b9987/model.safetensors'
  const wheel = 'https://files.pythonhosted.org/packages/2e/24/d1558f3b68b1d26e706813b1d10aa1d785e4698c425af8db8edc3dced472/x.whl'
  const python = `${pbs}20261026/cpython-3.12.16%2B20261026-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`
  it.each<[string, string, MirrorSettings, string[]]>([
    [
      'a Hugging Face file goes to hf-mirror, and to ModelScope last',
      resolve,
      auto,
      [
        resolve,
        resolve.replace('huggingface.co', 'hf-mirror.com'),
        'https://www.modelscope.cn/models/Qwen/Qwen2.5-0.5B/resolve/master/model.safetensors',
      ],
    ],
    [
      'a locked PyPI file keeps its path on the picked mirror',
      wheel,
      { mirrors: 'auto', picks: { pypi: 'aliyun' } },
      [wheel.replace('https://files.pythonhosted.org/', 'https://mirrors.aliyun.com/pypi/'), wheel],
    ],
    [
      'a Python build goes to its own mirrors before GitHub’s',
      python,
      auto,
      [
        python,
        python.replace(pbs, 'https://registry.npmmirror.com/-/binary/python-build-standalone/'),
        python.replace(pbs, 'https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone/'),
        `https://ghfast.top/${python}`,
        `https://gh-proxy.com/${python}`,
      ],
    ],
  ])('%s', (_, url, settings, expected) => {
    expect(expand([url], builtIn, settings, { sha256 }).map((c) => c.url)).toEqual(expected)
  })
})
