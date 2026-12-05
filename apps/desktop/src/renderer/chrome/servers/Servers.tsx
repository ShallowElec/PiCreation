/**
 * 服务器, the desktop app's place for where the window works: 本机, this machine's own kernel, or a server signed in to
 * with an invite, each with how it answers. Choosing one moves the window there. Only the window on this machine sees
 * and manages the servers; a server's own page offers the way back to 本机 alone.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ServerAdded, ServerProblem, Servers, ServerStatus, ServersState, ServerView } from '../../../shared/shell'
import * as act from '../../actions'
import { IconButton, Machine, Monitor, Trash } from '../../icons'
import { backToLocal, servers } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Chip, Stat, Status, type Tone } from '../../ui/labels'
import { Problem } from '../settings/Machines'
import { Group, Row } from '../settings/primitives'

const STATUS: Record<ServerStatus | 'checking', { tone: Tone; text: string }> = {
  checking: { tone: 'neutral', text: '检查中' },
  online: { tone: 'ok', text: '在线' },
  offline: { tone: 'warn', text: '无法连接' },
  changed: { tone: 'danger', text: '证书已改变' },
}

const ROLE = { owner: '所有者', member: '成员' } as const

/**
 * Whether the server chosen last could not be shown, which marks ✦. Read again whenever the window changes place, so
 * the mark goes once 服务器 resolved it; the page that opens after falling back to 本机 opens 服务器 to say why. A
 * changed certificate left after 断开 stays in its server's row alone.
 */
export function useServerTrouble(store: Store): boolean {
  const place = useStore(store, (s) => s.place.place)
  const [trouble, setTrouble] = useState(false)
  const first = useRef(true)
  useEffect(() => {
    void servers?.list().then((state) => {
      const any = state.servers.some((s) => s.id === state.current && s.problem)
      if (any && first.current) store.set({ place: { place: 'servers' } })
      first.current = false
      setTrouble(any)
    }, act.failed)
  }, [place, store])
  return trouble
}

export function ServersPlace() {
  if (backToLocal) return <OnServer back={backToLocal} />
  return servers ? <Places manage={servers} /> : null
}

const LOCAL = { label: '本机', note: '这台电脑上的项目', detail: <Chip icon={<Monitor size={14} />}>这台电脑</Chip> }

/** On a server's page: the way back to 本机, as the servers and the accounts there are kept from the server. */
function OnServer({ back }: { back: () => Promise<void> }) {
  const [moving, setMoving] = useState(false)
  const go = () => {
    setMoving(true)
    back().catch((error: unknown) => {
      setMoving(false)
      act.failed(error)
    })
  }
  return (
    <div className="settings-page">
      <header className="settings-head">
        <p>这个窗口在服务器上。服务器的列表和登录在本机的窗口里管理。</p>
      </header>
      <Group title="位置">
        <Row {...LOCAL}>
          <button className="pill" disabled={moving} onClick={go}>
            回到本机
          </button>
        </Row>
      </Group>
    </div>
  )
}

/** Moves the window to server `id`, or to 本机 with null; the buttons that move it wait while one is asked. */
type Choose = (id: string | null) => void

function Places({ manage }: { manage: Servers }) {
  const [state, setState] = useState<ServersState | null>(null)
  const [moving, setMoving] = useState(false)
  const refresh = useCallback(() => void manage.list().then(setState, act.failed), [manage])
  useEffect(refresh, [refresh])
  // The window is replaced when it moves; one that stays where it is reads the list again.
  const choose: Choose = (id) => {
    setMoving(true)
    manage
      .choose(id)
      .then(refresh, act.failed)
      .finally(() => setMoving(false))
  }
  if (!state) return null
  return (
    <div className="settings-page">
      <header className="settings-head">
        <p>选择窗口在哪里工作：本机的项目，或用邀请登录的服务器。服务器上的项目和显卡由它的所有者管理。</p>
      </header>
      <Group title="位置">
        <Row {...LOCAL}>
          {state.current === null ? (
            <Chip tone="ok">当前</Chip>
          ) : (
            <button className="pill" disabled={moving} onClick={() => choose(null)}>
              切换
            </button>
          )}
        </Row>
        {state.servers.map((s) => (
          <ServerRow
            key={s.id}
            server={s}
            current={state.current === s.id}
            manage={manage}
            refresh={refresh}
            choose={choose}
            moving={moving}
          />
        ))}
      </Group>
      <AddServer manage={manage} choose={choose} />
    </div>
  )
}

