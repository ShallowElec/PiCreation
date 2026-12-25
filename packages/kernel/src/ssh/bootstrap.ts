/**
 * Setting a machine up over SSH: what it has (`probe`), Node and the worker bundle on it (`install`), and the worker's
 * life (`start`, `status`, `stop`). Each step is a POSIX shell script fed to `sh -s` on the machine, so it needs nothing
 * there but a shell, coreutils, tar and curl or wget; rented boxes are containers without systemd, which is why the
 * worker is started detached and found again by its `worker.json`. Linux only, as remote machines are: the scripts
 * read `/proc`. A machine opened to several people runs a server's gateway instead, started the same way (`serveStart`),
 * which runs the worker on the same folder.
 */
import type { GatewayFile } from '../gateway/halt'
import type { MachineProbe, MachineServer } from '../shared/calls/machines'
import { because } from '../shared/reason'
import { workerFileSchema, type WorkerFile } from '../worker'
import { sendFile, ssh, SshError, type Connection } from './command'

/** A machine to run scripts on: through ssh, or in tests this machine's own `sh`. */
export interface Remote {
  /** Runs `script` with `sh -s`, `args` as its parameters; returns what it printed, rejecting when it fails. */
  sh(script: string, args?: readonly string[]): Promise<string>
  /** Copies local file `from` to `to` there, telling `sent` the bytes sent so far as they go. */
  upload(from: string, to: string, sent?: (bytes: number) => void): Promise<void>
}

export function sshRemote(connection: Connection): Remote {
  return {
    sh: (script, args = []) => ssh(connection, ['sh', '-s', '--', ...args], script),
    upload: (from, to, sent) => sendFile(connection, from, to, sent),
  }
}

/** Fetches with curl or else wget, as images come with one or the other; `fetch <url> <file>`. */
const FETCH = `
fetcher() { if command -v curl >/dev/null 2>&1; then echo curl; elif command -v wget >/dev/null 2>&1; then echo wget; fi; }
fetch() {
  case $(fetcher) in
    curl) curl -fsSL --retry 2 -o "$2" "$1" ;;
    wget) wget -q -O "$2" "$1" ;;
    *) echo "neither curl nor wget is installed" >&2; return 1 ;;
  esac
}
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
`

/**
 * Prints one tab-separated line per fact. The caller's `url:` and `path:` parameters are checked too: which sources the
 * machine reaches and which platform's folders it has, both of which plugins know and this file does not.
 */
const PROBE = `${FETCH}
say() { printf '%s\\t%s\\n' "$1" "$2"; }
say arch "$(uname -m)"
say kernel "$(uname -r)"
say home "$HOME"
say glibc "$(getconf GNU_LIBC_VERSION 2>/dev/null)"
say fetch "$(fetcher)"
if command -v nvidia-smi >/dev/null 2>&1; then
  # compute_cap is a field of drivers from 510 on; an older one refuses the whole query with it.
  { nvidia-smi --query-gpu=name,memory.total,driver_version,compute_cap --format=csv,noheader,nounits 2>/dev/null ||
    nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits; } |
    while IFS= read -r line; do say gpu "$line"; done
  # Newer drivers (620 does, 595 does not) call it "CUDA UMD Version", beside the kernel driver's "KMD Version".
  say cuda "$(nvidia-smi | sed -n 's/.*CUDA \\(UMD \\)\\{0,1\\}Version: *\\([0-9.]*\\).*/\\2/p' | head -n 1)"
fi
# Only disks the data folder can live on: not memory, the kernel's own file systems, images, a file mounted on its own
# (a container's /etc/hosts), or one with no room at all. Whether this user may write there, in the mount itself or
# in a home folder on it: a read-only mount, or another user's, is no place for the data folder.
df -PkT | tail -n +2 | while read -r fs type size used free capacity mount; do
  case $type in tmpfs|devtmpfs|ramfs|proc|sysfs|devpts|mqueue|cgroup|cgroup2|securityfs|debugfs|tracefs|configfs|fusectl|pstore|bpf|efivarfs|hugetlbfs|autofs|nsfs|squashfs) continue ;; esac
  case $mount in /dev|/dev/*|/proc|/proc/*|/sys|/sys/*|/run|/run/*) continue ;; esac
  if [ "$size" = 0 ] || [ ! -d "$mount" ]; then continue; fi
  writable=no
  if [ -w "$mount" ]; then writable=yes; fi
  case "$HOME/" in "\${mount%/}"/*) if [ -w "$HOME" ]; then writable=yes; fi ;; esac
  printf 'disk\t%s\t%s %s %s %s\n' "$writable" "$fs" "$size" "$free" "$mount"
done
py=$(command -v python3 || command -v python || true)
if [ -n "$py" ]; then
  say python "$("$py" --version 2>&1)"
  say torch "$("$py" -c 'import torch; print(torch.__version__, torch.version.cuda or "")' 2>/dev/null)"
fi
if command -v uv >/dev/null 2>&1; then say uv "$(uv --version)"; fi
# The sources are asked at once, each within 10 s, so many of them take no longer than one; each prints one short line.
for arg; do
  case $arg in
    url:*) (
      url=\${arg#url:}
      case $(fetcher) in
        # One byte is enough to know the source answers, and how fast.
        curl) got=$(curl -sS -o /dev/null -r 0-0 -L -m 10 -w '%{http_code}\\t%{time_total}' "$url" 2>/dev/null) || true ;;
        wget) if wget -q -T 10 -O /dev/null --header 'Range: bytes=0-0' "$url" 2>/dev/null; then got='200\\t-'; else got='000\\t-'; fi ;;
        *) got='000\\t-' ;;
      esac
      printf 'url\\t%b\\t%s\\n' "$got" "$url" ) & ;;
    path:*)
      if [ -e "\${arg#path:}" ]; then there=yes; else there=no; fi
      printf 'path\\t%s\\t%s\\n' "$there" "\${arg#path:}" ;;
  esac
done
wait
`

