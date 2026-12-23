/**
 * Updating a server installed from its tarball: `picreation-server update` (see `tools/server/`). An install is a
 * folder with `bin/picreation-server`, `run.sh`, a systemd sample and `app/`, the version itself: the Node it runs on
 * (`app/node`), the kernel (`app/kernel`), the page (`app/web`), the built-in plugins (`app/plugins`), and the scripts
 * that start it (`app/bin/picreation-server`, `app/run.sh`), which the install's `bin/picreation-server` and `run.sh`
 * only find and run. Everything a version runs with is inside `app/` so that one rename changes the whole version. An
 * update unpacks a release's tarball into `<install>/.staged` and checks it, then renames its `app/` into place,
 * keeping the one before as `app.previous/`, which `update --rollback` exchanges back.
 *
 * A running gateway, the holder of `<root>/.lock`, is asked first: `update` writes `<root>/update.json` and sends it
 * SIGUSR2. The gateway pauses the worker's queue, waits up to 10 minutes for the jobs running and the films being made
 * (not at all with `--now`), stops its kernels and the worker, puts the release in place itself and answers in the same
 * file, then exits with `UPDATE_EXIT`, on which `run.sh`, the systemd unit and the Docker image start it again. As the
 * gateway swaps before it exits, whatever starts it again starts the new version, never half of one. With no gateway
 * running, `update` holds the root's lock while it swaps, so none starts meanwhile.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import { envProxy } from '../download'
import { Held, LOCK, takeLock } from '../lock'
import { RuleFiles } from '../net/rules'
import { Net } from '../net/service'
import { discoverPlugins } from '../plugins'
import { alive } from '../processMark'
import { writeAtomic } from '../project'
import type { JobList } from '../shared/calls/worker'
import { DEFAULT_NET } from '../shared/prefs'
import { Workspace } from '../workspace'
import { execRun } from './tls'
import { WORKER_DIR } from './worker'

/** What a gateway that stopped for an update exits with (EX_TEMPFAIL): whatever runs it starts it again. */
export const UPDATE_EXIT = 75

const APP = 'app'
const PREVIOUS = 'app.previous'
const STAGED = '.staged'
const DOWNLOADS = '.downloads'
const REQUEST = 'update.json'
/** How long a gateway asked to update waits for the jobs running before it stops them. */
const JOBS_MS = 10 * 60_000
const JOBS_POLL_MS = 5000
/** How long `update` waits for the gateway's answer: its jobs, then its kernels and its worker, a minute each at most. */
const ANSWER_MS = JOBS_MS + 5 * 60_000
const POLL_MS = 1000
/** How long whatever runs the gateway has to start it again, a self-signed certificate's first making included. */
const RESTART_MS = 60_000
/** The releases on GitHub: `latest`, or `tags/v<version>` for one version. */
export const RELEASES = 'https://api.github.com/repos/ShallowElec/PiCreation/releases'

/** A release as GitHub's API describes it, as far as the server's tarballs go. */
export interface Release {
  tag_name: string
  assets: { name: string; size: number; browser_download_url: string; digest?: string | null }[]
}

/** The server's tarball for Linux on `cpu` (`x64`, `arm64`) in `release`, with the SHA-256 GitHub published for it. */
export function serverAsset(release: Release, cpu: string): { name: string; url: string; size: number; sha256: string } {
  const asset = release.assets.find((a) => new RegExp(`^picreation-server-[^/]+-linux-${cpu}\\.tar\\.gz$`).test(a.name))
  if (!asset) throw new Error(`版本 ${release.tag_name} 里没有 linux-${cpu} 的服务器`)
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '')?.[1]
  if (!sha256) throw new Error(`${asset.name} 没有发布 SHA-256，无法核对`)
  return { name: asset.name, url: asset.browser_download_url, size: asset.size, sha256 }
}

