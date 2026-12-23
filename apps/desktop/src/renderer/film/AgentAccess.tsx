import { useEffect, useState } from 'react'
import { agentAccessLabel, listAgentTokens, type ListedToken } from '../chrome/settings/ExternalAgents'
import { dateTime } from '../labels'
import { holds, useStore, type Store } from '../store'

const lastUsed = (token: ListedToken) => (token.lastUsedAt === undefined ? '尚未使用' : `最近 ${dateTime(token.lastUsedAt)}`)
const status = (token: ListedToken, now: number) => (token.expiresAt !== null && token.expiresAt <= now ? '已过期' : '已授权')

/** A compact, on-demand view of the current person's still-authorized external Agents for this project. */
export function AgentAccess({ store }: { store: Store }) {
  const onServer = useStore(store, (state) => Boolean(state.server))
  const allowed = useStore(store, (state) => holds(state, onServer ? 'own' : 'admin'))
  const project = useStore(store, (state) => state.project.name)
  const visible = useStore(store, (state) => state.place.place === 'canvas')
  const [open, setOpen] = useState(false)
  const [tokens, setTokens] = useState<ListedToken[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!open || !allowed || !visible) return
    let live = true
    setFailed(false)
    setTokens(null)
    void listAgentTokens(onServer).then(
      (next) => live && setTokens(next),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [allowed, attempt, onServer, open, visible])

  if (!allowed) return null
  const settings = () => store.set({ place: { place: 'settings', section: 'external-agents', from: store.state.place } })
  return (
    <section className="film-agent-access" aria-label="外部 Agent">
      <button type="button" aria-label="外部 Agent" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        外部 Agent
        <small>{project}</small>
      </button>
      {open && (
        <div className="film-agent-access-list">
          {tokens === null && !failed && <small>正在读取…</small>}
          {failed && (
            <span role="alert">
              无法读取外部 Agent
              <button type="button" onClick={() => setAttempt((value) => value + 1)}>
                重试
              </button>
            </span>
          )}
          {tokens?.length === 0 && <small>没有已授权的外部 Agent</small>}
          {tokens?.map((token) => (
            <article key={token.id}>
              <b>{token.name}</b>
              <small>{[agentAccessLabel(token.scopes), lastUsed(token), status(token, Date.now())].join(' · ')}</small>
            </article>
          ))}
          <button type="button" className="link" onClick={settings}>
            管理外部 Agent
          </button>
        </div>
      )}
    </section>
  )
}
