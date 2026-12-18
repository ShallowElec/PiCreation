import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Nodes, SOURCES, type NodeLock, type NodeServices } from './nodes.ts'

const sh = promisify(execFile)
const COMMIT = 'a'.repeat(40)
const VIDEO = { source: 'registry', id: 'comfyui-videohelpersuite', version: '1.7.9' } as const
const OTHER = { source: 'registry', id: 'comfyui-kjnodes', version: '1.1.0' } as const
const FRAMES = { source: 'registry', id: 'comfyui-frame-interpolation', version: '1.0.11' } as const
/** Frame Interpolation's install.py at the version reviewed (MIT, Fannovel16; its licence is beside it). */
const FRAMES_SCRIPT = readFileSync(new URL('../test/fixtures/frame-interpolation/install.py', import.meta.url), 'utf8')
/** What that script installs from requirements-no-cupy.txt. */
const FRAMES_REQUIREMENTS = ['torch', 'numpy', 'einops', 'opencv-contrib-python', 'kornia', 'scipy', 'Pillow', 'torchvision', 'tqdm']
/** Where the fake Registry says a pack's archive is. */
const urlOf = (id: string, version: string) => `https://cdn.comfy.org/${id}/${version}/node.zip`

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-nodes-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** An archive of a pack folder holding `files`; `top` puts them in one folder, as GitHub's archives do. */
async function archive(files: Record<string, string>, top?: string): Promise<string> {
  const folder = await mkdtemp(join(dir, 'pack-'))
  const inner = top ? join(folder, top) : folder
  await mkdir(inner, { recursive: true })
  for (const [name, text] of Object.entries({ '__init__.py': '', ...files })) await writeFile(join(inner, name), text)
  const file = `${folder}.tar.gz`
  await sh('tar', ['-czf', file, '-C', folder, '.'])
  return file
}

/**
 * Node packs on a fake Registry and network, which serve the archive `served` has for each URL; `dropped` names derived
 * environments the kernel no longer has until they are derived again. `cuda` is the CUDA version the PyTorch of
 * ComfyUI's environment says it is built for, null for a CPU build.
 */
function setup(options: { github?: boolean; conflict?: string; cuda?: string | null } = {}) {
  const served = new Map<string, string>()
  const derived: { name: string; requirements: string[]; keep?: string[] }[] = []
  const dropped = new Set<string>()
  const data = join(dir, 'data')
  const python = (id: string) => join(dir, 'envs', id, 'bin', 'python')
  const torch = join(dir, 'envs', 'comfyui', 'lib', 'python3.12', 'site-packages', 'torch')
  /** Writes the CUDA version of ComfyUI's PyTorch, as a replaced environment would. */
  const cuda = async (version: string | null) => {
    await mkdir(torch, { recursive: true })
    await writeFile(join(torch, 'version.py'), `cuda: Optional[str] = ${version === null ? 'None' : `'${version}'`}\n`)
  }
  const written = options.cuda !== undefined && cuda(options.cuda)
  const services: NodeServices = {
    dataDir: data,
    log: () => {},
    settings: { get: (key) => (key === SOURCES && options.github ? 'github' : undefined), onChange: () => () => {} },
    archive: {
      extract: async (file, into) => void (await mkdir(into, { recursive: true }), await sh('tar', ['-xzf', file, '-C', into])),
    },
    python: {
      ready: async (id) => {
        if (dropped.has(id)) throw new Error(`未安装运行环境：${id}`)
        await written
        return python(id)
      },
      install: async () => {},
      derive: async (base, extra) => {
        derived.push(extra)
        if (options.conflict) return { conflict: options.conflict }
        dropped.delete(`${base}+${extra.name}`)
        return { added: [] }
      },
      onChange: () => () => {},
    },
    net: {
      fetch: async (url) => {
        const [, id, version] = /\/nodes\/(.+)\/install\?version=(.+)$/.exec(url)!
        const answer = { downloadUrl: urlOf(id!, version!) }
        return { status: 200, headers: {}, body: new Uint8Array(), text: () => JSON.stringify(answer), json: () => answer as never }
      },
      download: async (url, file) => {
        await mkdir(dirname(file), { recursive: true })
        await copyFile(served.get(url as string)!, file)
      },
      env: async () => ({}),
      resolve: async (url) => url,
    },
  }
  const lock = async () => JSON.parse(await readFile(join(data, 'comfyui', 'nodes.lock.json'), 'utf8')) as NodeLock
  const nodes = new Nodes(
    services,
    'comfyui',
    () => ({ tag: 'v0.45.0', requirements: [] }),
    () => undefined,
  )
  return { nodes, served, derived, dropped, lock, python, cuda, root: join(data, 'comfyui', 'nodes') }
}

