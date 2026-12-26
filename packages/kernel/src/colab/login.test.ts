import { ChildProcess, spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { colabLogin } from './login'

vi.mock('node:child_process', async (original) => ({ ...(await original<object>()), spawn: vi.fn() }))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.mocked(spawn).mockReset()
})

const HEADER = '\nTo authorize colab-cli, visit this URL in any browser:\n\n  '
const REDIRECT = encodeURIComponent('https://sdk.cloud.google.com/applicationdefaultauthcode.html')
const LINK = `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=${REDIRECT}&state=opaque&token_usage=remote`

/** Model both ends of the CLI pipes without opening a browser or consulting any installed CLI. */
function login() {
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) })
  vi.mocked(spawn).mockReturnValueOnce(child)
  const reply = Promise.withResolvers<string>()
  const challenge = vi.fn<(url: string, signal: AbortSignal) => Promise<string>>(() => reply.promise)
  const controller = new AbortController()
  const result = colabLogin(challenge, controller.signal)
  return { child, reply, challenge, controller, result }
}

it('asks once for the complete CLI link and writes one code to stdin, never the command line or environment', async () => {
  vi.stubEnv('PICREATION_TOKEN', 'kernel-only')
  const { child, reply, challenge, result } = login()
  const [command, args, options] = vi.mocked(spawn).mock.calls[0]!
  expect([command, args]).toEqual(['colab', ['whoami']])
  expect(options?.shell).toBe(false)
  expect(options?.env).not.toHaveProperty('PICREATION_TOKEN')
  for (const char of (HEADER + LINK).replaceAll('\n', '\r\n')) child.stderr.write(char)
  expect(challenge).not.toHaveBeenCalled()
  child.stderr.write(`\r\n\r\nAfter approving, Google will display an authorization code.\r\n${HEADER}${LINK}\n`)
  expect(challenge).toHaveBeenCalledExactlyOnceWith(LINK, expect.any(AbortSignal))
  reply.resolve(' 4/test-code ')
  await reply.promise
  expect(child.stdin.read().toString()).toBe('4/test-code\n')
  child.emit('close', 0)
  await expect(result).resolves.toBeUndefined()
})

it('reuses an existing login without turning diagnostic URLs into questions', async () => {
  const { child, challenge, result } = login()
  child.stderr.write(`${LINK}\n`)
  child.emit('close', 0)
  await expect(result).resolves.toBeUndefined()
  expect(challenge).not.toHaveBeenCalled()
})

it.each([
  LINK.replace('https:', 'http:'),
  LINK.replace('google.com', 'google.com.example.com'),
  LINK.replace('google.com', 'google.com@example.com'),
  LINK.replace('/o/oauth2/auth', '/redirect'),
  LINK.replace(REDIRECT, 'https://example.com/'),
  `${LINK}&redirect_uri=https://example.com/`,
  `${LINK}&access_token=private`,
  LINK.replace('token_usage=remote', 'token_usage=local'),
])('refuses a substituted consent link before asking the user (case %#)', async (url) => {
  const { child, challenge, result } = login()
  child.stderr.write(`${HEADER}${url}\n`)
  await expect(result).rejects.toThrow('登录地址')
  expect(challenge).not.toHaveBeenCalled()
  expect(child.kill).toHaveBeenCalled()
})

it.each(['abort', 'timeout', 'early exit'] as const)('withdraws the question and ignores late answers on %s', async (end) => {
  vi.useFakeTimers()
  const { child, challenge, controller, reply, result } = login()
  child.stderr.write(`${HEADER}${LINK}\n`)
  const [, signal] = challenge.mock.calls[0]!
  if (end === 'abort') controller.abort(new Error('private reason'))
  else if (end === 'timeout') vi.advanceTimersByTime(10 * 60_000)
  else child.emit('exit', 0)
  await expect(result).rejects.toThrow(end === 'timeout' ? '超时' : end === 'abort' ? '取消' : '失败')
  expect(signal.aborted).toBe(true)
  expect(child.kill).toHaveBeenCalledTimes(end === 'early exit' ? 0 : 1)
  reply.resolve('late answer')
  await reply.promise
  expect(child.stdin.read()).toBeNull()
})

it.each(['decline', 'multiline'] as const)('sends nothing for a %s answer', async (kind) => {
  const { child, reply, result } = login()
  child.stderr.write(`${HEADER}${LINK}\n`)
  if (kind === 'decline') reply.reject(new Error('private reason'))
  else reply.resolve('one\ntwo')
  await expect(result).rejects.toThrow(kind === 'decline' ? '取消' : '一行授权码')
  expect(child.stdin.read()).toBeNull()
  expect(child.kill).toHaveBeenCalled()
})

it('does not start a CLI for an already cancelled login', async () => {
  await expect(colabLogin(vi.fn(), AbortSignal.abort(new Error('private reason')))).rejects.toThrow('取消')
  expect(spawn).not.toHaveBeenCalled()
})

it('replaces a startup failure with instructions that do not contain process details', async () => {
  const { child, result } = login()
  child.emit('error', new Error('private details'))
  await expect(result).rejects.toThrow(/^无法启动 Google Colab CLI，请检查是否已安装$/)
})

it('stops a CLI flooding an unterminated line before opening a question', async () => {
  const { child, challenge, result } = login()
  child.stderr.write(HEADER)
  child.stderr.write('x'.repeat(65_536))
  await expect(result).rejects.toThrow('失败')
  expect(child.kill).toHaveBeenCalled()
  expect(challenge).not.toHaveBeenCalled()
})

it.each(['exit', 'broken pipe'])('discards diagnostics and input in errors after a failed exchange: %s', async (failure) => {
  const { child, reply, result } = login()
  child.stderr.write(`${HEADER}${LINK}\n`)
  reply.resolve('private-code')
  await reply.promise
  child.stderr.write('private-code\n')
  if (failure === 'exit') child.emit('close', 1)
  else child.stdin.emit('error', new Error('private-code'))
  await expect(result).rejects.toThrow(/^Google Colab 登录失败，请检查网络和授权码后重试$/)
})