/** What `<root>/update.json` asks the gateway, and, once `done`, what it answers: `error` when the swap failed. */
export interface UpdateRequest {
  install: string
  rollback: boolean
  now: boolean
  done?: boolean
  error?: string
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Throws unless `tarball` matches the SHA-256 in `<tarball>.sha256` beside it, when there is one. */
async function checkSum(tarball: string): Promise<void> {
  const listed = await readIfThere(`${tarball}.sha256`)
  if (listed === null) return
  const hash = createHash('sha256')
  await pipeline(createReadStream(tarball), hash)
  if (listed.split(/\s/)[0] !== hash.digest('hex')) throw new Error(`和 ${basename(tarball)}.sha256 里的 SHA-256 不符`)
}

/**
 * Unpacks `tarball` into `<install>/.staged` and checks that it is a whole release this machine runs; throws when it is
 * not, and `updateCommand` removes what was unpacked.
 */
async function stage(tarball: string, install: string): Promise<void> {
  const staged = join(install, STAGED)
  await rm(staged, { recursive: true, force: true })
  await mkdir(staged, { recursive: true })
  try {
    await checkSum(tarball)
    // Under the tarball's one top folder, named for the release, is the install.
    await execRun('tar', ['-xzf', tarball, '-C', staged, '--strip-components=1'])
    for (const file of [['kernel', 'dist', 'cli.js'], ['bin', 'picreation-server'], ['run.sh']]) await access(join(staged, APP, ...file))
    // A release for another processor has a Node that does not run here.
    const { stdout } = await execRun(join(staged, APP, 'node', 'bin', 'node'), ['--version'])
    if (!/^v\d+\./.test(stdout)) throw new Error(`它的 Node 对 --version 回答 ${JSON.stringify(stdout.trim())}`)
  } catch (error) {
    throw new Error(`${tarball} 不是这台机器能用的完整 PiCreation 服务器版本，什么都没有改：${message(error)}`, { cause: error })
  }
}

/**
 * Puts the staged release in place of `<install>/app`, which is kept as `app.previous`; with `rollback`, exchanges
 * the two. A rename that fails puts back what it moved.
 */
async function swap(install: string, rollback: boolean): Promise<void> {
  const app = join(install, APP)
  const previous = join(install, PREVIOUS)
  if (rollback) {
    const aside = join(install, `${APP}.rollback`)
    await rename(app, aside)
    try {
      await rename(previous, app)
    } catch (error) {
      await rename(aside, app)
      throw error
    }
    await rename(aside, previous)
    return
  }
  const staged = join(install, STAGED, APP)
  // Before the version kept for a rollback goes: with nothing staged, it stays.
  await access(staged)
  await rm(previous, { recursive: true, force: true })
  await rename(app, previous)
  try {
    await rename(staged, app)
  } catch (error) {
    await rename(previous, app)
    throw error
  }
  await rm(join(install, STAGED), { recursive: true, force: true })
}

/**
 * Pauses the worker's queue and, with `wait`, waits until none of its jobs runs and none of the kernels' `films` is being
 * made, for 10 minutes at most: the gateway's part before it stops for an update. The jobs waiting stay queued for the
 * worker of the new version.
 */
export async function finishJobs(
  call: <T>(name: string, args: unknown[]) => Promise<T>,
  films: () => number,
  wait: boolean,
  log: (line: string) => void,
): Promise<void> {
  let answers = true
  /** What the worker answers `name`; null from the first time it does not answer, as it then runs no job to wait for. */
  const ask = async <T>(name: string): Promise<T | null> => {
    if (!answers) return null
    try {
      return await call<T>(name, [])
    } catch (error) {
      answers = false
      log(`stopping for an update without waiting for the worker's jobs: ${message(error)}`)
      return null
    }
  }
  await ask('queuePause')
  const until = Date.now() + JOBS_MS
  while (wait) {
    const jobs = (await ask<JobList>('jobsList'))?.queue ?? []
    const running = jobs.filter((job) => job.state === 'running').length + films()
    if (!running) return
    if (Date.now() >= until) return log(`stopping for an update with ${running} jobs still running after ${JOBS_MS / 60_000} minutes`)
    await new Promise((resolve) => setTimeout(resolve, JOBS_POLL_MS))
  }
}

/**
 * The SIGUSR2 that `update` sends, heard from the moment `serve` starts. `update` finds the gateway by the root's lock,
 * which the gateway takes long before it serves, and a process with no listener for SIGUSR2 is ended by it, leaving its
 * worker running. One heard while the gateway starts is acted on once it serves.
 */
export class UpdateAsks {
  #asked = Promise.withResolvers<void>()

