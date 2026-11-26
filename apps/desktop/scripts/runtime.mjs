// Puts what an installed app's kernel runs on into dist/, for electron-builder to copy into resources: the kernel with
// its production dependencies (dist/kernel), and the Node it runs on (dist/node) for this machine's platform and
// architecture. Node comes from nodejs.org at the version pinned here, or from a mirror of the built-in mirror rules the
// kernel reads too, checked against the release's SHASUMS256.txt; it is kept in ~/.cache/picreation/node so a second
// build downloads nothing.
//
// SHASUMS256.txt always comes from nodejs.org, as the kernel keeps metadata on its canonical URL past any mirror picked:
// a mirror must not vouch for its own bytes. PICREATION_MIRROR picks a mirror of the rules' nodejs upstream for the
// archive by its id (such as npmmirror-node), or `off` keeps to nodejs.org. Unset, the archive is tried in the order the
// kernel gives before it knows any speed: nodejs.org, then each mirror.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The Node the kernel ships with: the current LTS, within the kernel's `engines`. */
const NODE = '26.13.1'
/** As long as the kernel gives a metadata request: a blocked host fails over in seconds instead of hanging the build. */
const SUMS_TIMEOUT = 20_000

const app = fileURLToPath(new URL('..', import.meta.url))
const dist = join(app, 'dist')
const cache = join(homedir(), '.cache', 'picreation', 'node')
const rulesFile = fileURLToPath(new URL('../../../plugins/mirrors/mirrors/nodejs.json', import.meta.url))

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`)
}

/**
 * A URL template of the mirror rules: `{name}` is one path segment, `{name*}` the rest. Read as `urlTemplate` in
 * @picreation/plugin-api reads it, which plain Node cannot import from its TypeScript source.
 */
function template(text) {
  const variable = /\{([a-zA-Z][a-zA-Z0-9]*)(\*?)\}/g
  const escape = (literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const names = []
  let source = ''
  let last = 0
  for (const v of text.matchAll(variable)) {
    source += escape(text.slice(last, v.index)) + (v[2] ? '(.*)' : '([^/?#]+)')
    names.push(v[1])
    last = v.index + v[0].length
  }
  const regex = new RegExp(`^${source}${escape(text.slice(last))}$`)
  return {
    match(url) {
      const found = regex.exec(url)
      return found ? Object.fromEntries(names.map((name, i) => [name, found[i + 1]])) : undefined
    },
    fill: (values) => text.replace(variable, (_, name) => values[name] ?? ''),
  }
}

/**
 * The copies of `url`, a file whose SHA-256 is known, to try in turn as the kernel's mirror rules expand it: a picked
 * mirror first, then nodejs.org; unpicked, nodejs.org and then each mirror, loose ones last.
 */
function sources(url, rules, pick) {
  const upstream = rules.upstreams.find((u) => u.id === 'nodejs')
  if (!upstream?.match.some((t) => template(t).match(url))) throw new Error(`${rulesFile} declares no nodejs upstream for ${url}`)
  const mirrors = rules.mirrors.filter((m) => m.upstream === upstream.id)
  // A loose mirror may hold other bytes than the origin, so it cannot be picked: only a known SHA-256 catches that.
  const exact = mirrors.filter((m) => m.exact !== false)
  const through = (mirror) => {
    for (const { from, to } of mirror.rewrite) {
      const values = template(from).match(url)
      if (values) return template(to).fill(values)
    }
    return undefined
  }
  if (pick === 'off') return [url]
  if (pick) {
    const mirror = exact.find((m) => m.id === pick)
    if (!mirror) throw new Error(`PICREATION_MIRROR=${pick} is none of off, ${exact.map((m) => m.id).join(', ')}`)
    return [through(mirror), url].filter(Boolean)
  }
  return [url, ...[...exact, ...mirrors.filter((m) => m.exact === false)].map(through)].filter(Boolean)
}

/** The bytes of the first source that answers and passes `check`; each failure is printed and the next source tried. */
async function fetchFirst(urls, { timeout, check = () => undefined } = {}) {
  const problems = []
  for (const url of urls) {
    try {
      const res = await fetch(url, timeout ? { signal: AbortSignal.timeout(timeout) } : {})
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      const problem = check(bytes)
      if (problem) throw new Error(problem)
      console.log(`[runtime] got ${url}`)
      return bytes
    } catch (error) {
      console.log(`[runtime] ${url}: ${error.message}`)
      problems.push(`${url}: ${error.message}`)
    }
  }
  throw new Error(`no source served it:\n${problems.join('\n')}`)
}

// The kernel's bundle needs only sharp at run time; a flat node_modules, since the installers do not keep links.
await rm(join(dist, 'kernel'), { recursive: true, force: true })
// On Windows pnpm is a .cmd, which only a shell runs.
run('pnpm', ['--filter', '@picreation/kernel', 'deploy', '--prod', '--config.node-linker=hoisted', join(dist, 'kernel')], {
  shell: process.platform === 'win32',
})

const platform = { linux: 'linux', darwin: 'darwin', win32: 'win' }[process.platform]
if (!platform) throw new Error(`no Node build for ${process.platform}`)
const archive = `node-v${NODE}-${platform}-${process.arch}${platform === 'win' ? '.zip' : platform === 'darwin' ? '.tar.gz' : '.tar.xz'}`
const base = `https://nodejs.org/dist/v${NODE}`
const rules = JSON.parse(await readFile(rulesFile, 'utf8'))
// Expanded before anything is fetched, so a PICREATION_MIRROR naming no mirror fails even when the archive is cached.
const archiveSources = sources(`${base}/${archive}`, rules, process.env['PICREATION_MIRROR'])
const sums = (await fetchFirst([`${base}/SHASUMS256.txt`], { timeout: SUMS_TIMEOUT })).toString('utf8')
const expected = sums
  .split('\n')
  .find((line) => line.endsWith(`  ${archive}`))
  ?.split(' ')[0]