it('adds a Registry pack at its version, recording its archive’s SHA-256 and requirements, and derives their environment', async () => {
  const { nodes, served, derived, lock } = setup()
  const pack = await archive({
    'requirements.txt': 'imageio>=2\n# for the video nodes\nopencv-python  # cv2\n',
    'pyproject.toml': '[project]\nname = "vhs"\ndependencies = ["imageio>=2", "av[extras]>=12"]\n\n[tool.comfy]\nPublisherId = "x"\n',
  })
  served.set(urlOf(VIDEO.id, VIDEO.version), pack)
  await nodes.add(VIDEO)
  const requirements = ['imageio>=2', 'opencv-python', 'av[extras]>=12']
  const sha256 = createHash('sha256')
    .update(await readFile(pack))
    .digest('hex')
  expect(await lock()).toEqual({
    schemaVersion: 1,
    comfyui: 'v0.45.0',
    packs: [{ id: VIDEO.id, name: VIDEO.id, source: 'registry', version: '1.7.9', url: urlOf(VIDEO.id, '1.7.9'), sha256, requirements }],
    previous: { schemaVersion: 1, comfyui: 'v0.45.0', packs: [] },
  })
  const { profile } = nodes.state()
  expect(derived).toEqual([{ name: profile, requirements, keep: [] }])
  expect(nodes.env()).toBe(`comfyui+${profile}`)
  expect(await readdir(join(nodes.folder(), VIDEO.id))).toContain('__init__.py')
})

it.each([
  ['installing another pack', async () => {}, (nodes: Nodes) => nodes.add(OTHER)],
  ['adding it again after removing it', (nodes: Nodes) => nodes.remove(VIDEO.id), (nodes: Nodes) => nodes.add(VIDEO)],
])('refuses a later download whose bytes differ from the SHA-256 recorded at the first, on %s', async (_, prepare, change) => {
  const { nodes, served, lock } = setup()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({}))
  served.set(urlOf(OTHER.id, OTHER.version), await archive({}))
  await nodes.add(VIDEO)
  await prepare(nodes)
  const before = await lock()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({ 'nodes.py': 'changed' }))
  await expect(change(nodes)).rejects.toThrow('SHA-256 不符')
  expect(await lock()).toEqual(before)
})

it.each([
  [
    'an install script of its own',
    { 'install.py': 'import subprocess' },
    `不支持：${VIDEO.id} 需要运行安装脚本，PiCreation 不运行安装脚本`,
  ],
  ['a requirement from git', { 'requirements.txt': 'git+https://github.com/o/r.git' }, '无法按校验值锁定'],
  ['a requirement from a URL', { 'requirements.txt': 'pkg @ https://example.com/pkg-1.0-py3-none-any.whl' }, '无法按校验值锁定'],
  ['an editable requirement', { 'requirements.txt': '-e ./vendor/pkg' }, '无法按校验值锁定'],
  ['another package index', { 'requirements.txt': 'pkg\n--extra-index-url https://example.com/simple' }, '无法按校验值锁定'],
])('refuses a pack with %s, saying why', async (_, files, reason) => {
  const { nodes, served, derived, root } = setup()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive(files))
  await expect(nodes.add(VIDEO)).rejects.toThrow(reason)
  expect(nodes.state().packs).toEqual([])
  expect(derived).toEqual([])
  expect(await readdir(root)).toEqual([])
})

it('installs a pack from GitHub, at its commit, only while the setting allows GitHub', async () => {
  const ref = { source: 'git', repository: 'Kosinkadink/ComfyUI-VideoHelperSuite', commit: COMMIT } as const
  const url = `https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite/archive/${COMMIT}.tar.gz`
  const off = setup()
  await expect(off.nodes.add(ref)).rejects.toThrow('只能安装 Comfy Registry 上的节点包')
  const on = setup({ github: true })
  on.served.set(url, await archive({}, `ComfyUI-VideoHelperSuite-${COMMIT}`))
  await on.nodes.add(ref)
  expect((await on.lock()).packs).toMatchObject([{ id: 'ComfyUI-VideoHelperSuite', source: 'git', commit: COMMIT, url }])
  expect(await readdir(join(on.nodes.folder(), 'ComfyUI-VideoHelperSuite'))).toContain('__init__.py')
})

