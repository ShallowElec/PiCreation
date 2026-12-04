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
// Only a target can be ctrl-alt-del, and `systemctl ctrl-alt-del.target` is what the key chord starts.
const SYSTEMCTL_TARGETS = new Set([...SYSTEMCTL_VERBS, 'ctrl-alt-del'])
const LOGINCTL_VERB = /^(poweroff|reboot|halt|suspend|hibernate|hybrid-sleep|suspend-then-hibernate|terminate-.+|kill-.+)$/
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'fish'])
/** Programs that only print or look up their words, so a power program named after them is text, not a command. */
const PRINTERS = new Set(['echo', 'printf', 'which', 'type', 'whereis'])

const program = (word) =>
  posix
    .basename(word.replaceAll('\\', '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase()

/**
 * Whether a command, given as its program and arguments, would power off, reboot or suspend the computer. Any word may
 * be the program: wrappers (`sudo -u root`, `nice -n 19`, `timeout 5`, `xargs`, `busybox`...) take options with
 * arguments of their own, so telling where the wrapped command starts would mean listing every wrapper.
 */
function isPowerCommand(words) {
  const first = words.find((word) => !/^\w+=/.test(word))
  if (first !== undefined && PRINTERS.has(program(first))) return false
  // `command -v name` only looks the name up.
  if (first !== undefined && program(first) === 'command' && /^-[vV]$/.test(words[words.indexOf(first) + 1] ?? '')) return false
  return words.some((word, i) => {
    // A shim prints the refusal itself, and the guard's own tests run one on purpose.
    if (posix.dirname(word.replaceAll('\\', '/')) === SHIMS.replaceAll('\\', '/')) return false
    const name = program(word)
    const rest = words.slice(i + 1)
    const args = rest.filter((arg) => !arg.startsWith('-'))
    if (POWER_PROGRAMS.has(name)) return true
    if (name === 'systemctl')
      return args.some((arg) => SYSTEMCTL_VERBS.has(arg) || (arg.endsWith('.target') && SYSTEMCTL_TARGETS.has(arg.slice(0, -7))))
    if (name === 'loginctl') return args.some((arg) => LOGINCTL_VERB.test(arg))
    if (name === 'init' || name === 'telinit') return args[0] === '0' || args[0] === '6'
    if (SHELLS.has(name)) {
      // `-c`, also inside combined flags such as `-lc`: the shell runs the line that follows.
      const flag = rest.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg))
      return flag >= 0 && isPowerLine(rest.slice(flag + 1).join(' '))
    }
    return false
  })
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
