import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authorize, install, probe, removeBundles, start, status, stop, type Remote } from './bootstrap'
import { run } from './command'

/** The programs the scripts use that a machine has anyway; each test adds the fakes of the rest. */
const BASE = [
  'sh',
  'uname',
  'getconf',
  'sed',
  'cut',
  'tail',
  'head',
  'cat',
  'cp',
  'mkdir',
  'mktemp',
  'rm',
  'mv',
  'tar',
  'sha256sum',
  'setsid',
  'nohup',
  'sleep',
  'tr',
  'dirname',
  'touch',
  'grep',
  'env',
]

const FAKES = {
  'nvidia-smi': `case "$*" in
  *--query-gpu*) printf 'NVIDIA GeForce RTX 4090, 24564, 550.54.14, 8.9\\nNVIDIA A100-SXM4-80GB, 81920, 550.54.14, 8.0\\n' ;;
  *) printf '| NVIDIA-SMI 550.54.14    Driver Version: 550.54.14    CUDA Version: 12.4     |\\n' ;;
esac`,
  // A container's: its root, then what no data folder goes on (memory, the kernel's, a file mounted on its own, an empty
  // overlay), and a second disk, mounted on the fakes' own folder, which the test may write to.
  df: `printf 'Filesystem Type 1024-blocks Used Available Capacity Mounted on
overlay overlay 104857600 52428800 52428800 50%% /
tmpfs tmpfs 65536 0 65536 0%% /dev
shm tmpfs 65536 0 65536 0%% /dev/shm
/dev/sda1 ext4 1536000000 1150000000 386000000 75%% /etc/hosts
tmpfs tmpfs 4 0 4 0%% /proc/acpi
overlay overlay 0 0 0 -%% %s/..
/dev/nvme0n1p1 ext4 2147483648 0 2147483648 0%% %s
' "\${0%/*}" "\${0%/*}"`,
  python3: `case "$1" in --version) echo 'Python 3.10.12' ;; -c) echo '2.4.0+cu121 12.1' ;; esac`,
  uv: `echo 'uv 0.5.1 (f399a5271 2024-11-08)'`,
  // Root, as on most rented machines.
  id: `echo 0`,
  // Logs its calls; installing libatomic1 puts the library where the fake Node looks for it.
  'apt-get': `echo "$*" >> "\${0%/*}/apt-get.log"
case "$*" in "install -y -q libatomic1") touch "\${0%/*}/libatomic.so.1" ;; esac`,
  // Logs its calls; serves file:// URLs, fails every other download, and answers a probe unless the host says it would not.
  curl: `echo "$*" >> "\${0%/*}/curl.log"
out= url=
while [ $# -gt 0 ]; do
  case $1 in -o) out=$2; shift ;; -w|-r|-m|--retry) shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
case $url in
  file://*) cp "\${url#file://}" "$out" ;;
  *unreachable*) printf '000\\t0.000'; exit 7 ;;
  *) [ "$out" = /dev/null ] || exit 22; printf '206\\t0.125' ;;
esac`,
}

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bootstrap-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** This machine as a remote, with nothing on PATH but the base programs and `fakes`, and `env`, the session's other variables. */
async function machine(fakes: (keyof typeof FAKES)[]): Promise<Remote & { uploads: string[]; env: Record<string, string> }> {
  const bin = join(root, 'bin')
  await mkdir(bin)
  for (const name of BASE) {
    const found = (process.env.PATH ?? '').split(delimiter).find((dir) => existsSync(join(dir, name)))
    if (!found) throw new Error(`${name} is not installed`)
    await symlink(join(found, name), join(bin, name))
  }
  for (const name of fakes) {
    await writeFile(join(bin, name), `#!/bin/sh\n${FAKES[name]}\n`)
    await chmod(join(bin, name), 0o755)
  }
  // A login shell that names nothing, so starting a worker never runs the developer's own shell and its profile.
  const shell = join(root, 'quiet-shell')
  await writeFile(shell, '#!/bin/sh\n', { mode: 0o755 })
  const uploads: string[] = []
  const env: Record<string, string> = { SHELL: shell }
  return {
    uploads,
    env,
    async sh(script, args = []) {
      const ran = await run('sh', ['-s', '--', ...args], { input: script, env: { ...env, PATH: bin } })
      if (ran.code !== 0) throw new Error(ran.stderr)
      return ran.stdout
    },
    async upload(from, to) {
      uploads.push(from)
      await copyFile(from, to)
    },
  }
}