function ServerRow({
  server,
  current,
  manage,
  refresh,
  choose,
  moving,
}: {
  server: ServerView
  current: boolean
  manage: Servers
  refresh(): void
  choose: Choose
  moving: boolean
}) {
  const [status, setStatus] = useState<ServerStatus | 'checking'>('checking')
  const [removing, setRemoving] = useState(false)
  const problem = server.problem?.kind
  // Asked again when the list says something else went wrong, or nothing does any more.
  useEffect(() => {
    void manage.status(server.id).then(setStatus, act.failed)
  }, [manage, server.id, problem])
  const { tone, text } = STATUS[status]
  const remove = () =>
    void manage
      .remove(server.id)
      .then((told) => {
        if (!told) toast(`没能通知「${server.name}」移除这台电脑，可以在服务器的「我的设备」里移除它`, 8000)
        refresh()
      })
      .catch(act.failed)
  return (
    <>
      <Row
        label={server.name}
        note={<span className="ui-mono">{server.url}</span>}
        detail={
          <span className="engine-chips">
            <Status tone={tone}>{text}</Status>
            <Chip icon={<Machine size={14} />}>{server.account.name}</Chip>
            <Chip>{ROLE[server.account.role]}</Chip>
          </span>
        }
      >
        <span className="engine-actions">
          <button className="pill" disabled={moving} onClick={() => choose(current ? null : server.id)}>
            {current ? '断开' : '连接'}
          </button>
          <IconButton label="移除" onClick={() => setRemoving(true)}>
            <Trash />
          </IconButton>
        </span>
      </Row>
      {removing && (
        <div className="machine-remove">
          <p>移除后，这台电脑在服务器上登出，需要新的邀请才能再连接。</p>
          <button className="pill danger" onClick={remove}>
            移除
          </button>
          <button className="pill" onClick={() => setRemoving(false)}>
            取消
          </button>
        </div>
      )}
      {server.problem && (
        <Trouble id={server.id} problem={server.problem} current={current} manage={manage} choose={choose} moving={moving} />
      )}
    </>
  )
}

/**
 * Why the window is on 本机 although this server was chosen, and, for a changed certificate, the way to trust it, which
 * stays after 断开 until it is trusted or the server removed.
 */
function Trouble({
  id,
  problem,
  current,
  manage,
  choose,
  moving,
}: {
  id: string
  problem: ServerProblem
  current: boolean
  manage: Servers
  choose: Choose
  moving: boolean
}) {
  const [typed, setTyped] = useState('')
  if (problem.kind === 'unreachable') return <Problem text={`没能连接：${problem.message}`} />
  if (problem.kind === 'protocol') return <Problem text={problem.message} />
  const trust = () =>
    void manage
      .trust(id, typed)
      .then(() => choose(id))
      .catch(act.failed)
  return (
    <div className="add-keys">
      <Problem text="服务器出示的证书和上次信任的不同。可能是所有者换了证书，也可能有人冒充这台服务器，请先向所有者核对新的指纹。" />
      <span className="engine-chips">
        <Stat label="上次信任的指纹" mono>
          {problem.pinned}
        </Stat>
        <Stat label="现在出示的指纹" mono>
          {problem.presented}
        </Stat>
      </span>
      <label className="add-input">
        <span className="add-field-label">核对无误后，输入新指纹的第一组</span>
        <input
          className="ui-mono"
          value={typed}
          maxLength={4}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
      <div className="add-actions">
        {current && (
          <button className="pill" disabled={moving} onClick={() => choose(null)}>
            断开
          </button>
        )}
        <button className="pill primary" disabled={moving || typed.trim().toUpperCase() !== problem.presented.slice(0, 4)} onClick={trust}>
          信任新证书
        </button>
      </div>
    </div>
  )
}

/** 连接服务器: an invite pasted, its certificate checked or compared, then the window moves to the server. */
function AddServer({ manage, choose }: { manage: Servers; choose: Choose }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [asked, setAsked] = useState<Exclude<ServerAdded, { state: 'added' }> | null>(null)
  const [same, setSame] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = (trust?: string) => {
    setBusy(true)
    setError(null)
    manage
      .add(text, trust)
      .then(async (added) => {
        if (added.state === 'added') return choose(added.id)
        setAsked(added)
        setSame(false)
      })
      .catch((e: unknown) => setError(act.reason(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Group title="连接服务器" note="粘贴服务器所有者发来的邀请：链接、六位验证码，以及证书指纹（如果有）。">
      <div className="add-keys">
        <label className="add-input">
          <span className="add-field-label">邀请</span>
          <textarea
            className="ui-mono"
            rows={4}
            value={text}
            placeholder={'https://服务器地址/i/…\n验证码  123456\n证书指纹  ABCD-…'}
            spellCheck={false}
            disabled={busy}
            onChange={(e) => {
              setText(e.target.value)
              setAsked(null)
            }}
          />
        </label>
        {asked?.state === 'trust' && (
          <>
            <p className="quiet">这台服务器用的是自签证书，邀请里没有它的指纹。请向所有者核对下面的指纹，一致再信任。</p>
            <Stat label="服务器出示的指纹" mono>
              {asked.presented}
            </Stat>
            <label className="add-confirm">
              <Switch checked={same} label="指纹和所有者给的一致" onChange={setSame} />
              指纹和所有者给的一致
            </label>
          </>
        )}
        {asked?.state === 'mismatch' && (
          <>
            <Problem text="服务器出示的证书和邀请里的指纹不一致，没有连接。请向所有者核对邀请。" />
            <span className="engine-chips">
              <Stat label="邀请里的指纹" mono>
                {asked.expected}
              </Stat>
              <Stat label="服务器出示的指纹" mono>
                {asked.presented}
              </Stat>
            </span>
          </>
        )}
        <Problem text={error} />
        <div className="add-actions">
          {asked?.state === 'trust' ? (
            <button className="pill primary" disabled={!same || busy} onClick={() => add(asked.presented)}>
              {busy ? '正在连接…' : '信任并连接'}
            </button>
          ) : (
            <button className="pill primary" disabled={!text.trim() || busy} onClick={() => add()}>
              {busy ? '正在连接…' : '连接'}
            </button>
          )}
        </div>
      </div>
    </Group>
  )
}
