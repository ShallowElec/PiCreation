import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { REFUSAL } from './guard.mjs'

// Every power command here names a program that is not on the PATH it is given, or a path that does not exist, so even
// with the guard missing nothing can turn this computer off: the call then fails to start instead of throwing the refusal.
const NOWHERE = { env: { PATH: '/nonexistent' } }

describe('the power-command guard', () => {
  it.each([
    ['spawn by name', () => spawn('shutdown', ['-h', 'now'], NOWHERE)],
    ['spawn by absolute path', () => spawn('/nonexistent/usr/bin/shutdown', ['-h', 'now'])],
    ['spawnSync through sh -c', () => spawnSync('sh', ['-c', 'shutdown -h now'], NOWHERE)],
    ['spawn with a shell', () => spawn('true && reboot', { ...NOWHERE, shell: true })],
    ['exec of a line', () => exec('sudo -n poweroff', NOWHERE)],
    ['execSync of a later command in a line', () => execSync('cd / && halt -p', NOWHERE)],
    ['execFile of systemctl poweroff', () => execFile('systemctl', ['poweroff'], NOWHERE)],
    ['execFile of systemctl starting reboot.target', () => execFile('systemctl', ['start', 'reboot.target'], NOWHERE)],
    ['execFileSync of loginctl suspend', () => execFileSync('loginctl', ['suspend'], NOWHERE)],
    ['execFileSync of init 0', () => execFileSync('init', ['0'], NOWHERE)],
    ['sudo with an option that takes an argument', () => spawn('sudo', ['-u', 'root', '/nonexistent/shutdown', '-h', 'now'])],
    ['nice -n in front', () => execSync('nice -n 19 poweroff', { env: { PATH: '' } })],
    ['timeout in front', () => spawn('timeout', ['5', 'reboot'], NOWHERE)],
    ['env -u in front', () => spawn('env', ['-u', 'FOO', 'halt'], NOWHERE)],
    ['systemctl with options before the verb', () => spawn('systemctl', ['--no-block', '-f', 'reboot'], NOWHERE)],
    ['a power program behind sudo sh -c', () => execSync('sudo sh -c "nice -n 5 reboot"', NOWHERE)],
    ['promisified execFile', () => promisify(execFile)('/nonexistent/sbin/poweroff', [])],
    ['fork with a power program as Node', () => fork('index.js', [], { execPath: '/nonexistent/sbin/reboot' })],
  ])('refuses %s before starting it', (_, call) => {
    expect(call).toThrow(REFUSAL)
  })

  it.each([
    ['systemctl status', 'systemctl', ['status']],
    ['loginctl list-sessions', 'loginctl', ['list-sessions']],
    ['a shell that only says a power word', 'sh', ['-c', 'echo shutdown']],
    ['init with another runlevel', 'init', ['3']],
  ])('lets %s through', (_, file, args) => {
    expect(() => spawnSync(file, args, NOWHERE)).not.toThrow()
  })

  it('keeps promisify(execFile) resolving with stdout and stderr', async () => {
    const run = promisify(execFile)
    await expect(run(process.execPath, ['-e', 'process.stdout.write("ok")'])).resolves.toEqual({ stdout: 'ok', stderr: '' })
  })

  it.each(['shutdown', 'poweroff', 'reboot', 'halt'])('puts a refusing %s first on the PATH processes inherit', (name) => {
    const found = execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim()
    expect(found).toBe(fileURLToPath(new URL(`bin/${name}`, import.meta.url)))
    // Run as a script of sh, which the guard lets through: it is the shim, not the real program.
    const shim = spawnSync('sh', [found, '-h', 'now'], { encoding: 'utf8' })
    expect([shim.status, shim.stderr]).toEqual([1, `${REFUSAL}：${name} -h now\n`])
  })
})