describe('probe', () => {
  it('reads the GPUs, CUDA, disks, Python, torch and uv, and checks the sources and folders asked for', async () => {
    const remote = await machine(['nvidia-smi', 'df', 'python3', 'uv', 'curl'])

    const found = await probe(remote, { urls: ['https://hf-mirror.com', 'https://unreachable.example'], paths: [root, join(root, 'none')] })

    expect(found).toMatchObject({
      arch: (await run('uname', ['-m'])).stdout.trim(),
      glibc: expect.stringMatching(/^\d+\.\d+/),
      fetch: 'curl',
      gpus: [
        { name: 'NVIDIA GeForce RTX 4090', memoryMiB: 24564, driver: '550.54.14', computeCap: '8.9' },
        { name: 'NVIDIA A100-SXM4-80GB', memoryMiB: 81920, driver: '550.54.14', computeCap: '8.0' },
      ],
      cuda: '12.4',
      disks: [
        { filesystem: 'overlay', mount: '/', size: 100 * 2 ** 30, free: 50 * 2 ** 30 },
        { filesystem: '/dev/nvme0n1p1', mount: join(root, 'bin'), size: 2 * 2 ** 40, free: 2 * 2 ** 40, writable: true },
      ],
      python: '3.10.12',
      torch: { version: '2.4.0+cu121', cuda: '12.1' },
      uv: '0.5.1',
      urls: [
        { url: 'https://hf-mirror.com', reachable: true, seconds: 0.125 },
        { url: 'https://unreachable.example', reachable: false, seconds: 0 },
      ],
      paths: [
        { path: root, exists: true },
        { path: join(root, 'none'), exists: false },
      ],
    })
  })

  it('lists only the disks a data folder can live on', async () => {
    const found = await probe(await machine(['df']))

    expect(found.disks.map((d) => d.mount)).toEqual(['/', join(root, 'bin')])
  })

  it('finds no GPU, Python, uv or way to fetch on a bare machine', async () => {
    const remote = await machine(['df'])

    const found = await probe(remote, { urls: ['https://hf-mirror.com'] })

    expect(found).toMatchObject({ fetch: null, gpus: [], cuda: null, python: null, torch: null, uv: null, urls: [{ reachable: false }] })
  })
})

describe('authorize', () => {
  it.each([
    ['a file that does not exist yet', null, 'KEY\n'],
    ['the end of a file whose last line ends', 'OTHER\n', 'OTHER\nKEY\n'],
    ['a line of its own in a file whose last line does not end', 'OTHER', 'OTHER\nKEY\n'],
    ['nothing in a file that has the key already', 'KEY\nOTHER\n', 'KEY\nOTHER\n'],
  ])('adds the key to %s', async (_, before, after) => {
    const remote = await machine([])
    const file = join(root, 'home', '.ssh', 'authorized_keys')
    if (before !== null) {
      await mkdir(join(file, '..'), { recursive: true })
      await writeFile(file, before)
    }

    await authorize(remote, 'KEY', file)

    expect(await readFile(file, 'utf8')).toBe(after)
  })
})

it('makes the folder and the file it adds the key to readable by the user only, as sshd wants', async () => {
  const file = join(root, 'home', '.ssh', 'authorized_keys')

  await authorize(await machine([]), 'KEY', file)

  expect([(await stat(join(file, '..'))).mode & 0o777, (await stat(file)).mode & 0o777]).toEqual([0o700, 0o600])
})

