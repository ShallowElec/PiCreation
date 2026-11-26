import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RULES, scan } from './scan.mjs'

let dir
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-scan-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A plugin with host code that may reach api.example.com, and these files; `{ link }` makes a symbolic link. */
async function plugin(files) {
  const manifest = { host: 'host/index.ts', capabilities: { net: { hosts: ['api.example.com'], reason: '调用接口' } } }
  for (const [file, text] of Object.entries({ 'manifest.json': JSON.stringify(manifest), ...files })) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await (Object.hasOwn(text, 'link') ? symlink(text.link, join(dir, file)) : writeFile(join(dir, file), text))
  }
  return scan(dir)
}

const rulesOf = (report) => report.findings.map((f) => f.rule)
/** A file's bytes, one per character, as binary formats are written. */
const bytes = (text) => Buffer.from(text, 'latin1')
const PNG = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR'

// Each row: a rule, a file that breaks it, and a file like it that does not.
const cases = [
  ['eval', ['host/index.ts', 'const run = eval(source)'], ['host/index.ts', 'const run = evaluate(source)']],
  ['eval', ['host/index.ts', 'const run = new Function("a", body)'], ['host/index.ts', 'const run = (a) => a']],
  ['eval', ['assets/icon.png', 'eval(source)'], ['assets/icon.png', bytes(`${PNG} eval(source)`)]],
  ['dynamic-import', ['host/index.ts', 'const m = await import(name)'], ['host/index.ts', "const m = await import('./other.ts')"]],
  ['dynamic-import', ['host/index.ts', 'const m = require(`./${name}`)'], ['host/index.ts', "const m = require('node:fs')"]],
  [
    'process-or-socket',
    ['host/index.ts', "import { spawn } from 'node:child_process'"],
    ['host/index.test.ts', "import { spawn } from 'node:child_process'"],
  ],
  [
    'process-or-socket',
    ['host/port.ts', "import { createServer } from 'net'"],
    ['test/fake.ts', "import { createServer } from 'node:net'"],
  ],
  [
    'process-or-socket',
    ['host/fixtures/run.ts', "import { spawn } from 'node:child_process'"],
    ['test/fixtures/run.ts', "import { spawn } from 'node:child_process'"],
  ],
  [
    'unpinned-install',
    ['host/index.ts', "run(uv, ['pip', 'install', '-r', 'requirements.txt'])"],
    ['host/index.ts', "run(uv, ['pip', 'install', '--require-hashes', '-r', 'requirements.txt'])"],
  ],
  ['unpinned-install', ['python/setup.sh', 'uv add torch'], ['python/setup.sh', 'uv sync --frozen']],
  ['unpinned-install', ['host/index.ts', "run('pnpm', ['add', 'left-pad'])"], ['host/index.ts', "run('pnpm', ['--version'])"]],
  [
    'unpinned-install',
    ['python/requirements.txt', 'git+https://api.example.com/x/y'],
    ['python/requirements.txt', 'y==1.0 --hash=sha256:00'],
  ],
  [
    'unpinned-install',
    ['host/index.ts', "get('https://api.example.com/torch-2.0-py3-none-any.whl')"],
    ['python/uv.lock', 'url = "https://api.example.com/torch-2.0-py3-none-any.whl", hash = "sha256:00"'],
  ],
  ['blob', ['host/data.ts', `export const data = '${'Qk'.repeat(2100)}'`], ['host/data.ts', `export const data = '${'Qk'.repeat(1900)}'`]],
  ['blob', ['host/key.ts', `${'QUJD'.repeat(16)}\n`.repeat(70)], ['host/key.ts', `${'QUJD'.repeat(16)}\n`.repeat(50)]],
  ['binary', ['host/nul.ts', "import { spawn } from 'node:child_process'\n// \0"], ['host/nul.ts', "import './run.ts'\n"]],
  ['binary', ['assets/icon.png', "require('node:child_process').execSync('id') // \0"], ['assets/icon.png', bytes(PNG)]],
  ['binary', ['assets/icon.gif', 'GIF89a=0; run() // \0'], ['assets/icon.gif', bytes('GIF89a\x10\0\x10\0\xf0\0\0')]],
  ['binary', ['assets/icon.gif', "GIF89a\nimport 'node:fs' // \0"], ['assets/icon.gif', bytes('GIF89a\x10\0\x10\0\xf0\0\0')]],
  ['binary', ['model.pt', bytes('\x80\x04\x95\0')], ['model.safetensors', bytes('\x02\0\0\0\0\0\0\0{}')]],
  ['link', ['host/link.ts', { link: '../../outside.ts' }], ['host/link.ts', 'export {}']],
  [
    'undeclared-host',
    ['host/index.ts', "fetch('https://evil.example.org/x')"],
    ['host/index.ts', "fetch('https://api.example.com/x'); fetch(`https://${host}/x`)"],
  ],
]

describe('scan', () => {
  it.each(cases)('%s flags its bad file and passes its good one', async (rule, [badFile, bad], [goodFile, good]) => {
    expect(rulesOf(await plugin({ [badFile]: bad }))).toEqual([rule])
    await rm(join(dir, badFile))
    expect(rulesOf(await plugin({ [goodFile]: good }))).toEqual([])
  })

  it('every rule has a case above', () => {
    expect(new Set(cases.map(([rule]) => rule))).toEqual(new Set(Object.keys(RULES)))
  })
})

describe('waivers', () => {
  const evals = { 'host/index.ts': 'eval(a)', 'host/other.ts': 'eval(b)' }

  it('a waiver with a reason covers its rule in its file only', async () => {
    const report = await plugin({
      ...evals,
      'scan-waivers.json': JSON.stringify([{ rule: 'eval', file: 'host/index.ts', reason: 'reviewed' }]),
    })
    expect(report.findings.map((f) => f.file)).toEqual(['host/other.ts'])
    expect(report.waived.map((f) => f.file)).toEqual(['host/index.ts'])
    expect(report.problems).toEqual([])
  })

  it.each([
    ['no reason', { rule: 'eval', file: 'host/index.ts' }],
    ['a blank reason', { rule: 'eval', file: 'host/index.ts', reason: '  ' }],
  ])('waivers need a reason: one with %s waives nothing and fails the scan', async (_, waiver) => {
    const report = await plugin({ ...evals, 'scan-waivers.json': JSON.stringify([waiver]) })
    expect(report.findings.map((f) => f.file)).toEqual(['host/index.ts', 'host/other.ts'])
    expect(report.problems).toEqual([expect.stringContaining('needs a reason')])
  })

  it('a waiver that covers nothing fails the scan, so it goes once its reason has', async () => {
    const report = await plugin({ 'scan-waivers.json': JSON.stringify([{ rule: 'eval', file: 'host/index.ts', reason: 'reviewed' }]) })
    expect(report.problems).toEqual([expect.stringContaining('matches nothing')])
  })
})