/** What `probe` finds: what a page is shown (`MachineProbe`), and what only the kernel uses. */
export interface Probe extends Omit<MachineProbe, 'dataDir'> {
  /** The login's home folder. */
  home: string
  fetch: 'curl' | 'wget' | null
  paths: { path: string; exists: boolean }[]
}

function parseProbe(output: string): Probe {
  const probe: Probe = {
    arch: '',
    kernel: '',
    home: '',
    glibc: null,
    fetch: null,
    gpus: [],
    cuda: null,
    disks: [],
    python: null,
    torch: null,
    uv: null,
    urls: [],
    paths: [],
  }
  for (const line of output.split('\n')) {
    const [tag = '', ...fields] = line.split('\t')
    const value = fields.join('\t').trim()
    switch (tag) {
      case 'arch':
      case 'kernel':
      case 'home':
        probe[tag] = value
        break
      case 'glibc':
        probe.glibc = value.replace(/^glibc\s*/, '') || null
        break
      case 'fetch':
        probe.fetch = value === 'curl' || value === 'wget' ? value : null
        break
      case 'gpu': {
        const [name = '', memory = '', driver = '', computeCap] = value.split(',').map((field) => field.trim())
        probe.gpus.push({ name, memoryMiB: Number(memory), driver, computeCap: computeCap ?? null })
        break
      }
      case 'cuda':
        probe.cuda = value || null
        break
      case 'disk': {
        const [writable, line = ''] = fields
        const [filesystem = '', size, free, ...mount] = line.split(' ')
        probe.disks.push({
          filesystem,
          mount: mount.join(' '),
          size: Number(size) * 1024,
          free: Number(free) * 1024,
          writable: writable === 'yes',
        })
        break
      }
      case 'python':
        probe.python = value.replace(/^Python\s*/, '') || null
        break
      case 'torch': {
        const [version, cuda] = value.split(/\s+/)
        probe.torch = version ? { version, cuda: cuda || null } : null
        break
      }
      case 'uv':
        probe.uv = value.split(/\s+/)[1] ?? null
        break
      case 'url': {
        const [code = '000', seconds = '-', url = ''] = fields
        probe.urls.push({ url, reachable: code !== '000', seconds: seconds === '-' ? null : Number(seconds) })
        break
      }
      case 'path': {
        const [there, path = ''] = fields
        probe.paths.push({ path, exists: there === 'yes' })
        break
      }
    }
  }
  return probe
}

/** What the machine has, and which of `urls` it reaches and which of `paths` exist on it. */
export async function probe(
  remote: Remote,
  { urls = [], paths = [] }: { urls?: readonly string[]; paths?: readonly string[] } = {},
): Promise<Probe> {
  const found = parseProbe(await remote.sh(PROBE, [...urls.map((url) => `url:${url}`), ...paths.map((path) => `path:${path}`)]))
  // In the order asked for, as the sources answer in the order they finish.
  return { ...found, urls: found.urls.sort((a, b) => urls.indexOf(a.url) - urls.indexOf(b.url)) }
}

