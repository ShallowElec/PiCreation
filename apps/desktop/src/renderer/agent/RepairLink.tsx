import * as act from '../actions'
import { client } from '../bridge'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { repairEstimate, type Failing } from './repair'

/**
 * 让小派修复 for `plugin`, with what the repair is expected to cost; while 小派 works for this page, it waits. Only a
 * page that may administer plugins offers it, as the repair's trial and proposal need that; with no provider logged in, it
 * leads to its settings instead.
 */
export function RepairLink({ store, plugin }: { store: Store; plugin: Failing }) {
  const estimate = useStore(store, (s) => repairEstimate(s.agent?.receipts ?? [], s.preferences.agent.turnCap))
  const busy = useStore(store, (s) => s.agent?.running.some((t) => t.client === client) ?? false)
  const offered = useStore(store, (s) => s.agent !== null && holds(s, 'admin'))
  const signedOut = useStore(store, (s) => s.agent !== null && !s.agent.providers.some((p) => p.loggedIn !== null))
  if (!offered) return null
  if (signedOut)
    return (
      <button className="link" onClick={() => jump(store, placeAt('agent'))}>
        先登录模型提供商，再让小派修复
      </button>
    )
  return (
    <button
      className="link"
      disabled={busy}
      data-tip={busy ? '小派正在做这一轮，做完后再修复' : undefined}
      onClick={() => void act.repairPlugin(store, plugin)}
    >
      让小派修复（{estimate}）
    </button>
  )
}