  constructor(signals: Pick<NodeJS.EventEmitter, 'on'> = process) {
    signals.on('SIGUSR2', () => this.#asked.resolve())
  }

  /** Resolves on the next SIGUSR2, at once for one heard since the last call. */
  async next(): Promise<void> {
    await this.#asked.promise
    this.#asked = Promise.withResolvers()
  }
}

/**
 * Serves until `stopped`, or until asked with a request in `<root>/update.json` and the jobs are finished (`finish`):
 * the request to answer once the gateway has closed. Null when it stops without one, as when stopped while it waits for
 * the jobs (by systemd, say): the version in place stays.
 */
export async function serveUntil(
  root: string,
  stopped: Promise<void>,
  asks: UpdateAsks,
  finish: (wait: boolean) => Promise<void>,
  log: (line: string) => void,
): Promise<UpdateRequest | null> {
  const stop = stopped.then(() => null)
  for (;;) {
    if ((await Promise.race([stop, asks.next().then(() => true)])) === null) return null
    // A request it cannot read is no reason to stop serving.
    const request = await readRequest(root).catch((error: unknown) => {
      log(`could not read ${join(root, REQUEST)}: ${String(error)}`)
      return null
    })
    if (!request) {
      log(`asked to update without a request in ${join(root, REQUEST)}; running on`)
      continue
    }
    log(request.rollback ? 'stopping to go back to the version before' : 'stopping for an update')
    return Promise.race([finish(!request.now).then(() => request), stop])
  }
}

/** The update `<root>/update.json` asks for and the gateway has not answered; null when there is none. */
async function readRequest(root: string): Promise<UpdateRequest | null> {
  const request = await readJson(root)
  return request && !request.done ? request : null
}

/** The text of `file`; null when there is none. */
const readIfThere = (file: string): Promise<string | null> =>
  readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })

async function readJson(root: string): Promise<UpdateRequest | null> {
  const text = await readIfThere(join(root, REQUEST))
  return text === null ? null : (JSON.parse(text) as UpdateRequest)
}

/**
 * The gateway, stopped for `request`, puts the release in place and answers `update` whether it could; answers why
 * not, when it could not.
 */
export async function answerRequest(root: string, request: UpdateRequest): Promise<string | undefined> {
  let error: string | undefined
  try {
    await swap(request.install, request.rollback)
  } catch (failed) {
    // The version before stays in place and starts again; `update` says why.
    error = message(failed)
  }
  await writeAtomic(join(root, REQUEST), JSON.stringify({ ...request, done: true, ...(error ? { error } : {}) }), 0o600)
  return error
}

/**
 * The network as the server's own downloads use it: the mirror rules of the install's built-in plugins the owner has not
 * turned off, and the worker's network settings (its proxy, else the environment's, and whether and which mirrors serve).
 */
export async function serverNet(install: string, root: string, warn: (line: string) => void): Promise<Net> {
  const worker = join(root, WORKER_DIR)
  const prefs = await new Workspace(join(worker, 'projects'), join(worker, 'prefs.json')).prefs()
  const { plugins } = await discoverPlugins([join(install, APP, 'plugins')])
  const contributions = new Contributions(APP_MANIFEST, () => undefined)
  contributions.rebuild(
    plugins.map(({ manifest, dir }) => ({ manifest, dir, builtIn: true, enabled: !prefs.disabledPlugins?.includes(manifest.id) })),
  )
  const rules = new RuleFiles(warn)
  rules.read(contributions)
  const settings = prefs.net ?? DEFAULT_NET
  const proxy = settings.proxy || envProxy(process.env, warn)
  const net = new Net({ rules: () => rules.rules(), settings: () => ({ ...settings, proxy }), error: warn })
  net.apply()
  return net
}

/**
 * Downloads the newest release's tarball for this machine into `<install>/.downloads`, checked against its digest. The
 * release's metadata comes from GitHub itself, as a mirror could vouch for its own bytes; the tarball from whichever
 * source `serverNet` finds.
 */
async function downloadLatest(install: string, root: string, print: (line: string) => void): Promise<string> {
  const machine = process.platform === 'linux' && { x64: 'x64', arm64: 'arm64' }[process.arch as string]
  if (!machine) throw new Error('PiCreation 服务器只有 Linux x64 和 arm64 的版本')
  const net = await serverNet(install, root, print)
  const release = await net.json<Release>(`${RELEASES}/latest`, { headers: { accept: 'application/vnd.github+json' } })
  const asset = serverAsset(release, machine)
  const file = join(install, DOWNLOADS, asset.name)
  await mkdir(dirname(file), { recursive: true })
  print(`正在下载 ${asset.name}…`)
  const { mirror } = await net.download(
    { urls: [asset.url], target: file, size: asset.size, sha256: asset.sha256 },
    new AbortController().signal,
    () => undefined,
  )
  if (mirror) print(`已从镜像 ${mirror.name} 下载并核对`)
  return file
}