/**
 * Puts the line in `$1` into the authorized_keys file `$2` (from the home folder) once, making the folder and the file
 * readable by the user only, as sshd's StrictModes wants. A file that does not end its last line gets one first, or the
 * key would join that line.
 */
const AUTHORIZE = `set -eu
umask 077
file=$2
mkdir -p "$(dirname "$file")"
touch "$file"
if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then echo >> "$file"; fi
grep -qxF "$1" "$file" || printf '%s\\n' "$1" >> "$file"
`

/** Lets `key`, an authorized_keys line, log in to the machine, adding it to `file` unless it is there. */
export async function authorize(remote: Remote, key: string, file = '.ssh/authorized_keys'): Promise<void> {
  await remote.sh(AUTHORIZE, [key, file])
}

/**
 * Node with the sha256 asked for, from the URL given, if any, unless it is there already; only `bin/node` is kept (the
 * rest is 200 MB the worker does not use). It is kept under its sha256, moved there whole, so one found there is
 * complete. Prints the path of `node` once it is there, nothing when it is not and no URL was given.
 */
const INSTALL_NODE = `set -eu
${FETCH}
data=$1 sum=$2
dir=$data/node/$sum
if [ ! -x "$dir/bin/node" ] && [ $# -gt 2 ]; then
  url=$3
  mkdir -p "$data/node"
  tmp=$(mktemp -d "$data/node/.part.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  if ! fetch "$url" "$tmp/archive" || [ "$(sha "$tmp/archive")" != "$sum" ]; then
    echo "$url gave no archive with sha256 $sum" >&2
    exit 1
  fi
  mkdir "$tmp/all" "$tmp/kept" "$tmp/kept/bin"
  tar -xf "$tmp/archive" -C "$tmp/all"
  mv "$tmp"/all/*/bin/node "$tmp/kept/bin/node"
  mv "$tmp/kept" "$dir"
fi
if [ -x "$dir/bin/node" ]; then echo "$dir/bin/node"; fi
`

/**
 * Whether the Node at `$1` runs. When a shared library it needs is missing, prints which, the package manager there is,
 * and whether this user may install packages: as root, or with sudo that asks no password, as no one is there to type
 * it. When it fails otherwise, prints the first line it said.
 */
const NODE_RUNS = `
if said=$("$1" --version 2>&1); then exit 0; fi
library=$(printf '%s\\n' "$said" | sed -n 's/.*error while loading shared libraries: \\([^:]*\\):.*/\\1/p' | head -n 1)
if [ -z "$library" ]; then printf 'failed\\t%s\\n' "$(printf '%s\\n' "$said" | head -n 1)"; exit 0; fi
manager=
for found in apt-get dnf yum; do if command -v "$found" >/dev/null 2>&1; then manager=$found; break; fi; done
if [ "$(id -u 2>/dev/null)" = 0 ]; then as=root
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then as=sudo
else as=; fi
printf 'library\\t%s\\nmanager\\t%s\\nas\\t%s\\n' "$library" "$manager" "$as"
`

/** Installs package `$2` with package manager `$1`, through sudo when `$3` says so; says why on one line when it fails. */
const INSTALL_PACKAGE = `set -u
manager=$1 package=$2
if [ "$3" = sudo ]; then as='sudo -n'; else as=; fi
add() { $as env DEBIAN_FRONTEND=noninteractive "$manager" install -y -q "$package"; }
if ! said=$(add 2>&1); then
  # A minimal image comes with no package lists to install from.
  if [ "$manager" != apt-get ] || ! said=$($as apt-get update -q 2>&1 && add 2>&1); then
    printf '%s\\n' "$said" | tail -n 1 >&2
    exit 1
  fi
fi
`

/** The packages that hold a library Node needs and minimal images lack: Debian's and Ubuntu's, and Red Hat's. */
const LIBRARIES: Record<string, { apt: string; rpm: string }> = { 'libatomic.so.1': { apt: 'libatomic1', rpm: 'libatomic' } }

