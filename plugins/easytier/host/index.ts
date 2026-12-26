import { existsSync } from 'node:fs'
import { chmod, readdir, rename, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { CancelSignal, ComponentFound, PluginContext } from '@picreation/plugin-api'

type Host = Pick<PluginContext, 'dataDir' | 'archive' | 'handle' | 'log'> & {
  components: Pick<PluginContext['components'], 'provide'>
  net: Pick<PluginContext['net'], 'download'>
  process: Pick<PluginContext['process'], 'run'>
}

// ZIP sizes and SHA-256 digests from https://api.github.com/repos/EasyTier/EasyTier/releases/tags/v2.7.2.
const VERSION = '2.7.2'
const assets: Record<string, [target: string, size: number, sha256: string]> = {
  'linux-x64': ['linux-x86_64', 32181435, '5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f'],
  'linux-arm64': ['linux-aarch64', 26380391, '61e122eb92a778f8128629ebf4e606ba9f16adf1ca734e0b8a120cef0cd22234'],
  'win32-x64': ['windows-x86_64', 42236689, 'db80fa6721df18cd2a11df9a9ee5061fc39d6ce2ffca005f213eb2b5d9c8bc95'],
  'win32-arm64': ['windows-arm64', 39429424, 'f6e7ccc25da79bcf8ee187625016cd0683795f06ee29c47231cc40a4e1ef6370'],
  'darwin-x64': ['macos-x86_64', 43180991, 'e9b7faff2c159d5a50d4a14c276f9115931d368df1950e717bca9895276f4797'],
  'darwin-arm64': ['macos-aarch64', 39071391, '03f862277038030a58b875c2d091a3933727669bc1ad1ec77dda90bd15ccf9ab'],
}
const program = process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core'
const unsupported = '这个平台没有 EasyTier 下载包，请自行安装兼容的 easytier-core，再点「重新检查」'

// A distribution build can omit features even at the same version. Neither probe starts a network.
const required = [
  'config-file',
  'ipv4',
  'listeners',
  'bind-device',
  'accept-dns',
  'no-tun',
  'p2p-only',
  'secure-mode',
  'relay-network-whitelist',
  'port-forward',
  'disable-upnp',
  'disable-kcp-input',
  'disable-quic-input',
  'tcp-whitelist',
  'udp-whitelist',
  'stun-servers',
  'stun-servers-v6',
  'private-mode',
  'file-log-level',
  'console-log-level',
  'rpc-portal',
  'rpc-portal-whitelist',
]

async function probe(context: Host, path: string, signal?: CancelSignal): Promise<ComponentFound | null> {
  if (!existsSync(path)) return null
  const spec = { name: 'EasyTier Core', command: path, timeoutMs: 5000, log: { skip: true }, signal } as const
  try {
    let version: string | undefined
    const reported = await context.process.run({
      ...spec,
      args: ['--version'],
      onLine: (_, line) => {
        version ??= /^easytier-core v?(\d+\.\d+\.\d+)\b/.exec(line)?.[1]
      },
    })
    if (reported.code !== 0 || !version) return null
    const flags = new Set<string>()
    const help = await context.process.run({
      ...spec,
      args: ['--help'],
      onLine: (_, line) => {
        const option = /^\s*(?:-\w,\s*)?--([\w-]+)(?:\s|$)/.exec(line)
        if (option) flags.add(option[1]!)
      },
    })
    return help.code === 0 && required.every((flag) => flags.has(flag)) ? { path, version } : null
  } catch (error) {
    if (signal) throw error
    // A broken PATH entry need not hide another usable installation.
    context.log(`EasyTier: ${String(error)}`, 'debug')
    return null
  }
}

export function activate(context: Host): void {
  context.handle('discovery', () => ({
    host: 'dreamlife.indevs.in',
    port: 11010,
    publicKey: 'vPo92vJ6GnMBM99m57HJPwd6ITfIfYOa4fXc2q9qUQE=',
  }))

  const asset = assets[`${process.platform}-${process.arch}`]
  const root = join(context.dataDir, 'core')
  const system = async () => {
    for (const dir of (process.env['PATH'] ?? '').split(delimiter).filter(isAbsolute)) {
      const found = await probe(context, join(dir, program))
      if (found) return found
    }
    return null
  }
  const versions = async () =>
    existsSync(root)
      ? (await readdir(root, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      : []
  const clean = (path: string) =>
    rm(path, { recursive: true, force: true }).catch((error: unknown) => context.log(`EasyTier cleanup: ${String(error)}`, 'warn'))

  context.components.provide('easytier-core', {
    system,
    async ours() {
      for (const version of await versions()) {
        const found = await probe(context, join(root, version, program))
        if (found) return found
      }
      return null
    },
    latest: async () => (asset ? { version: VERSION, size: asset[1] } : null),
    unusable: async () => (asset || (await system()) ? null : { reason: unsupported }),
    async install({ signal, progress }) {
      if (!asset) throw new Error(unsupported)
      const [target, size, sha256] = asset
      const folder = `easytier-${target}`
      const name = `${folder}-v${VERSION}.zip`
      const url = `https://github.com/EasyTier/EasyTier/releases/download/v${VERSION}/${name}`
      const archive = join(root, name)
      const stage = join(root, '.staging')
      const extracted = join(stage, folder)
      const destination = join(root, VERSION)
      if ((await probe(context, join(destination, program)))?.version === VERSION) return
      await context.net.download(url, archive, { size, sha256, signal, onProgress: progress })
      try {
        await rm(stage, { recursive: true, force: true })
        await context.archive.extract(archive, stage)
        if (signal.aborted) throw signal.reason
        // Keep the core and its adjacent Windows libraries, not the web servers or admin CLI.
        const files = await readdir(extracted, { withFileTypes: true })
        if (!files.some((f) => f.isFile() && f.name === program)) throw new Error('下载包内缺少 easytier-core，请更新插件后重试')
        for (const file of files) if (file.name.startsWith('easytier-') && file.name !== program) await rm(join(extracted, file.name))
        const path = join(extracted, program)
        if (process.platform !== 'win32') await chmod(path, 0o755)
        if ((await probe(context, path, signal))?.version !== VERSION) throw new Error('EasyTier 不支持所需的直连选项，请更新插件后重试')
        if (signal.aborted) throw signal.reason
        await rm(destination, { recursive: true, force: true })
        await rename(extracted, destination)
        for (const old of await versions()) if (old !== VERSION) await clean(join(root, old))
      } finally {
        await clean(stage)
        await clean(archive)
      }
    },
    remove: () => rm(root, { recursive: true, force: true }),
  })
}