/** Holds `<root>/.lock` when no gateway runs on the root; else the pid of the one that does. */
async function rootLock(root: string): Promise<{ unlock: () => Promise<void> } | { gateway: number }> {
  try {
    return { unlock: await takeLock(join(root, LOCK), 'home') }
  } catch (error) {
    if (!(error instanceof Held)) throw error
    const { pid, host, elsewhere } = error.holder
    // The signal that asks a gateway to update ends any other program.
    if (!error.sure) {
      const unsure = elsewhere ? `无法确认「${host}」上的服务器是否还在运行` : `无法确认进程 ${pid} 是不是服务器`
      throw new Error(`${unsure}：停止服务器后重试，仍然不行时删除 ${join(root, LOCK)}`, { cause: error })
    }
    return { gateway: pid }
  }
}

/** The gateway's answer to the request; `gone` when it exited without one, `late` past the time it has. */
async function answerOf(root: string, gateway: number): Promise<UpdateRequest | 'gone' | 'late'> {
  const until = Date.now() + ANSWER_MS
  for (;;) {
    const running = alive(gateway)
    // Read after looking whether it runs: one that answered and exited meanwhile has its answer read.
    const request = await readJson(root)
    if (request?.done) return request
    if (!running) return 'gone'
    if (Date.now() >= until) return 'late'
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/** Whether a gateway other than `before` runs on the root within a minute, as whatever runs it starts it again. */
async function restarted(root: string, before: number): Promise<boolean> {
  const until = Date.now() + RESTART_MS
  while (Date.now() < until) {
    // The gateway writes the file once it serves.
    const pid = Number(await readIfThere(join(root, 'gateway.pid')))
    if (pid > 0 && pid !== before && alive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  return false
}

const USAGE = `picreation-server update <picreation-server-<version>-linux-<arch>.tar.gz> | --latest | --rollback --root <dir> [--now]`

/** `picreation-kernel update --install <dir> …`, which `bin/picreation-server update` runs with its own install. */
export async function updateCommand(argv: string[], print: (line: string) => void): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      install: { type: 'string' },
      root: { type: 'string' },
      latest: { type: 'boolean', default: false },
      rollback: { type: 'boolean', default: false },
      now: { type: 'boolean', default: false },
    },
  })
  const { latest, rollback, now } = values
  if (
    !values.install ||
    !values.root ||
    positionals.length > 1 ||
    [positionals.length === 1, latest, rollback].filter(Boolean).length !== 1
  )
    throw new Error(USAGE)
  const install = resolve(values.install)
  const root = resolve(values.root)
  const unlock = await takeLock(join(install, '.update.lock')).catch((error: unknown) => {
    if (error instanceof Held) throw new Error(`另一个更新（pid ${error.holder.pid}）正在进行`)
    throw error
  })
  /** The staged release is the gateway's to put in place until it answers. */
  let keepStaged = false
  try {
    if (rollback) {
      await access(join(install, PREVIOUS)).catch(() => {
        throw new Error('没有可回退的版本')
      })
    } else await stage(latest ? await downloadLatest(install, root, print) : resolve(positionals[0]!), install)
    const done = rollback ? '已回退到上一个版本' : '已更新'
    const held = await rootLock(root)
    if ('unlock' in held) {
      try {
        await swap(install, rollback)
      } finally {
        await held.unlock()
      }
      return print(`${done}；服务器没有在运行，下次启动时用这个版本`)
    }
    await writeAtomic(join(root, REQUEST), JSON.stringify({ install, rollback, now } satisfies UpdateRequest), 0o600)
    keepStaged = true
    process.kill(held.gateway, 'SIGUSR2')
    print(now ? '正在停止服务器…' : `正在等服务器上运行中的任务结束（最多 ${JOBS_MS / 60_000} 分钟），然后停止服务器…`)
    const answer = await answerOf(root, held.gateway)
    if (answer === 'late')
      throw new Error(`服务器 ${ANSWER_MS / 60_000} 分钟内没有停下；它停下时仍会换成这个版本，见 ${join(root, 'gateway.log')}`)
    keepStaged = false
    await rm(join(root, REQUEST), { force: true })
    if (answer === 'gone') throw new Error(`服务器没有换版本就退出了，什么都没有改，见 ${join(root, 'gateway.log')}`)
    if (answer.error) throw new Error(`服务器无法换用这个版本，仍用原来的：${answer.error}`)
    print(
      (await restarted(root, held.gateway))
        ? `${done}，服务器已经重新启动`
        : `${done}，但服务器没有在 ${RESTART_MS / 1000} 秒内重新启动：由 run.sh、systemd 或 Docker 运行的服务器会自己重新启动，直接运行的请再运行一次 picreation-server serve`,
    )
  } finally {
    if (!keepStaged) await rm(join(install, STAGED), { recursive: true, force: true })
    await rm(join(install, DOWNLOADS), { recursive: true, force: true })
    await unlock()
  }
}