/**
 * Makes sure the Node at `node` runs, installing the package of a shared library it lacks where this user may, and
 * telling `installing` which; otherwise refuses in a few words naming the library and the command that installs it,
 * not with the loader's long message.
 */
async function nodeRuns(remote: Remote, node: string, installing?: (systemPackage: string) => void): Promise<void> {
  for (let tried = false; ; tried = true) {
    const facts = new Map((await remote.sh(NODE_RUNS, [node])).split('\n').map((line) => line.split('\t', 2) as [string, string]))
    const failed = facts.get('failed')
    if (failed !== undefined) throw new Error('Node 在这台机器上运行不了', { cause: failed })
    const library = facts.get('library')
    if (library === undefined) return
    const manager = facts.get('manager') ?? ''
    const as = facts.get('as') ?? ''
    const known = LIBRARIES[library]
    if (!known || !manager) throw new Error(`缺少系统库 ${library}：请在机器上装好它后重试`)
    const name = manager === 'apt-get' ? known.apt : known.rpm
    const command = `${as === 'root' ? '' : 'sudo '}${manager === 'apt-get' ? 'apt' : manager} install ${name}`
    const itself = `请在机器上运行 ${command} 后重试`
    if (tried || !as) throw new Error(`缺少系统库 ${library}：${itself}`)
    installing?.(name)
    try {
      await remote.sh(INSTALL_PACKAGE, [manager, name, as])
    } catch (error) {
      if (error instanceof SshError && error.kind !== 'other') throw error
      throw new Error(`缺少系统库 ${library}，自动安装没有成功：${itself}`, { cause: error })
    }
  }
}

/** Whether the bundle with this sha256 is unpacked, making its folder's parent for the upload. */
const HAS_BUNDLE = `set -eu
mkdir -p "$1/worker"
if [ -d "$1/worker/$2" ]; then echo yes; else echo no; fi
`

/** Checks the uploaded bundle and unpacks it, moving the folder into place whole. */
const UNPACK_BUNDLE = `set -eu
${FETCH}
data=$1 sum=$2 file=$3
tmp=
trap 'rm -rf "$file" "$tmp"' EXIT
if [ "$(sha "$file")" != "$sum" ]; then echo "the uploaded bundle's sha256 is not $sum" >&2; exit 1; fi
tmp=$(mktemp -d "$data/worker/.part.XXXXXX")
tar -xf "$file" -C "$tmp"
mv "$tmp" "$data/worker/$sum"
`

/**
 * Removes the bundles under the data folder `$1` but the one named `$2`: only folders named by a sha256, as bundles are,
 * so an upload or unpacking under way, whose names start with a dot, is left alone.
 */
const REMOVE_BUNDLES = `set -eu
keep=$2
for found in "$1"/worker/*; do
  name=\${found##*/}
  if [ "$name" = "$keep" ] || [ \${#name} -ne 64 ] || [ ! -d "$found" ]; then continue; fi
  case $name in *[!0-9a-f]*) continue ;; esac
  rm -rf "$found"
done
`

/** The folder bundle `sha256` is unpacked in, under the data folder `dataDir`. */
export const bundleFolder = (dataDir: string, sha256: string) => `${dataDir}/worker/${sha256}`

export interface Installed {
  /** The remote's `node`. */
  node: string
  /** The folder the bundle is unpacked in, `<dataDir>/worker/<sha256>`. */
  worker: string
}

/** What an install tells as it goes. */
export interface InstallProgress {
  /** Step `step` begins: Node, then the bundle. */
  step(step: 'node' | 'bundle'): void
  /** Node is being fetched from `url`. */
  source(url: string): void
  /** `bytes` of the bundle have been sent. */
  sent(bytes: number): void
  /** The system package `name` is being installed, as Node lacks a library it holds. */
  systemPackage(name: string): void
}

/**
 * Puts the worker bundle (a tar archive of the kernel and its plugins) under `dataDir` on the machine unless it is
 * there, as it is kept under its sha256; answers its folder. `sent` hears an upload's bytes as they go.
 */
export async function putBundle(
  remote: Remote,
  dataDir: string,
  bundle: { file: string; sha256: string },
  sent?: (bytes: number) => void,
): Promise<string> {
  if ((await remote.sh(HAS_BUNDLE, [dataDir, bundle.sha256])).trim() !== 'yes') {
    const uploaded = `${dataDir}/worker/.${bundle.sha256}.upload`
    await remote.upload(bundle.file, uploaded, sent)
    await remote.sh(UNPACK_BUNDLE, [dataDir, bundle.sha256, uploaded])
  }
  return bundleFolder(dataDir, bundle.sha256)
}

