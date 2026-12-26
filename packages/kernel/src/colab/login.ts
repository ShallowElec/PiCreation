import { spawn } from 'node:child_process'
import { pluginEnvironment } from '../processes'

const HEADER = 'To authorize colab-cli, visit this URL in any browser:'
const REDIRECT = 'https://sdk.cloud.google.com/applicationdefaultauthcode.html'
const CANCELLED = '已取消 Google Colab 登录'
const FAILED = 'Google Colab 登录失败，请检查网络和授权码后重试'
const NOT_STARTED = '无法启动 Google Colab CLI，请检查是否已安装'

/** The remote code flow of colab-cli 0.8.1, not an arbitrary link in a diagnostic. */
function official(link: string): boolean {
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^#\s\\]+$/.test(link)) return false
  const query = new URL(link).searchParams
  for (const key of query.keys()) {
    if (
      !/^(client_id|response_type|redirect_uri|scope|state|access_type|prompt|token_usage|code_challenge|code_challenge_method)$/.test(key)
    )
      return false
  }
  return (
    query.get('redirect_uri') === REDIRECT &&
    query.get('response_type') === 'code' &&
    query.get('token_usage') === 'remote' &&
    query.size === new Set(query.keys()).size
  )
}

function whoami() {
  try {
    return spawn('colab', ['whoami'], { env: pluginEnvironment(), shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
  } catch {
    throw new Error(NOT_STARTED)
  }
}

/** Only an explicit login gives the CLI stdin. The caller checks the account afterwards; no CLI output goes back. */
export async function colabLogin(challenge: (url: string, signal: AbortSignal) => Promise<string>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error(CANCELLED)
  const child = whoami()
  const question = new AbortController()
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let phase: 'start' | 'link' | 'asking' | 'sent' = 'start'
  const finish = (error?: string) => {
    if (question.signal.aborted) return
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
    question.abort()
    if (error) reject(new Error(error))
    else resolve()
  }
  const stop = (reason: string) => {
    if (question.signal.aborted) return
    finish(reason)
    child.kill('SIGKILL')
  }
  const cancel = () => stop(CANCELLED)
  // Allow the five-minute question plus time for the CLI's keyring and network requests.
  const timeout = setTimeout(() => stop('Google Colab 登录超时，请重试'), 6 * 60_000)
  signal.addEventListener('abort', cancel, { once: true })
  child.on('error', () => finish(NOT_STARTED))
  child.once('exit', () => {
    if (phase === 'asking') finish(FAILED)
  })
  child.once('close', (code) => finish(code === 0 && (phase === 'start' || phase === 'sent') ? undefined : FAILED))
  child.stdin.on('error', () => stop(FAILED))
  child.stderr.on('error', () => stop(FAILED))

  const answer = async (link: string) => {
    const code = (await challenge(link, question.signal)).trim()
    if (question.signal.aborted) return
    if (!code) return cancel()
    if (!/^[!-~]{1,4096}$/.test(code)) return stop('请只粘贴 Google 显示的一行授权码')
    phase = 'sent'
    child.stdin.end(`${code}\n`)
  }

  // The header and link are separate lines on stderr, not necessarily separate writes. Ignore all traces after the link.
  let partial = ''
  let bytes = 0
  child.stderr.on('data', (chunk: Buffer) => {
    if (question.signal.aborted || phase === 'asking' || phase === 'sent') return
    bytes += chunk.length
    if (bytes > 64 * 1024) return stop(FAILED)
    const lines = (partial + chunk.toString('latin1')).split('\n')
    partial = lines.pop()!
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      if (phase === 'start') {
        if (line === HEADER) phase = 'link'
        continue
      }
      if (!official(line)) return stop('无法确认 Google Colab 登录地址，请检查 CLI 版本')
      phase = 'asking'
      void answer(line).catch(cancel)
      return
    }
  })
  return promise
}
