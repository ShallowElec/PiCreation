import { useEffect, useState } from 'react'
import * as icon from '../icons'
import { MenuButton } from '../home/MenuButton'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { StatusDot } from '../ui/labels'
import { Item } from './ViewMenu'
import { listAgentTokens, type ListedToken } from './settings/ExternalAgents'

/** How long after its last call an external agent still counts as connected: it calls when it has work, over no session. */
const CONNECTED_MS = 5 * 60_000

/**
 * The way to the external agents a person lets in and to what they did, with a dot while one of them is at work. `tight` is for a bar with
 * room for its icon alone (header.css), which its tip then names.
 */
export function AgentsButton({ store, tight = false }: { store: Store; tight?: boolean }) {
  const onServer = useStore(store, (s) => s.server !== undefined)
  const allowed = useStore(store, (s) => holds(s, onServer ? 'own' : 'admin'))
  const [tokens, setTokens] = useState<ListedToken[]>([])
  useEffect(() => {
    if (!allowed) return
    const read = () =>
      void listAgentTokens(onServer).then(setTokens, (error: unknown) => console.warn('[bar] could not list the external agents:', error))
    read()
    // An agent works from another window, so it is read again as the person comes back to this one.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [allowed, onServer])
  if (!allowed) return null
  const connected = tokens.some(({ lastUsedAt }) => lastUsedAt !== undefined && Date.now() - lastUsedAt < CONNECTED_MS)
  return (
    <MenuButton
      look="home-nav-btn agents-button"
      label="外部 Agent"
      tip={tight}
      description={connected ? '已连接' : undefined}
      menuClass="menu"
      role="menu"
      menu={(close) => (
        <>
          <Item
            onClick={() => {
              close()
              jump(store, { place: 'activity' })
            }}
          >
            查看活动
          </Item>
          <Item
            onClick={() => {
              close()
              jump(store, placeAt('external-agents'))
            }}
          >
            接入与管理
          </Item>
        </>
      )}
    >
      {connected && <StatusDot tone="ok" label="已连接" />}
      <span className="tight-icon">
        <icon.Terminal />
      </span>
      <span className="wide-word">外部 Agent</span>
    </MenuButton>
  )
}
