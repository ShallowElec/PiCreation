import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { PluginContext, ProcessService } from '@picreation/plugin-api'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { activate } from './index.ts'

const executable = process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core'
const help = `  -c, --config-file <CONFIG_FILE>...
  -i, --ipv4 <IPV4>
  -l, --listeners [<LISTENERS>...]
      --bind-device <BIND_DEVICE>
      --accept-dns <ACCEPT_DNS>
      --no-tun [<NO_TUN>]
      --p2p-only [<P2P_ONLY>]
      --secure-mode [<SECURE_MODE>]
      --relay-network-whitelist [<RELAY_NETWORK_WHITELIST>...]
      --port-forward <PORT_FORWARD>...
      --disable-upnp
      --disable-kcp-input
      --disable-quic-input
      --tcp-whitelist
      --udp-whitelist
      --stun-servers
      --stun-servers-v6
      --private-mode
      --file-log-level <FILE_LOG_LEVEL>
      --console-log-level <CONSOLE_LOG_LEVEL>
  -r, --rpc-portal <RPC_PORTAL>
      --rpc-portal-whitelist`

async function binary(dir: string, version: string, options = help) {
  await mkdir(dir, { recursive: true })
  const path = join(dir, executable)
  await writeFile(path, `easytier-core ${version}-abcdef01\n${options}`)
  return path
}

const runProbe: ProcessService['run'] = async ({ command, args, onLine }) => {
  const [version, ...options] = (await readFile(command, 'utf8')).split('\n')
  if (args[0] === '--version') onLine?.('stdout', version!)
  else if (args[0] === '--help') for (const line of options) onLine?.('stdout', line)
  else throw new Error('only offline probes are allowed')
  return { code: 0, tail: [] }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

async function setup(run = runProbe) {
  const dataDir = await mkdtemp(join(tmpdir(), 'picreation-easytier-'))
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }))
  vi.stubEnv('PATH', '')
  const provide = vi.fn<PluginContext['components']['provide']>()
  const handle = vi.fn<PluginContext['handle']>(() => () => {})
  const download = vi.fn<PluginContext['net']['download']>(async (url, file, options) => {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, basename(String(url)))
    options?.onProgress?.(options.size!, options.size)
  })
  const extract = vi.fn(async (file: string, stage: string) => {
    const [, folder, version] = /^(easytier-.*)-v(\d+\.\d+\.\d+)\.zip$/.exec(await readFile(file, 'utf8'))!
    await binary(join(stage, folder!), version!)
  })
  activate({ dataDir, log: vi.fn(), components: { provide }, handle, net: { download }, archive: { extract }, process: { run } })
  const runtime = provide.mock.calls.find(([id]) => id === 'easytier-core')![1]
  const discovery = handle.mock.calls.find(([method]) => method === 'discovery')![1]
  return { dataDir, runtime, discovery, download, extract }
}

it('returns the public discovery endpoint without contacting it or installing anything', async () => {
  const run = vi.fn(runProbe)
  const { runtime, discovery, download } = await setup(run)
  expect(await discovery({ host: 'attacker.invalid' })).toEqual({
    host: 'dreamlife.indevs.in',
    port: 11010,
    publicKey: 'vPo92vJ6GnMBM99m57HJPwd6ITfIfYOa4fXc2q9qUQE=',
  })
  expect(await runtime.system()).toBeNull()
  expect(await runtime.ours()).toBeNull()
  await runtime.latest!()
  expect(run).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
})

it.each(['p2p-only', 'secure-mode', 'relay-network-whitelist', 'disable-upnp', 'port-forward'])(
  'skips a newer PATH binary missing --%s and uses a compatible older one',
  async (option) => {
    const { dataDir, runtime, download } = await setup()
    const bad = await binary(join(dataDir, 'first'), '9.0.0', help.replace(`--${option}`, `--${option}-other (formerly --${option})`))
    const path = await binary(join(dataDir, 'next'), '2.6.4')
    vi.stubEnv('PATH', [dirname(bad), dirname(path)].join(delimiter))
    expect(await runtime.system()).toEqual({ path, version: '2.6.4' })
    expect(download).not.toHaveBeenCalled()
  },
)

it('installs a pinned official archive on request, returns the executable and removes only its own copy', async ({ signal }) => {
  const { dataDir, runtime, download } = await setup()
  const system = await binary(join(dataDir, 'system'), '2.6.4')
  vi.stubEnv('PATH', dirname(system))
  const { size, version } = (await runtime.latest!())!
  const progress = vi.fn()
  await runtime.install({ signal, progress })
  const [url, , options] = download.mock.calls[0]!
  expect(url).toMatch(/^https:\/\/github\.com\/EasyTier\/EasyTier\/releases\/download\/v[\d.]+\/easytier-.*\.zip$/)
  expect(options).toMatchObject({ size, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), signal })
  expect(progress).toHaveBeenCalledWith(size, size)
  const found = await runtime.ours()
  expect([basename(found!.path), found!.version]).toEqual([executable, version])
  await runtime.remove()
  expect(await runtime.ours()).toBeNull()
  expect(await runtime.system()).toEqual({ path: system, version: '2.6.4' })
})

it('keeps the previous executable when an update fails its capability probe', async ({ signal }) => {
  const { runtime, extract } = await setup()
  const job = { signal, progress: vi.fn() }
  await runtime.install(job)
  const path = (await runtime.ours())!.path
  await binary(dirname(path), '2.6.4')
  extract.mockImplementationOnce(async (file, stage) => {
    const dir = (await readFile(file, 'utf8')).split('-v')[0]!
    await binary(join(stage, dir), (await runtime.latest!())!.version, help.replace('--p2p-only', ''))
  })
  await expect(runtime.install(job)).rejects.toThrow('直连')
  expect(await runtime.ours()).toEqual({ path, version: '2.6.4' })
})

it('does not publish a download cancelled during extraction', async () => {
  const { runtime, extract } = await setup()
  const stop = new AbortController()
  const unpack = extract.getMockImplementation()!
  extract.mockImplementationOnce(async (...args) => {
    await unpack(...args)
    stop.abort(new Error('cancelled'))
  })
  await expect(runtime.install({ signal: stop.signal, progress: vi.fn() })).rejects.toThrow('cancelled')
  expect(await runtime.ours()).toBeNull()
})

const installed = process.env['PICREATION_EASYTIER_CORE']
it.skipIf(!installed)('recognizes an installed EasyTier core through the kernel process service without starting a network', async () => {
  const service = localProcesses(() => {})
  onTestFinished(() => service.close())
  const { runtime } = await setup(service.run)
  vi.stubEnv('PATH', dirname(installed!))
  expect(await runtime.system()).toMatchObject({ path: installed, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) })
})