/** Removes the bundles under `dataDir` on the machine but `keep`'s, as no worker runs them once `keep`'s runs. */
export async function removeBundles(remote: Remote, dataDir: string, keep: string): Promise<void> {
  await remote.sh(REMOVE_BUNDLES, [dataDir, keep])
}

/**
 * Puts Node and the worker bundle under `dataDir` on the machine. Each is kept under its sha256, so running it again
 * only checks: Node is not fetched, the bundle not uploaded, twice. Node comes from the first of `nodeUrls` that gives
 * an archive with its sha256, each tried in its own run so `progress` hears which one is being fetched from, and is
 * then run once, as a minimal image may lack a library it needs.
 */
export async function install(
  remote: Remote,
  options: { dataDir: string; nodeUrls: readonly string[]; nodeSha256: string; bundle: { file: string; sha256: string } },
  progress: Partial<InstallProgress> = {},
): Promise<Installed> {
  const { dataDir, bundle } = options
  progress.step?.('node')
  const node = async (url?: string) => (await remote.sh(INSTALL_NODE, [dataDir, options.nodeSha256, ...(url ? [url] : [])])).trim()
  let installed = await node()
  const failures: unknown[] = []
  for (const url of options.nodeUrls) {
    if (installed) break
    progress.source?.(url)
    try {
      installed = await node(url)
    } catch (error) {
      // ssh's own failure is the machine's, not the source's: the next source would fail the same way.
      if (error instanceof SshError && error.kind !== 'other') throw error
      failures.push(error)
    }
  }
  if (!installed) throw because('无法在这台机器上安装 Node', new AggregateError(failures, 'no source gave Node'))
  await nodeRuns(remote, installed, (name) => progress.systemPackage?.(name))
  progress.step?.('bundle')
  return { node: installed, worker: await putBundle(remote, dataDir, bundle, progress.sent) }
}

/**
 * Whether a pid runs (a zombie does not; no pid neither, which would read /proc//stat, the system's); the pid in a
 * worker folder's `worker.json`; and whether that pid is the worker of the folder, its argv holding `--data <folder>`.
 * A worker.json outlives a worker that crashed, and a container that restarted counts its pids from 1 again, so the pid
 * alone may by now be someone else's process. `nap` is the pause between two looks at one of them.
 */
const PROCESSES = `
running() {
  [ -n "$1" ] || return 1
  state=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f1)
  [ -n "$state" ] && [ "$state" != Z ]
}
pid() { if [ -f "$1/worker.json" ]; then sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$1/worker.json"; fi; }
# The bundle pid $1 runs: the folder of the <bundle>/dist/cli.js in its argv.
bundle() { tr '\\0' '\\n' 2>/dev/null <"/proc/$1/cmdline" | sed -n 's#/dist/cli\\.js$##p' | head -n 1; }
# Whether pid $1 runs with \`$2 $3\` in its argv: a worker with \`--data <folder>\`, a server with \`--root <root>\`.
has() {
  running "$1" || return 1
  tr '\\0' '\\n' 2>/dev/null <"/proc/$1/cmdline" | {
    previous=
    while IFS= read -r arg; do
      if [ "$previous" = "$2" ] && [ "$arg" = "$3" ]; then exit 0; fi
      previous=$arg
    done
    exit 1
  }
}
worker() { has "$(pid "$1")" --data "$1"; }
# Sleeps a fifth of a second and counts the fifths in \`waited\`; POSIX promises whole seconds only, so 1 s where the
# machine's sleep refuses a fraction.
nap() {
  if sleep 0.2 2>/dev/null; then waited=$((waited + 1)); else sleep 1; waited=$((waited + 5)); fi
}
# Whether a server runs on root $1: the run.sh started for it, which starts its gateway again after an update or a
# crash, or the gateway itself, however it was started.
serving() {
  for file in serve.pid gateway.pid; do
    if has "$(cat "$1/$file" 2>/dev/null || true)" --root "$1"; then return 0; fi
  done
  return 1
}
`

