/**
 * How people reach a server's gateway (`serve.ts`), `serve --tls <mode>`:
 * - `self-signed`, the default on any address but this machine's: an ECDSA P-256 key made once with the `openssl`
 *   command and kept in `<root>/tls/key.pem`, and an 825-day certificate on it, made again on the same key 30 days
 *   before it lapses, so the key's fingerprint, which the desktop app pins, outlives it;
 * - `own`: the owner's certificate and key files, loaded again when they are renewed;
 * - `platform`: a platform's proxy speaks HTTPS for the gateway at `--public-url` and passes it plain HTTP; only the
 *   proxies `--trust-proxy` names are believed about whom a request is from;
 * - `none`: plain HTTP, on this machine's own addresses only, as an SSH tunnel reaches them.
 */
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isLoopback } from '../admin'
import { writeAtomic } from '../project'

export type GatewayTls =
  | { mode: 'none' }
  | { mode: 'self-signed' }
  | { mode: 'own'; cert: string; key: string }
  | { mode: 'platform'; publicUrl: string; trustProxy: string[] }

/** Runs a program with its arguments and gives what it printed, rejecting as `execFile` does when it fails. */
export type Run = (file: string, args: readonly string[]) => Promise<{ stdout: string }>

export const execRun: Run = (file, args) => promisify(execFile)(file, args)

/** The key and certificate a self-signed gateway serves, as PEM. */
export interface Pair {
  key: string
  cert: string
}

/** What a person compares a certificate by. */
export interface Fingerprints {
  /** The SHA-256 of the public key, what the desktop app pins, as 8 groups of 4 hex. */
  spki: string
  /** The certificate's SHA-256 in colon hex, as browsers show it. */
  certificate: string
}

const DAY_MS = 86_400_000
const VALID_DAYS = 825
const RENEW_BEFORE_MS = 30 * DAY_MS
/** How often a running gateway looks whether its certificate is due. */
export const RENEW_CHECK_MS = DAY_MS

const NO_OPENSSL =
  '找不到 openssl 命令，无法生成服务器的证书。请先安装它（Debian、Ubuntu：sudo apt install openssl；Fedora：sudo dnf install openssl；Alpine：apk add openssl），或者用 --tls own 指定自己的证书。'

/** Whether `host` is this machine alone, so that plain HTTP there is seen by nobody else. */
const local = (host: string) => host === 'localhost' || isLoopback(host)

/** The mode `given`, or the default for `host`; refused when it would send plain HTTP over a network. */
export function tlsFor(host: string, given?: GatewayTls): GatewayTls {
  const tls = given ?? (local(host) ? { mode: 'none' } : { mode: 'self-signed' })
  if (tls.mode === 'none' && !local(host))
    throw new Error(
      `--tls none 只能用在本机地址上（127.0.0.1、::1），${host} 会把登录令牌明文发到网络上；请改用 --tls self-signed、own 或 platform。`,
    )
  if (tls.mode === 'platform' && new URL(tls.publicUrl).protocol !== 'https:')
    throw new Error(`--public-url 必须是平台给的 https 地址，收到的是 ${tls.publicUrl}`)
  return tls
}

/** Whether the gateway's pages are reached over HTTPS, so its cookie may be `Secure` and `__Host-`. */
export const secure = (tls: GatewayTls) => tls.mode !== 'none'

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

/** The names a certificate for a server called `name` listening on `host` is for: the name when it can be one, and its addresses. */
function altNames(name: string, host: string): string[] {
  const dns = new Set(['localhost'])
  if (DNS_NAME.test(name)) dns.add(name)
  const ips = new Set<string>()
  if (host === '0.0.0.0' || host === '::') {
    for (const address of Object.values(networkInterfaces()).flat()) if (address) ips.add(address.address)
  } else if (isIP(host)) ips.add(host)
  else if (DNS_NAME.test(host)) dns.add(host)
  return [...[...dns].map((n) => `DNS:${n}`), ...[...ips].map((ip) => `IP:${ip}`)]
}