describe('install', () => {
  /** A tar archive of `files`, by path, and its sha256. */
  async function archive(name: string, files: Record<string, string>): Promise<{ file: string; sha256: string }> {
    const dir = join(root, `${name}-tree`)
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true })
      await writeFile(join(dir, path), content, { mode: 0o755 })
    }
    const file = join(root, `${name}.tar`)
    await run('tar', ['-cf', file, '-C', dir, '.'])
    return {
      file,
      sha256: createHash('sha256')
        .update(await readFile(file))
        .digest('hex'),
    }
  }

  /** Node that runs, or with `lacking` one that does not until libatomic is installed, as on a minimal image. */
  async function setUp({ lacking = false, fakes = [] }: { lacking?: boolean; fakes?: (keyof typeof FAKES)[] } = {}) {
    const remote = await machine(['curl', ...fakes])
    const library = join(root, 'bin', 'libatomic.so.1')
    const loader = `echo "$0: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory" >&2`
    const runs = lacking ? `[ -e '${library}' ] || { ${loader}; exit 127; }\necho v26.13.1` : 'echo v26.13.1'
    const node = await archive('node', {
      'node-v26.13.1-linux-x64/bin/node': `#!/bin/sh\n${runs}\n`,
      'node-v26.13.1-linux-x64/include/node.h': '',
    })
    const bundle = await archive('bundle', { 'dist/cli.js': 'kernel' })
    // A space in the folder, as the scripts must quote it.
    const dataDir = join(root, 'persist dir', 'picreation')
    const options = {
      dataDir,
      nodeUrls: ['https://nodejs.org/dist/v26.13.1/node.tar', `file://${node.file}`],
      nodeSha256: node.sha256,
      bundle,
    }
    return { remote, node, bundle, dataDir, options }
  }

  it('fetches Node from the first source that works, telling each it tries, keeps only bin/node, and unpacks the bundle', async () => {
    const { remote, node, bundle, dataDir, options } = await setUp()
    const sources: string[] = []

    const installed = await install(remote, options, { source: (url) => sources.push(url) })

    expect(sources).toEqual(options.nodeUrls)
    expect(installed).toEqual({ node: `${dataDir}/node/${node.sha256}/bin/node`, worker: `${dataDir}/worker/${bundle.sha256}` })
    expect(await readdir(join(dataDir, 'node', node.sha256), { recursive: true })).toEqual(['bin', 'bin/node'])
    expect(await readFile(join(installed.worker, 'dist/cli.js'), 'utf8')).toBe('kernel')
  })

  it('installs the system library Node lacks on a minimal image, telling the package', async () => {
    const { remote, options } = await setUp({ lacking: true, fakes: ['id', 'apt-get'] })
    const packages: string[] = []

    await install(remote, options, { systemPackage: (name) => packages.push(name) })

    expect(packages).toEqual(['libatomic1'])
    expect(await readFile(join(root, 'bin', 'apt-get.log'), 'utf8')).toBe('install -y -q libatomic1\n')
  })

  it('names the missing library and the command that installs it when it may not install it', async () => {
    const { remote, options } = await setUp({ lacking: true, fakes: ['apt-get'] })
    await writeFile(join(root, 'bin', 'id'), '#!/bin/sh\necho 1000\n', { mode: 0o755 })

    await expect(install(remote, options)).rejects.toThrow(
      /^缺少系统库 libatomic\.so\.1：请在机器上运行 sudo apt install libatomic1 后重试$/,
    )
  })

  it('refuses Node whose sha256 is not the one asked for, and leaves nothing behind', async () => {
    const { remote, dataDir, options } = await setUp()

    await expect(install(remote, { ...options, nodeSha256: '0'.repeat(64) })).rejects.toThrow(/gave no archive with sha256 0{64}/)
    expect(await readdir(join(dataDir, 'node'))).toEqual([])
  })

  it('neither fetches Node nor uploads the bundle a second time', async () => {
    const { remote, options } = await setUp()

    await install(remote, options)
    await install(remote, options)

    expect((await readFile(join(root, 'bin', 'curl.log'), 'utf8')).trim().split('\n')).toHaveLength(2)
    expect(remote.uploads).toHaveLength(1)
  })

  it('removes every bundle but the one kept, and leaves an upload or unpacking under way', async () => {
    const [kept, old] = ['a'.repeat(64), 'b'.repeat(64)]
    const dataDir = join(root, 'data')
    for (const name of [kept, old, '.part.x1y2z3']) await mkdir(join(dataDir, 'worker', name), { recursive: true })
    await writeFile(join(dataDir, 'worker', `.${old}.upload`), '')

    await removeBundles(await machine([]), dataDir, kept)

    expect((await readdir(join(dataDir, 'worker'))).sort()).toEqual([`.${old}.upload`, '.part.x1y2z3', kept])
  })
})