/**
 * Exports the proxy variables the user's own shell would have, which a command over ssh does not read: rented machines
 * name their proxy there (AutoDL's 学术加速 is \`source /etc/network_turbo\`, mostly in ~/.bashrc), so an interactive
 * login shell prints its variables, as editors that work over ssh ask it, within 10 s; all else it prints is dropped. One
 * the session has already is kept.
 */
const PROXIES = `
within() { if command -v timeout >/dev/null 2>&1; then timeout 10 "$@"; else "$@"; fi; }
proxies=$(within "\${SHELL:-/bin/sh}" -ilc env </dev/null 2>/dev/null | grep -iE '^(https?|all|no)_proxy=' || true)
while IFS= read -r line; do
  [ -n "$line" ] || continue
  eval "had=\\\${\${line%%=*}+x}"
  [ -n "$had" ] || export "$line"
done <<EOF
$proxies
EOF
`

/**
 * Starts the command after the folder unless a worker runs there, and prints its `worker.json` once it has written it.
 * The whole command line has its three streams redirected and its own session: anything left on the ssh session's
 * streams or in its process group dies with the session. It gets the proxy variables of the user's own shell.
 */
const START = `set -eu
${PROCESSES}
data=$1
shift
mkdir -p "$data"
worker "$data" && exec cat "$data/worker.json"
rm -f "$data/worker.json"
${PROXIES}
setsid nohup "$@" </dev/null >"$data/worker.log" 2>&1 &
started=$!
waited=0
until [ -s "$data/worker.json" ]; do
  if ! running "$started"; then echo "it exited before it was ready:" >&2; tail -n 20 "$data/worker.log" >&2; exit 1; fi
  # The kernel starts its plugins before it listens: seconds, on a slow disk tens of them.
  if [ "$waited" -ge $((120 * 5)) ]; then echo "not ready after 120 s, see $data/worker.log" >&2; exit 1; fi
  nap
done
if [ "$(pid "$data")" = "$started" ]; then echo started; fi
cat "$data/worker.json"
`

/**
 * Prints `gateway` when a server's gateway runs the worker of the folder (its `gateway.json`), then the worker's
 * worker.json, then on a line of its own the bundle it runs.
 */
const STATUS = `set -eu
${PROCESSES}
if [ -f "$1/gateway.json" ]; then echo gateway; fi
if worker "$1"; then
  cat "$1/worker.json"
  echo
  bundle "$(pid "$1")"
fi
`

/**
 * Asks the worker to stop, as it then stops its plugins and engines in order; one still there after the grace period is
 * killed with its whole process group, which it leads as `setsid` started it, since a SIGKILL leaves it no time to stop
 * its engines and they would hold the GPU's memory and their ports. One gone meanwhile has nothing left to kill.
 */
const STOP = `set -eu
${PROCESSES}
data=$1 grace=$2
if worker "$data"; then
  p=$(pid "$data")
  if [ "$#" -gt 2 ] && [ "$p" != "$3" ]; then exit 0; fi
  kill -TERM "$p"
  waited=0
  while running "$p"; do
    if [ "$waited" -ge $((grace * 5)) ]; then kill -s KILL -- "-$p" 2>/dev/null || true; break; fi
    nap
  done
fi
if [ "$#" -lt 3 ] || [ "$(pid "$data")" = "$3" ]; then rm -f "$data/worker.json"; fi
`

const workerFile = (text: string): WorkerFile => workerFileSchema.parse(JSON.parse(text))

/**
 * Starts `argv` (the worker, `node <worker>/cli.js --worker --data <workerData> …`) on the machine, detached so that
 * it outlives the session, unless a worker already runs on `workerData`; either way returns that worker's `worker.json`.
 * `--data` and `workerData` must be two words of `argv`, as the worker is told from other processes by them.
 */
export async function start(
  remote: Remote,
  workerData: string,
  argv: readonly string[],
  started?: (pid: number) => void,
): Promise<WorkerFile> {
  const at = argv.indexOf('--data')
  if (at < 0 || argv[at + 1] !== workerData) {
    throw new Error(`the worker's command line must hold --data ${workerData}`)
  }
  const reply = await remote.sh(START, [workerData, ...argv])
  const marker = 'started\n'
  if (!reply.startsWith(marker)) return workerFile(reply)
  const worker = workerFile(reply.slice(marker.length))
  started?.(worker.pid)
  return worker
}

