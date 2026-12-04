// Tests must never power off, reboot or suspend the computer they run on: on a desktop Linux session polkit lets the
// user do that without root, and a test of shutdown code once turned a developer's computer off. Two layers: in the test
// process every child_process function refuses such a command before starting it, and shims named after the power
// programs go first on PATH, so a process a test starts (a kernel, a worker, a script) cannot reach the real ones by name.
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { delimiter, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export const REFUSAL = '测试不允许执行关机类命令'

/** Shell scripts named shutdown, poweroff, reboot and halt that print the refusal and exit 1. */
const SHIMS = fileURLToPath(new URL('bin', import.meta.url))

const POWER_PROGRAMS = new Set(['shutdown', 'poweroff', 'reboot', 'halt'])
const SYSTEMCTL_VERBS = new Set([
  'poweroff',
  'reboot',
  'halt',
  'suspend',
  'hibernate',
  'hybrid-sleep',
  'suspend-then-hibernate',
  'kexec',
  'soft-reboot',
])
const LOGINCTL_VERB = /^(poweroff|reboot|halt|suspend|hibernate|hybrid-sleep|suspend-then-hibernate|terminate-.+|kill-.+)$/
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'fish'])
/** Programs that run the command after them, as in `sudo shutdown` or `env A=1 reboot`. */
const RUNNERS = new Set(['sudo', 'doas', 'pkexec', 'env', 'nohup', 'exec', 'setsid'])

const program = (word) =>
  posix
    .basename(word.replaceAll('\\', '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase()

/** Whether a command, given as its program and arguments, would power off, reboot or suspend the computer. */
function isPowerCommand(words) {
  let start = 0
  while (
    start < words.length &&
    (/^\w+=/.test(words[start]) || RUNNERS.has(program(words[start])) || (start > 0 && words[start].startsWith('-')))
  )
    start++
  const [first, ...rest] = words.slice(start)
  if (first === undefined) return false
  const name = program(first)
  const verbs = rest.filter((word) => !word.startsWith('-'))
  if (POWER_PROGRAMS.has(name)) return true
  if (name === 'systemctl')
    return SYSTEMCTL_VERBS.has(verbs[0]) || verbs.some((word) => word.endsWith('.target') && SYSTEMCTL_VERBS.has(word.slice(0, -7)))
  if (name === 'loginctl') return verbs[0] !== undefined && LOGINCTL_VERB.test(verbs[0])
  if (name === 'init' || name === 'telinit') return verbs[0] === '0' || verbs[0] === '6'
  if (SHELLS.has(name)) {
    // `-c`, also inside combined flags such as `-lc`: the shell runs the line that follows.
    const flag = rest.findIndex((word) => /^-[a-z]*c[a-z]*$/i.test(word))
    return flag >= 0 && isPowerLine(rest.slice(flag + 1).join(' '))
  }
  return false
}

/** Whether a shell line runs a power command in any of its commands (`a && b; c | d`, `$(…)`). */
function isPowerLine(line) {
  return line.split(/[;&|\n()`]/).some((part) => isPowerCommand(part.replace(/["']/g, ' ').split(/\s+/).filter(Boolean)))
}

const optionsOf = (args) => args.find((arg) => arg !== null && typeof arg === 'object' && !Array.isArray(arg))

/** Throws the refusal when a call of child_process's `name` with `args` would run a power command. */
function refuseIfPower(name, args) {
  const [first, second] = args
  let line
  let power
  if (name === 'exec' || name === 'execSync') {
    line = String(first)
    power = isPowerLine(line)
  } else if (name === 'fork') {
    const execPath = optionsOf(args.slice(1))?.execPath
    line = String(execPath)
    power = typeof execPath === 'string' && isPowerCommand([execPath])
  } else {
    const words = [String(first), ...(Array.isArray(second) ? second.map(String) : [])]
    line = words.join(' ')
    power = optionsOf(args.slice(1))?.shell ? isPowerLine(line) : isPowerCommand(words)
  }
  if (power) throw new Error(`${REFUSAL}：${line}`)
}

const GUARDED = Symbol.for('picreation.noPower')
const NAMES = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']

/**
 * Makes every child_process function refuse power commands. It replaces the module's functions and syncs the builtin's
 * ESM exports, so named imports (`import { execFile } from 'node:child_process'`) see the guarded ones too, also in
 * modules loaded earlier, as long as they look the function up when they call it.
 */
export function installGuard() {
  for (const name of NAMES) {
    const original = childProcess[name]
    if (original[GUARDED]) continue
    const guarded = function (...args) {
      refuseIfPower(name, args)
      return original.apply(this, args)
    }
    // promisify(exec) and promisify(execFile) resolve with { stdout, stderr } through this; a plain wrapper loses it.
    const custom = original[promisify.custom]
    if (custom)
      guarded[promisify.custom] = function (...args) {
        refuseIfPower(name, args)
        return custom.apply(this, args)
      }
    guarded[GUARDED] = true
    childProcess[name] = guarded
  }
  syncBuiltinESMExports()
}

/** `path` (a PATH value) with the shims first. */
export function withShims(path = '') {
  const dirs = path.split(delimiter).filter((dir) => dir && dir !== SHIMS)
  return [SHIMS, ...dirs].join(delimiter)
}