// The scripts read /proc, which only Linux has; remote machines are Linux.
describe.skipIf(process.platform !== 'linux')('start, status and stop (Linux only, as they read /proc)', () => {
  /** Writes the stand-in's worker.json, with its pid, as the kernel does once it listens. */
  const WRITE_WORKER_FILE = `printf '{"port":4242,"token":"t","protocol":1,"version":"0.1.0","pid":%s}' $$ > "$2/worker.json"`
  /**
   * A stand-in for the worker, with `--data <data>` in its argv as the kernel has: writes its worker.json, then runs
   * until TERM, which it passes on to its child.
   */
  const worker = (data: string) => [
    'sh',
    '-c',
    `${WRITE_WORKER_FILE}; trap 'kill $! 2>/dev/null; exit' TERM; sleep 300 & wait`,
    // In its argv where the kernel's script is, so the bundle it runs is told by it.
    `${bundle}/dist/cli.js`,
    '--data',
    data,
  ]
  /** Whether process `pid` runs; a zombie, killed but not yet reaped, does not. */
  const alive = (pid: number) =>
    existsSync(`/proc/${pid}/stat`) && readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/.*\) /s, '')[0] !== 'Z'
  let remote: Awaited<ReturnType<typeof machine>>
  let data: string
  let bundle: string
  beforeEach(async () => {
    bundle = join(root, 'worker', 'c'.repeat(64))
    remote = await machine([])
    data = join(root, 'worker data')
  })
  afterEach(() => stop(remote, data))

  it('starts the worker detached, so it runs on after the script, tells the bundle it runs, and stops it', async () => {
    const started = await start(remote, data, worker(data))

    expect(started).toMatchObject({ port: 4242, token: 't' })
    expect(await status(remote, data)).toEqual({ gateway: false, worker: { ...started, bundle } })
    await stop(remote, data)
    expect((await status(remote, data)).worker).toBeNull()
  })

  it('tells a worker that a server’s gateway runs by its gateway.json', async () => {
    const started = await start(remote, data, worker(data))
    await writeFile(join(data, 'gateway.json'), JSON.stringify({ haltAllowed: false }))

    expect(await status(remote, data)).toEqual({ gateway: true, worker: { ...started, bundle } })
  })

  it('finds the worker already running rather than starting a second', async () => {
    const first = await start(remote, data, worker(data))

    expect(await start(remote, data, worker(data))).toEqual(first)
  })

  it('takes a worker.json whose pid another process now has for no worker, and leaves that process be', async () => {
    const other = spawn('sleep', ['300'], { stdio: 'ignore' })
    const leftBehind = () =>
      writeFile(join(data, 'worker.json'), JSON.stringify({ port: 1, token: 'old', protocol: 1, version: '0.1.0', pid: other.pid }))
    try {
      await mkdir(data, { recursive: true })
      await leftBehind()

      expect((await status(remote, data)).worker).toBeNull()
      await stop(remote, data)
      expect(alive(other.pid ?? 0)).toBe(true)
      await leftBehind()
      expect(await start(remote, data, worker(data))).toMatchObject({ token: 't' })
    } finally {
      other.kill()
    }
  })

  it('kills the worker with the processes it started when it ignores TERM past the grace period', async () => {
    const child = join(root, 'child.pid')
    const stubborn = ['sh', '-c', `trap '' TERM; sleep 300 & echo $! > "$3"; ${WRITE_WORKER_FILE}; wait`, 'worker', '--data', data, child]
    await start(remote, data, stubborn)
    const sleeper = Number(await readFile(child, 'utf8'))
    try {
      await stop(remote, data, 1)

      await vi.waitFor(() => expect(alive(sleeper)).toBe(false))
      expect((await status(remote, data)).worker).toBeNull()
    } finally {
      await run('kill', ['-KILL', String(sleeper)])
    }
  })

  it('starts the worker with the proxy the user’s own shell names, and keeps one the session has', async () => {
    const shell = join(root, 'login-shell')
    const greeting = `echo 'Welcome'; echo 'https_proxy=http://10.0.0.7:12798'; echo 'NO_PROXY=shell.example'; echo 'LANG=C'`
    await writeFile(shell, `#!/bin/sh\n${greeting}\n`, { mode: 0o755 })
    Object.assign(remote.env, { SHELL: shell, NO_PROXY: 'session.example' })
    const seen = join(root, 'seen')
    const told = `printf '%s %s %s' "$https_proxy" "$NO_PROXY" "\${LANG:-}" > "$3"; ${WRITE_WORKER_FILE}; trap 'kill $! 2>/dev/null; exit' TERM; sleep 300 & wait`

    await start(remote, data, ['sh', '-c', told, 'worker', '--data', data, seen])

    expect(await readFile(seen, 'utf8')).toBe('http://10.0.0.7:12798 session.example ')
  })

  it('refuses with the end of its log when the worker exits before it is ready', async () => {
    const failing = ['sh', '-c', 'echo "no GPU driver" >&2; exit 3', 'worker', '--data', data]

    await expect(start(remote, data, failing)).rejects.toThrow(/no GPU driver/)
  })
})
