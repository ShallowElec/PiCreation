// Puts what an installed app's kernel runs on into dist/, for electron-builder to copy into resources: the kernel with
// its production dependencies (dist/kernel), and the Node it runs on (dist/node) for this machine's platform and
// architecture. Node comes from nodejs.org at the version pinned here, checked against the release's SHASUMS256.txt,
// and is kept in ~/.cache/picreation/node so a second build downloads nothing.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The Node the kernel ships with: the current LTS, within the kernel's `engines`. */
const NODE = '26.13.1'

const app = fileURLToPath(new URL('..', import.meta.url))
const dist = join(app, 'dist')
const cache = join(homedir(), '.cache', 'picreation', 'node')

function run(command, args, options = {}) {
  // pnpm and tar are found on the PATH; on Windows pnpm is a .cmd, which only a shell runs.
  const result = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`)
}

async function fetchBytes(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

// The kernel's bundle needs only sharp at run time; a flat node_modules, since the installers do not keep links.
await rm(join(dist, 'kernel'), { recursive: true, force: true })
run('pnpm', ['--filter', '@picreation/kernel', 'deploy', '--prod', '--config.node-linker=hoisted', join(dist, 'kernel')])

const platform = { linux: 'linux', darwin: 'darwin', win32: 'win' }[process.platform]
if (!platform) throw new Error(`no Node build for ${process.platform}`)
const archive = `node-v${NODE}-${platform}-${process.arch}${platform === 'win' ? '.zip' : platform === 'darwin' ? '.tar.gz' : '.tar.xz'}`
const base = `https://nodejs.org/dist/v${NODE}`
const sums = (await fetchBytes(`${base}/SHASUMS256.txt`)).toString('utf8')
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
  bytes = await fetchBytes(`${base}/${archive}`)
  if (sha256(bytes) !== expected) throw new Error(`${archive} does not match its SHA-256 in SHASUMS256.txt`)
  await mkdir(cache, { recursive: true })
  await writeFile(`${cached}.part`, bytes)
  await rename(`${cached}.part`, cached)
}

// tar unpacks .zip too where it is bsdtar, as on Windows and macOS.
const unpacked = await mkdtemp(join(tmpdir(), 'picreation-node-'))
try {
  run('tar', ['-xf', cached, '-C', unpacked])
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