it('keeps the packs in use when the requirements conflict with ComfyUI’s environment, saying uv’s reason', async () => {
  const reason = 'Because you require torch==2.0.0 and torch==2.14.1+cu130, we can conclude that your requirements are unsatisfiable.'
  const { nodes, served, root } = setup({ conflict: reason })
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({ 'requirements.txt': 'torch==2.0.0' }))
  await expect(nodes.add(VIDEO)).rejects.toThrow(reason)
  expect(nodes.state()).toEqual({ packs: [], profile: 'empty' })
  expect(nodes.env()).toBe('comfyui')
  expect(await readdir(root)).toEqual([])
})

it('removes a pack into a profile without it, keeping the profile before and its lock for going back', async () => {
  const { nodes, served, lock } = setup()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({ 'requirements.txt': 'imageio' }))
  served.set(urlOf(OTHER.id, OTHER.version), await archive({}))
  await nodes.add(VIDEO)
  await nodes.add(OTHER)
  const { packs, profile: both } = nodes.state()
  await nodes.remove(OTHER.id)
  expect(nodes.state().packs.map((p) => p.id)).toEqual([VIDEO.id])
  expect(await readdir(nodes.folder())).toEqual([VIDEO.id])
  expect(await readdir(dirname(nodes.folder()))).toEqual(expect.arrayContaining([nodes.state().profile, both]))
  expect((await lock()).previous).toEqual({ schemaVersion: 1, comfyui: 'v0.45.0', packs })
})

it('goes back to the profile a set of packs had when a removed pack is added again, whatever the order', async () => {
  const { nodes, served } = setup()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({}))
  served.set(urlOf(OTHER.id, OTHER.version), await archive({}))
  await nodes.add(VIDEO)
  await nodes.add(OTHER)
  const both = nodes.state().profile
  await nodes.remove(VIDEO.id)
  await nodes.add(VIDEO)
  expect(nodes.state().profile).toBe(both)
})

it('derives the packs’ environment again before giving its Python when the kernel has dropped it', async () => {
  const { nodes, served, derived, dropped, python } = setup()
  served.set(urlOf(VIDEO.id, VIDEO.version), await archive({ 'requirements.txt': 'imageio' }))
  await nodes.add(VIDEO)
  dropped.add(nodes.env())
  expect(await nodes.python()).toBe(python(nodes.env()))
  expect(derived.map((d) => d.name)).toEqual([nodes.state().profile, nodes.state().profile])
})

it('installs a listed pack with install.py by its declared steps and never runs install.py', async () => {
  const { nodes, served, derived, lock } = setup({ cuda: null })
  served.set(urlOf(FRAMES.id, FRAMES.version), await archive({ 'install.py': FRAMES_SCRIPT, 'requirements.txt': 'einops' }))
  await nodes.add(FRAMES)
  expect((await lock()).packs).toMatchObject([
    { id: FRAMES.id, requirements: ['einops', ...FRAMES_REQUIREMENTS.filter((r) => r !== 'einops')] },
  ])
  expect(derived.map((d) => d.requirements)).toEqual([(await lock()).packs[0]!.requirements])
  // The script is unpacked with the pack, as it came, and nothing in the services can run it.
  expect(await readFile(join(nodes.folder(), FRAMES.id, 'install.py'), 'utf8')).toBe(FRAMES_SCRIPT)
})

it.each([
  ['12.8', ['cupy-cuda12x']],
  ['13.0', ['cupy-cuda13x']],
  [null, []],
])('gives Frame Interpolation the CuPy build of the CUDA the environment’s PyTorch is built for (%s)', async (cuda, cupy) => {
  const { nodes, served, derived } = setup({ cuda })
  served.set(urlOf(FRAMES.id, FRAMES.version), await archive({ 'install.py': FRAMES_SCRIPT }))
  await nodes.add(FRAMES)
  expect(derived.at(-1)!.requirements).toEqual([...FRAMES_REQUIREMENTS, ...cupy])
})

it('gives Frame Interpolation the CuPy build of the CUDA of a replaced ComfyUI environment when it derives the packs’ again', async () => {
  const { nodes, served, derived, dropped, cuda } = setup({ cuda: '12.8' })
  served.set(urlOf(FRAMES.id, FRAMES.version), await archive({ 'install.py': FRAMES_SCRIPT }))
  await nodes.add(FRAMES)
  await cuda('13.0')
  dropped.add(nodes.env())
  await nodes.python()
  expect(derived.at(-1)!.requirements).toEqual([...FRAMES_REQUIREMENTS, 'cupy-cuda13x'])
})

it('refuses a listed pack whose install.py changed since it was reviewed', async () => {
  const { nodes, served, derived, root } = setup({ cuda: '12.8' })
  served.set(urlOf(FRAMES.id, FRAMES.version), await archive({ 'install.py': `${FRAMES_SCRIPT}\nimport os\n` }))
  await expect(nodes.add(FRAMES)).rejects.toThrow(`不支持：${FRAMES.id} 的安装脚本已改变，等待 PiCreation 审查`)
  expect(nodes.state().packs).toEqual([])
  expect(derived).toEqual([])
  expect(await readdir(root)).toEqual([])
})