/** What `status` finds on a worker's data folder. */
export interface Status {
  /**
   * The `worker.json` of the worker running there, with the folder of the bundle it runs (null when its argv names
   * none); null when none runs.
   */
  worker: (WorkerFile & { bundle: string | null }) | null
  /** A server's gateway runs the folder's worker (`gateway.json`), which then it alone starts, updates and replaces. */
  gateway: boolean
}

export async function status(remote: Remote, workerData: string): Promise<Status> {
  const lines = (await remote.sh(STATUS, [workerData])).trim().split('\n')
  const gateway = lines[0] === 'gateway'
  const [file = '', ...rest] = gateway ? lines.slice(1) : lines
  return { gateway, worker: file ? { ...workerFile(file), bundle: rest.map((line) => line.trim()).find(Boolean) ?? null } : null }
}

/** With `only`, leave a worker that has replaced the one we started alone. */
export async function stop(remote: Remote, workerData: string, graceSeconds = 30, only?: number): Promise<void> {
  await remote.sh(STOP, [workerData, String(graceSeconds), ...(only === undefined ? [] : [String(only)])])
}

/**
 * Fetches the server bundle with sha256 `$2` into `$1/server-bundle` from the first of the URLs after them that gives
 * it, unless it is there, then removes the ones kept before it and prints its path.
 */
const PUT_SERVER = `set -eu
${FETCH}
dir=$1/server-bundle sum=$2
shift 2
file=$dir/$sum.tar.gz
mkdir -p "$dir"
if [ ! -f "$file" ]; then
  tmp=$(mktemp "$dir/.part.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  for url; do
    if fetch "$url" "$tmp" && [ "$(sha "$tmp")" = "$sum" ]; then mv "$tmp" "$file"; break; fi
    echo "$url gave no archive with sha256 $sum" >&2
  done
  [ -f "$file" ] || exit 1
fi
for found in "$dir"/*.tar.gz; do [ "$found" = "$file" ] || rm -f "$found"; done
echo "$file"
`

/**
 * Unpacks the server bundle `$2` into `$1` unless a server is installed there, moving the folder into place whole; a
 * server installed is brought to another version by its own `update`, which keeps the version before.
 */
const INSTALL_SERVER = `set -eu
install=$1 tarball=$2
[ -x "$install/bin/picreation-server" ] && exit 0
mkdir -p "$(dirname "$install")"
tmp=$(mktemp -d "$install.part.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
tar -xzf "$tarball" -C "$tmp" --strip-components=1
if [ ! -x "$tmp/bin/picreation-server" ]; then echo "the server bundle holds no bin/picreation-server" >&2; exit 1; fi
rm -rf "$install"
mv "$tmp" "$install"
`

/**
 * Starts the command after the first three arguments, a server's `run.sh serve --root <root> …`, unless a server runs
 * on the root `$1`, and waits until its gateway has started the worker on `<root>/worker`. The worker's folder `$2` is
 * what `<root>/worker` is made a link to unless it is there; the gateway's settings `$3` are written there as
 * `gateway.json` unless it has one, which a server keeps from its first start. A start that fails stops what it
 * started, with its whole session, and takes back what it made, so the worker can run there again as it did.
 */
const SERVE_START = `set -eu
${PROCESSES}
root=$1 link=$2 settings=$3
shift 3
if serving "$root"; then exit 0; fi
mkdir -p "$root"
made=
if [ -n "$link" ] && [ ! -e "$root/worker" ]; then ln -s "$link" "$root/worker"; made=1; fi
wrote=
if [ -n "$settings" ] && [ ! -e "$root/worker/gateway.json" ]; then
  printf '%s\\n' "$settings" > "$root/worker/gateway.json"
  wrote=1
fi
${PROXIES}
setsid nohup "$@" </dev/null >"$root/serve.log" 2>&1 &
started=$!
echo "$started" > "$root/serve.pid"
undo() {
  echo "$1:" >&2
  tail -n 20 "$root/serve.log" >&2
  kill -TERM -- "-$started" 2>/dev/null || true
  waited=0
  while running "$started" && [ "$waited" -lt $((30 * 5)) ]; do nap; done
  kill -s KILL -- "-$started" 2>/dev/null || true
  if [ -n "$wrote" ]; then rm -f "$root/worker/gateway.json"; fi
  if [ -n "$made" ]; then rm -f "$root/worker"; fi
  rm -f "$root/serve.pid"
  exit 1
}
waited=0
until worker "$root/worker"; do
  # run.sh starts a gateway that exited again 5 s later, which would only fail the same way.
  if ! running "$started" || grep -q 'exited with' "$root/serve.log"; then undo 'the server exited before it was ready'; fi
  # The gateway makes its certificate, then the worker starts its plugins: seconds, on a slow disk tens of them.
  if [ "$waited" -ge $((180 * 5)) ]; then undo 'the server was not ready after 180 s'; fi
  nap
done
`