if (!expected) throw new Error(`SHASUMS256.txt of Node ${NODE} does not list ${archive}`)

const cached = join(cache, archive)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
// Not cached yet, or cut short: either way it is downloaded again.
let bytes = await readFile(cached).catch(() => null)
if (!bytes || sha256(bytes) !== expected) {
  console.log(`[runtime] downloading ${archive}`)
  bytes = await fetchFirst(archiveSources, {
    check: (got) => (sha256(got) === expected ? undefined : 'does not match its SHA-256 in SHASUMS256.txt'),
  })
  await mkdir(cache, { recursive: true })
  await writeFile(`${cached}.part`, bytes)
  await rename(`${cached}.part`, cached)
}

// bsdtar unpacks .zip too. Windows has it in System32, but Git's GNU tar, which cannot read a .zip, can come first on
// the PATH, as it may on GitHub's runners. macOS's tar is bsdtar, and Linux gets a .tar.xz, which GNU tar reads.
const tar = platform === 'win' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
const unpacked = await mkdtemp(join(tmpdir(), 'picreation-node-'))
try {
  run(tar, ['-xf', cached, '-C', unpacked])
  const root = join(unpacked, archive.replace(/\.(zip|tar\.gz|tar\.xz)$/, ''))
  const node = join(dist, 'node')
  await rm(node, { recursive: true, force: true })
  if (platform === 'win') await cp(join(root, 'node.exe'), join(node, 'node.exe'))
  else await cp(join(root, 'bin', 'node'), join(node, 'bin', 'node'), { recursive: true })
  await cp(join(root, 'LICENSE'), join(node, 'LICENSE'))
  console.log(`[runtime] Node ${NODE} for ${platform}-${process.arch} in ${node}`)
} finally {
  await rm(unpacked, { recursive: true, force: true })
}
