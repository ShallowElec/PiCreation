/**
 * Beside the billing pills, on a server: what about the server stands in the person's way, for as long as it does. Its
 * disk below the floor refuses uploads and imports (`server` on the gateway's stream); while all is well it shows
 * nothing.
 */
import { useStore, type Store } from '../store'
import { Stat, StatusDot } from '../ui/labels'

export function ServerStatus({ store }: { store: Store }) {
  const low = useStore(store, (s) => s.serverDisk?.low ?? false)
  if (!low) return null
  return (
    <div className="billing-pill server-status" role="status">
      <StatusDot tone="danger" />
      <Stat label="服务器">磁盘空间不足</Stat>
    </div>
  )
}
