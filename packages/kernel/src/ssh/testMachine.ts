/**
 * This machine as a remote for tests of the scripts run over SSH (`bootstrap.ts`), its programs and files under a
 * test's own folder `root`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, symlink, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type { Remote } from './bootstrap'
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
  'ln',
  'gzip',
]

export const FAKES = {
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

/** This machine as a remote, with nothing on PATH but the base programs and `fakes`, and `env`, the session's other variables. */
export async function fakeMachine(
  root: string,
  fakes: (keyof typeof FAKES)[],
): Promise<Remote & { uploads: string[]; env: Record<string, string> }> {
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

/** Whether process `pid` runs, as the scripts tell it from /proc: a zombie, killed but not yet reaped, does not. */
export const alive = (pid: number): boolean =>
  existsSync(`/proc/${pid}/stat`) && readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/.*\) /s, '')[0] !== 'Z'
