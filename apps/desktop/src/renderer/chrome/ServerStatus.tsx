/**
 * Beside the billing pills, on a server: what about the server stands in the person's way, for as long as it does. Its
 * disk below the floor refuses uploads and imports (`server` on the gateway's stream); while all is well it shows
 * nothing. Its tip says how much is left; for the server's owner, who can free room, it opens 设置 › 服务器.
 */
import { placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { Stat, StatusDot } from '../ui/labels'
import { bytes, ruleBytes } from './settings/primitives'

export function ServerStatus({ store }: { store: Store }) {
  const disk = useStore(store, (s) => s.serverDisk)
  const owner = useStore(store, (s) => holds(s, 'admin'))
  if (!disk?.low) return null
  const tip = `剩余 ${bytes(disk.free)}，少于 ${ruleBytes(disk.floor)} 时不再接收上传的图片和项目`
  const shown = (
    <>
      <StatusDot tone="danger" />
      <Stat label="服务器">磁盘空间不足</Stat>
    </>
  )
  return (
    <div className="billing-pill server-status" role="status">
      {owner ? (
        <button
          className="billing-pill-main"
          data-tip={`${tip}。在「服务器」中查看`}
          onClick={() => store.set({ place: placeAt('server') })}
        >
          {shown}
        </button>
      ) : (
        <span className="billing-pill-main" data-tip={tip}>
          {shown}
        </span>
      )}
    </div>
  )
}
