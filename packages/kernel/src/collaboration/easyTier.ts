import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import { z } from 'zod'
import type { KernelParts } from '../parts'
import { EASY_TIER_PLUGIN } from '../plugins'
import type { Vault } from '../secrets'
import type { PeerSettings } from '../shared/calls/collaboration'
import { easyTierSocket } from './easyTierSocket'
import { publicAddresses } from './transport'

const discovery = z.strictObject({
  host: z
    .string()
    .max(253)
    .regex(/^[a-z0-9.-]+$/i),
  port: z.int().min(1).max(65535),
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
})

type Services = Pick<KernelParts, 'components' | 'plugins'>
export interface DirectConnect {
  executable: string
  dial(owner: boolean, secret: Buffer, signal: AbortSignal): Promise<TLSSocket>
}

/** Undefined when the plugin is absent, null when its core is not ready. */
function corePath({ components }: Services) {
  const core = components.list().find((item) => item.owner === EASY_TIER_PLUGIN && item.id === 'easytier-core')
  if (!core) return
  return core.path && ['system', 'installed', 'update'].includes(core.state) ? core.path : null
}

export function easyTierStatus(parts: Services, vault: Vault): PeerSettings['easyTier'] {
  const path = corePath(parts)
  if (path === undefined) return
  if (path === null) return 'missing'
  return vault.read().preferences?.easyTier === 'yes' ? 'enabled' : 'available'
}

/** No network or installation at selection time. Only an approved pair can start discovery. */
export function directConnect(parts: Services, vault: Vault): DirectConnect | undefined {
  if (vault.read().preferences?.easyTier !== 'yes') return
  const executable = corePath(parts)
  if (!executable) return
  return {
    executable,
    async dial(owner, secret, signal) {
      signal.throwIfAborted()
      // The component may have changed while the room was being created, before it could see events.
      if (corePath(parts) !== executable) throw new Error('EasyTier 直连不可用')
      const node = discovery.parse(await parts.plugins.pluginCall(EASY_TIER_PLUGIN, 'discovery', []))
      signal.throwIfAborted()
      const address = (await publicAddresses(node.host)).find((item) => item.family === 4)
      signal.throwIfAborted()
      if (!address || corePath(parts) !== executable) throw new Error('EasyTier 直连不可用')
      return easyTierSocket({ executable, host: address.address, port: node.port, publicKey: node.publicKey, owner, secret, signal })
    },
  }
}

/** PeerSync emits single-line JSON (optionally prefixed with media:). Keep RTC's frame bound on the stream too. */
export async function receiveDirect(socket: Duplex, receive: (frame: string) => Promise<void>) {
  // A loopback forward can stay open when the remote core is gone. An empty line is a heartbeat, not a sync frame.
  const pulse = setInterval(() => {
    if (!socket.writableNeedDrain && socket.writable) socket.write('\n')
  }, 5_000)
  // Backpressure stops us reading even heartbeats while a sync frame is being applied.
  let processing = false
  const lost = setTimeout(() => {
    if (!processing) socket.destroy()
  }, 20_000)
  try {
    let pending = ''
    socket.setEncoding('utf8')
    for await (const chunk of socket as AsyncIterable<string>) {
      processing = true
      const text = pending + chunk
      let start = 0
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        const frame = text.slice(start, end)
        if (Buffer.byteLength(frame) > 65536) throw new Error('协作消息过大')
        if (frame) await receive(frame)
        start = end + 1
      }
      pending = text.slice(start)
      if (Buffer.byteLength(pending) > 65536) throw new Error('协作消息过大')
      processing = false
      lost.refresh()
    }
  } finally {
    clearInterval(pulse)
    clearTimeout(lost)
  }
}
