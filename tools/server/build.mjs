// `pnpm build:server`: the server's tarball for this machine's processor, dist/server/picreation-server-<version>-linux-
// <x64|arm64>.tar.gz, and its .sha256 in sha256sum's format. It runs on Linux only, natively per processor, as sharp's
// platform package installs for the build machine alone. The app's own build makes the kernel and the page, and
// apps/desktop/scripts/runtime.mjs the kernel with its production dependencies and the official Node, checked against
// its published SHA-256; this lays them out as an install (`packages/kernel/src/gateway/update.ts` describes it) and
// packs it. The version is the app's, which a release tag matches.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const desktop = join(repo, 'apps', 'desktop')
const here = fileURLToPath(new URL('.', import.meta.url))

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: repo })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`)
}

const machine = { x64: 'x64', arm64: 'arm64' }[process.arch]
if (process.platform !== 'linux' || !machine)
  throw new Error(`the server is built on Linux x64 or arm64, not ${process.platform}-${process.arch}`)
const { version } = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'))
const name = `picreation-server-${version}-linux-${machine}`
const out = join(repo, 'dist', 'server')
const top = join(out, name)
const app = join(top, 'app')

run('pnpm', ['build'])
run('node', [join(desktop, 'scripts', 'runtime.mjs')])

await rm(top, { recursive: true, force: true })
await mkdir(app, { recursive: true })
await cp(join(desktop, 'dist', 'node'), join(app, 'node'), { recursive: true })
// As electron-builder.yml copies them into an installed app: no lockfile or links into the kernel, and plugins without
// their development files.
await cp(join(desktop, 'dist', 'kernel'), join(app, 'kernel'), {
  recursive: true,
  filter: (path) => !/(^|\/)(pnpm-[^/]*\.yaml|node_modules\/\.bin)$/.test(path.split(sep).join('/')),
})
await cp(join(desktop, 'out', 'renderer'), join(app, 'web'), { recursive: true })
const plugins = join(repo, 'plugins')
await cp(plugins, join(app, 'plugins'), {
  recursive: true,
  filter: (path) => {
    const parts = relative(plugins, path).split(sep)
    if (parts[0] === 'easytier') return false
    const file = parts.at(-1) ?? ''
    return !parts.includes('node_modules') && !parts.includes('test') && !/\.test\.ts$|^tsconfig\.json$|^package\.json$/.test(file)
  },
})
// The sample board the first run offers, as the desktop app ships it.
await cp(join(desktop, 'resources', 'sample-board.picreation'), join(app, 'sample-board.picreation'))
// The scripts are laid out here as in the install: bin/ and run.sh only run app/'s, which come with each version.
for (const script of ['bin/picreation-server', 'run.sh', 'app/bin/picreation-server', 'app/run.sh']) {
  await mkdir(dirname(join(top, script)), { recursive: true })
  await cp(join(here, script), join(top, script))
  await chmod(join(top, script), 0o755)
}
await cp(join(here, 'picreation-server.service'), join(top, 'picreation-server.service'))
await cp(join(repo, 'LICENSE'), join(top, 'LICENSE'))

const tarball = join(out, `${name}.tar.gz`)
run('tar', ['-czf', tarball, '--owner=0', '--group=0', '--numeric-owner', '-C', out, name])
const sha256 = createHash('sha256')
  .update(await readFile(tarball))
  .digest('hex')
await writeFile(`${tarball}.sha256`, `${sha256}  ${name}.tar.gz\n`)
await rm(top, { recursive: true, force: true })
console.log(`[server] ${tarball}`)