/**
 * Stops the server on root `$1`, as a start whose session dropped leaves it, and the worker its gateway runs on
 * `<root>/worker`, each with its process group: TERM, then KILL after 30 s. A `<root>/worker` that is a link to the
 * worker's folder of before goes, and the gateway's settings with it, so the worker can run there again as it did.
 */
const SERVE_STOP = `set -eu
${PROCESSES}
root=$1
end() {
  has "$1" "$2" "$3" || return 0
  kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null || true
  waited=0
  while running "$1" && [ "$waited" -lt $((30 * 5)) ]; do nap; done
  kill -s KILL -- "-$1" 2>/dev/null || kill -s KILL "$1" 2>/dev/null || true
}
end "$(cat "$root/serve.pid" 2>/dev/null || true)" --root "$root"
end "$(cat "$root/gateway.pid" 2>/dev/null || true)" --root "$root"
end "$(pid "$root/worker")" --data "$root/worker"
if [ -L "$root/worker" ]; then
  rm -f "$root/worker/gateway.json" "$root/worker/worker.json"
  rm -f "$root/worker"
fi
rm -f "$root/serve.pid"
`

/** The server bundle with `release.sha256` on the machine, fetched under `dataDir` unless it is there; answers its path. */
export async function putServer(remote: Remote, dataDir: string, release: { urls: readonly string[]; sha256: string }): Promise<string> {
  return (await remote.sh(PUT_SERVER, [dataDir, release.sha256, ...release.urls])).trim()
}

/** Installs the server bundle `tarball` in folder `install` on the machine unless a server is installed there. */
export async function installServer(remote: Remote, install: string, tarball: string): Promise<void> {
  await remote.sh(INSTALL_SERVER, [install, tarball])
}

/**
 * Starts `argv` (`<install>/run.sh serve --root <root> …`) on the machine, detached so that it outlives the session,
 * unless a server runs on `root`, and waits until its gateway's worker is ready. The gateway runs the worker on
 * `workerData`, the folder of the worker before it, its library, store and clients kept; a worker running there must be
 * stopped by then. `settings` are the gateway's `gateway.json` where the worker's folder has none yet. `--root` and
 * `root` must be two words of `argv`, as the server is told from other processes by them.
 */
export async function serveStart(
  remote: Remote,
  root: string,
  argv: readonly string[],
  worker: { workerData: string; settings?: GatewayFile },
): Promise<void> {
  const at = argv.indexOf('--root')
  if (at < 0 || argv[at + 1] !== root) throw new Error(`the server's command line must hold --root ${root}`)
  await remote.sh(SERVE_START, [root, worker.workerData, worker.settings ? JSON.stringify(worker.settings) : '', ...argv])
}

/**
 * Stops the server on `root` and the worker its gateway runs, and takes back the link a first start made in the
 * worker's place (`serveStart`), so the worker can be started on its folder again; nothing is left to stop otherwise.
 */
export async function serveStop(remote: Remote, root: string): Promise<void> {
  await remote.sh(SERVE_STOP, [root])
}

/**
 * Updates the server installed in `server.install` to the server bundle `tarball` on the machine with its own `update`,
 * which waits for the jobs running, and answers what it said.
 */
export async function serveUpdate(remote: Remote, server: Pick<MachineServer, 'install' | 'root'>, tarball: string): Promise<string> {
  return remote.sh('exec "$1/bin/picreation-server" update "$2" --root "$3"', [server.install, tarball, server.root])
}

/** The owner's invite the gateway on `root` wrote at its first start; null once it was used, which takes the file away. */
export async function ownerInvite(remote: Remote, root: string): Promise<string | null> {
  return (await remote.sh('if [ -f "$1/owner-invite.txt" ]; then exec cat "$1/owner-invite.txt"; fi', [root])) || null
}

/** The machine's processor, as `uname -m` names it. */
export async function archOf(remote: Remote): Promise<string> {
  return (await remote.sh('exec uname -m')).trim()
}