/** Runs `openssl` with `args`, saying how to install it when there is none. */
async function openssl(run: Run, args: string[]): Promise<string> {
  try {
    return (await run('openssl', args)).stdout
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(NO_OPENSSL, { cause: error })
    throw error
  }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const readOr = (path: string) =>
  readFile(path, 'utf8').catch((error: unknown) => {
    if (missing(error)) return null
    throw error
  })

/**
 * The self-signed pair in `dir`: its key, made the first time, and a certificate on it for a server called `name` on
 * `host`, made when there is none, it lapses within 30 days of `now`, or it is not the key's. `made` says the
 * certificate is new.
 */
export async function selfSigned(dir: string, name: string, host: string, run: Run, now: number): Promise<Pair & { made: boolean }> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const keyFile = join(dir, 'key.pem')
  const certFile = join(dir, 'cert.pem')
  let key = await readOr(keyFile)
  if (key === null) {
    // Printed rather than written by openssl, which would make the file readable by others before it could be closed.
    key = await openssl(run, ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'])
    await writeAtomic(keyFile, key, 0o600)
  }
  const cert = await readOr(certFile)
  const current = cert === null ? null : new X509Certificate(cert)
  if (cert !== null && current && current.validToDate.getTime() - now > RENEW_BEFORE_MS && current.checkPrivateKey(createPrivateKey(key)))
    return { key, cert, made: false }
  const names = altNames(name, host)
  const config = join(dir, 'openssl.cnf')
  // A config of its own rather than the system's, whose `v3_ca` would make the certificate a CA's, which Firefox
  // refuses for a site even after the person accepts it; `-addext` cannot override that before OpenSSL 3.
  await writeAtomic(
    config,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = leaf',
      'prompt = no',
      '[dn]',
      `CN = ${DNS_NAME.test(name) ? name : 'PiCreation'}`,
      '[leaf]',
      `subjectAltName = ${names.join(',')}`,
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature',
      'extendedKeyUsage = serverAuth',
      '',
    ].join('\n'),
  )
  const made = await openssl(run, ['req', '-new', '-x509', '-key', keyFile, '-sha256', '-days', String(VALID_DAYS), '-config', config])
  await writeAtomic(certFile, made, 0o600)
  return { key, cert: made, made: true }
}

/**
 * The fingerprints of the certificate `cert`. The key's is its first 128 bits, in groups joined by `-` so a double
 * click copies it whole: short enough to compare by eye, and still far beyond finding another key that matches.
 */
export function fingerprints(cert: string): Fingerprints {
  const parsed = new X509Certificate(cert)
  const spki = createHash('sha256')
    .update(parsed.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex')
    .toUpperCase()
  return { spki: spki.slice(0, 32).match(/.{4}/g)!.join('-'), certificate: parsed.fingerprint256 }
}

/** The proxies `--trust-proxy` names, each an address or a range `<address>/<bits>`; refused when one is neither. */
export function trustedProxies(list: string[]): BlockList {
  const trusted = new BlockList()
  for (const entry of list) {
    const [address = '', bits, ...more] = entry.split('/')
    const family = isIP(address)
    const prefix = Number(bits)
    if (!family || more.length || (bits !== undefined && !(Number.isInteger(prefix) && prefix >= 0 && prefix <= (family === 4 ? 32 : 128))))
      throw new Error(`--trust-proxy 要写代理的地址或网段（如 10.0.0.1 或 10.0.0.0/8），收到的是 ${entry}`)
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (bits === undefined) trusted.addAddress(address, type)
    else trusted.addSubnet(address, prefix, type)
  }
  return trusted
}

const trusts = (trusted: BlockList, address: string) => {
  const family = isIP(address)
  return family !== 0 && trusted.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Whom a request from `peer` is from. Behind trusted proxies it is the right-most address in `X-Forwarded-For` that
 * no trusted proxy added: each proxy appends whom it heard from, so everything left of that could be the sender's own
 * invention. From any other peer the header is the sender's to write, and ignored.
 */
export function clientAddress(peer: string, forwardedFor: string | string[] | undefined, trusted: BlockList | null): string {
  if (!trusted || !trusts(trusted, peer) || !forwardedFor?.length) return peer
  // Several headers are one list, in the order they came.
  const hops = [forwardedFor]
    .flat()
    .join(',')
    .split(',')
    .map((hop) => hop.trim())
  // Every hop trusted: the first proxy heard from the sender itself.
  return hops.findLast((hop) => !trusts(trusted, hop)) ?? hops[0]!
}