/**
 * Nodes over a Registry that lists the packs `listed` gives by node class, and the versions `versions` gives by number,
 * with the URLs it was asked.
 */
function registry(listed: Record<string, unknown>, versions: Record<string, unknown> = {}) {
  const asked: string[] = []
  const services = {
    dataDir: join(dir, 'data'),
    log: () => {},
    net: {
      fetch: async (url: string) => {
        asked.push(url)
        const [, type] = /\/comfy-nodes\/(.+)\/node$/.exec(url) ?? []
        const [, id, version] = /\/nodes\/([^/]+)(?:\/versions\/(.+))?$/.exec(url) ?? []
        const node = type
          ? listed[decodeURIComponent(type)]
          : version
            ? versions[version]
            : Object.values(listed).find((n) => (n as { id: string }).id === id)
        const text = JSON.stringify(node ?? { error: 'not found' })
        return { status: node ? 200 : 404, headers: {}, body: new Uint8Array(), text: () => text, json: () => JSON.parse(text) as never }
      },
    },
  } as unknown as NodeServices
  const nodes = () =>
    new Nodes(
      services,
      'comfyui',
      () => ({ tag: 'v0.45.0', requirements: [] }),
      () => undefined,
    )
  return { nodes, asked }
}

const LISTED = {
  id: 'comfyui-videohelpersuite',
  name: 'ComfyUI-VideoHelperSuite',
  status: 'NodeStatusActive',
  publisher: { id: 'kosinkadink', name: 'Kosinkadink' },
  latest_version: { version: '1.7.9', status: 'NodeVersionStatusActive', deprecated: false },
}

it('finds the pack of a node class at its newest version, asking the Registry once even after a restart', async () => {
  const { nodes, asked } = registry({ VHS_VideoCombine: LISTED })
  const found = { id: 'comfyui-videohelpersuite', name: 'ComfyUI-VideoHelperSuite', version: '1.7.9', publisher: 'Kosinkadink' }
  expect(await nodes().find('VHS_VideoCombine')).toEqual(found)
  expect(await nodes().find('VHS_VideoCombine')).toEqual(found)
  expect(asked).toEqual(['https://api.comfy.org/comfy-nodes/VHS_VideoCombine/node'])
})

it.each([
  ['the Registry has no pack with it', {}],
  ['its pack is banned', { VHS_VideoCombine: { ...LISTED, status: 'NodeStatusBanned' } }],
  [
    'its newest version is flagged',
    { VHS_VideoCombine: { ...LISTED, latest_version: { ...LISTED.latest_version, status: 'NodeVersionStatusFlagged' } } },
  ],
  ['its newest version is deprecated', { VHS_VideoCombine: { ...LISTED, latest_version: { ...LISTED.latest_version, deprecated: true } } }],
])('finds no pack for a node class when %s, and asks again the next time', async (_, listed) => {
  const { nodes, asked } = registry(listed)
  const own = nodes()
  expect(await own.find('VHS_VideoCombine')).toBeNull()
  expect(await own.find('VHS_VideoCombine')).toBeNull()
  expect(asked).toHaveLength(2)
})

it.each([
  ['offers that version', '1.7.4', { '1.7.4': { version: '1.7.4', status: 'NodeVersionStatusActive', deprecated: false } }, '1.7.4'],
  ['has no such version', '1.7.4', {}, '1.7.9'],
  ['flagged that version', '1.7.4', { '1.7.4': { version: '1.7.4', status: 'NodeVersionStatusFlagged' } }, '1.7.9'],
  ['deprecated that version', '1.7.4', { '1.7.4': { version: '1.7.4', status: 'NodeVersionStatusActive', deprecated: true } }, '1.7.9'],
  // As the editor records for a pack installed from git or as nightly, which the Registry's install endpoint refuses.
  ['numbers no version so', '5f3c0e1d9a7b2c4e6f8091a2b3c4d5e6f7a8b9c0', {}, '1.7.9'],
])(
  'lists a pack at the version a workflow recorded only when the Registry %s, else at its newest',
  async (_, recorded, versions, version) => {
    const { nodes } = registry({ VHS_VideoCombine: LISTED }, versions)
    expect(await nodes().listing('comfyui-videohelpersuite', recorded)).toEqual({
      id: 'comfyui-videohelpersuite',
      name: 'ComfyUI-VideoHelperSuite',
      version,
      publisher: 'Kosinkadink',
    })
  },
)
