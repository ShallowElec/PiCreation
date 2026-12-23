/**
 * 服务器, the desktop app's place for where the window works: 本机, this machine's own kernel, or a server signed in to
 * with an invite, or by a code from a signed-in device of the person's own, each with how it answers. Choosing one moves the window there. Only the window on this machine sees
 * and manages the servers; a server's own page offers the way back to 本机 alone. A server may be reached over SSH
 * instead of over the network: its host keys are compared and the app's key installed as for a machine, through this
 * machine's kernel, which then keeps the tunnel.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { HostKeyInfo, SshTarget } from '@picreation/kernel/shared/calls/machines'
import type { Worded } from '@picreation/kernel/shared/reason'
import {
  INVITE_LINK,
  type ServerAdded,
  type ServerProblem,
  type Servers,
  type ServerStatus,
  type ServersState,
  type ServerView,
} from '../../../shared/shell'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { IconButton, Machine, Terminal, Trash } from '../../icons'
import { jump, placeAt } from '../../places/places'
import { backToLocal, servers } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { SecretInput, Switch } from '../../ui/inputs'
import { Chip, Stat, Status, type Tone } from '../../ui/labels'
import { ADD_MACHINE, Problem } from '../settings/Machines'
import { SERVER_ROLE } from '../Header'
import { Group, Row } from '../settings/primitives'

const STATUS: Record<ServerStatus | 'checking', { tone: Tone; text: string }> = {
  checking: { tone: 'neutral', text: '检查中' },
  online: { tone: 'ok', text: '在线' },
  offline: { tone: 'warn', text: '离线' },
  changed: { tone: 'danger', text: '证书变更' },
}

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

export function ServersPlace({ store }: { store: Store }) {
  if (backToLocal) return <OnServer store={store} back={backToLocal} />
  return servers ? <Places store={store} manage={servers} /> : null
}

/** This machine's own kernel, by one name: the page's sentence above says what working there means. */
const LOCAL = { label: '本机' }

/**
 * On a server's page: the server the window is on, and the way back to 本机, as the servers and the accounts there are
 * kept from the server.
 */
function OnServer({ store, back }: { store: Store; back: () => Promise<void> }) {
  const server = useStore(store, (s) => s.server)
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
            {moving ? '切换中…' : '回到本机'}
          </button>
        </Row>
        {server && (
          <Row label={server.name} detail={<Chip>{SERVER_ROLE[server.role]}</Chip>}>
            <Chip tone="ok">当前</Chip>
          </Row>
        )}
      </Group>
    </div>
  )
}

/** Moves the window to server `id`, or to 本机 with null; the buttons that move it wait while one is asked. */
type Choose = (id: string | null) => void

/** Where the window is being moved to, server `to` or 本机 (null), whose row says so; none while it stays. */
type Moving = { to: string | null } | null

function Places({ store, manage }: { store: Store; manage: Servers }) {
  const [state, setState] = useState<ServersState | null>(null)
  const [moving, setMoving] = useState<Moving>(null)
  const refresh = useCallback(() => void manage.list().then(setState, act.failed), [manage])
  useEffect(refresh, [refresh])
  // The window is replaced when it moves; one that stays where it is reads the list again.
  const choose: Choose = (id) => {
    setMoving({ to: id })
    manage
      .choose(id)
      .then(refresh, act.failed)
      .finally(() => setMoving(null))
  }
  if (!state) return null
  return (
    <div className="settings-page">
      <header className="settings-head">
        <p>选择在本机或已登录的服务器上工作。</p>
      </header>
      <Group title="位置">
        <Row {...LOCAL}>
          {state.current === null ? (
            <Chip tone="ok">当前</Chip>
          ) : (
            <button className="pill" disabled={moving !== null} onClick={() => choose(null)}>
              {moving?.to === null ? '切换中…' : '切换'}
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
      <Together store={store} manage={manage} choose={choose} />
    </div>
  )
}

/** The command that starts a server from the release's server archive, unpacked as the README says. */
const SERVE_COMMAND = '~/picreation-server/bin/picreation-server serve --root ~/picreation-data --host 0.0.0.0'

/**
 * 和同事一起用, both ways in plain words: joining a colleague's server with what its owner sent, or opening one, which
 * is otherwise only found on a remote machine's card once one works (开放给多人使用).
 */
function Together({ store, manage, choose }: { store: Store; manage: Servers; choose: Choose }) {
  const [way, setWay] = useState('join')
  return (
    <Group
      title="和同事一起用"
      note={
        way === 'host'
          ? '在远程机器或已有的服务器上开一台，再在「成员」中邀请同事。'
          : '粘贴所有者发来的邀请；已有账号时，也可以填服务器地址和已登录设备上生成的配对码。服务器只监听 127.0.0.1 时改用 SSH。'
      }
    >
      <div className="servers-add">
        <Choice
          label="方式"
          value={way}
          options={[
            { value: 'host', label: '开一台服务器' },
            { value: 'join', label: '加入同事的服务器' },
          ]}
          onChange={setWay}
        />
        {way === 'host' ? <Host store={store} /> : <AddServer manage={manage} choose={choose} />}
      </div>
    </Group>
  )
}

/** 开一台服务器: on a remote machine added in 引擎与平台, or by the command on a server the person already has. */
function Host({ store }: { store: Store }) {
  const copy = () => void navigator.clipboard.writeText(SERVE_COMMAND).then(() => toast('已复制命令'), act.failed)
  return (
    <>
      <Row label="用远程机器" note="添加一台 SSH 机器，再在它的卡片上选「开放给多人使用」。">
        <button className="pill" onClick={() => jump(store, { ...placeAt('engine'), setting: ADD_MACHINE })}>
          添加机器
        </button>
      </Row>
      <Row
        label="已有服务器"
        note="解压服务器压缩包后运行，它会启动 PiCreation，同事用邀请加入。"
        detail={
          <div className="copyable">
            <pre className="mcp-config">{SERVE_COMMAND}</pre>
            <button className="link" onClick={copy}>
              复制
            </button>
          </div>
        }
      />
    </>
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
  moving: Moving
}) {
  const [status, setStatus] = useState<ServerStatus | 'checking'>('checking')
  const [removing, setRemoving] = useState(false)
  const problem = server.problem?.kind
  // Asked as the place opens, again when the list says something else went wrong or nothing does any more, and whenever
  // the window comes back to the front, as a server may have gone or come back meanwhile.
  useEffect(() => {
    const ask = () => void manage.status(server.id).then(setStatus, act.failed)
    ask()
    window.addEventListener('focus', ask)
    return () => window.removeEventListener('focus', ask)
  }, [manage, server.id, problem])
  const { tone, text } = STATUS[status]
  const remove = () =>
    void manage
      .remove(server.id)
      .then((told) => {
        if (!told) toast(`无法通知「${server.name}」，在服务器的「设置 › 我的设备」中移除`, 8000)
        refresh()
      })
      .catch(act.failed)
  return (
    <>
      <Row
        label={server.name}
        note={<span className="ui-mono">{server.ssh ? `${server.ssh.user}@${server.ssh.host}:${server.ssh.port}` : server.url}</span>}
        detail={
          <span className="engine-chips">
            <Status tone={tone}>{text}</Status>
            {server.ssh && <Chip icon={<Terminal />}>SSH</Chip>}
            <Chip icon={<Machine size={14} />}>{server.account.name}</Chip>
            <Chip>{SERVER_ROLE[server.account.role]}</Chip>
          </span>
        }
      >
        <span className="engine-actions">
          <button className="pill" disabled={moving !== null} onClick={() => choose(current ? null : server.id)}>
            {moving?.to === server.id ? '连接中…' : current ? '断开' : '连接'}
          </button>
          <IconButton label="移除" onClick={() => setRemoving(true)}>
            <Trash />
          </IconButton>
        </span>
      </Row>
      {removing && (
        <div className="machine-remove">
          <p>移除后，这台电脑在服务器上登出，需要新的邀请或配对码才能再连接。</p>
          <button className="pill danger" onClick={remove}>
            移除
          </button>
          <button className="pill" onClick={() => setRemoving(false)}>
            取消
          </button>
        </div>
      )}
      {server.problem && (
        <Trouble id={server.id} problem={server.problem} current={current} manage={manage} choose={choose} moving={moving !== null} />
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
  if (problem.kind === 'unreachable')
    return (
      <div className="add-keys">
        <Problem text={problem.message} detail={problem.detail} />
      </div>
    )
  if (problem.kind === 'protocol' || problem.kind === 'signed-out') return <Problem text={problem.message} />
  const trust = () =>
    void manage
      .trust(id, typed)
      .then(() => choose(id))
      .catch(act.failed)
  return (
    <div className="add-keys">
      <Problem text="证书与上次信任的不同，可能已更换或遭冒充。请向所有者核对新指纹。" />
      <span className="engine-chips">
        <Stat label="上次信任的指纹" mono>
          {problem.pinned}
        </Stat>
        <Stat label="现在出示的指纹" mono>
          {problem.presented}
        </Stat>
      </span>
      <label className="add-input">
        <span className="add-field-label">新指纹第一组</span>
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
        <Go
          why={typed.trim().toUpperCase() === problem.presented.slice(0, 4) ? undefined : '先输入新指纹的第一组'}
          busy={moving}
          onClick={trust}
        >
          信任新证书
        </Go>
      </div>
    </div>
  )
}

/**
 * What connecting with `text` waits for: a pairing waits until a signed-in device of the person's lets this one in,
 * which may take minutes, so it says where.
 */
const connecting = (text: string) => (INVITE_LINK.test(text) ? '正在连接…' : '在已登录的设备上批准…')

/**
 * A form's step on. While `why` says what the form still needs, it stays where it is, greyed, with that as its tip:
 * `disabled` would keep the tip from the pointer and the keyboard. While the step runs, `busy`, it takes no click.
 */
function Go({ why, busy, onClick, children }: { why: string | undefined; busy: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      className="pill primary"
      disabled={busy}
      aria-disabled={why ? 'true' : undefined}
      aria-description={why}
      data-tip={why}
      onClick={why ? undefined : onClick}
    >
      {children}
    </button>
  )
}

/** 加入同事的服务器: by an invite, or a person's own device by a pairing code, over the network or over SSH. */
function AddServer({ manage, choose }: { manage: Servers; choose: Choose }) {
  const [via, setVia] = useState('network')
  return (
    <>
      <Choice
        label="连接方式"
        value={via}
        options={[
          { value: 'network', label: '通过网络' },
          { value: 'ssh', label: '通过 SSH' },
        ]}
        onChange={setVia}
      />
      {via === 'ssh' ? <AddSshServer manage={manage} choose={choose} /> : <AddNetworkServer manage={manage} choose={choose} />}
    </>
  )
}

/**
 * The invite as pasted: its link, its code, and the certificate's fingerprint if it has one; or the server's address
 * with a pairing code and the fingerprint shown beside it.
 */
function InviteField({ text, busy, onChange }: { text: string; busy: boolean; onChange(text: string): void }) {
  return (
    <label className="add-input">
      <span className="add-field-label">邀请或配对码</span>
      <textarea
        className="ui-mono"
        rows={4}
        value={text}
        placeholder={'https://服务器地址/i/…  或  https://服务器地址\n邀请码或配对码  123456\n桌面应用指纹  ABCD-…'}
        spellCheck={false}
        disabled={busy}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}

/**
 * Over SSH: the ssh command read and the server's host keys shown to compare, the password once if the app's key is not
 * there yet, then the invite, whose link names the gateway's port on the server.
 */
function AddSshServer({ manage, choose }: { manage: Servers; choose: Choose }) {
  const [command, setCommand] = useState('')
  // The machine the command reaches as the kernel reads it while it is typed, as 添加机器 reads it, or why it does not.
  const [target, setTarget] = useState<SshTarget | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  // Only the answer to the latest command counts: an earlier one may come back after it.
  const typed = useRef(0)
  const [scan, setScan] = useState<{ target: SshTarget; draft: string; keys: HostKeyInfo[] } | null>(null)
  const [password, setPassword] = useState('')
  const [same, setSame] = useState(false)
  // Trusting twice would find the draft gone once a tunnel took it, so a retry after a wrong code skips it.
  const [trusted, setTrusted] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Worded | null>(null)
  const run = (step: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    step()
      .catch((e: unknown) => setError(act.wordsOf(e)))
      .finally(() => setBusy(false))
  }
  const type = (text: string) => {
    setCommand(text)
    setScan(null)
    setTarget(null)
    setParseError(null)
    // What the last reading said is about the command as it was.
    setError(null)
    const at = ++typed.current
    if (!text.trim()) return
    api.machineParse(text).then(
      (found) => at === typed.current && setTarget(found),
      (e: unknown) => at === typed.current && setParseError(act.reason(e)),
    )
  }
  const read = (target: SshTarget) =>
    run(async () => {
      const found = await api.machineScan({ name: target.host, host: target.host, port: target.port, user: target.user })
      setScan({ target, ...found })
      setSame(false)
      setTrusted(false)
    })
  const connect = (found: NonNullable<typeof scan>) =>
    run(async () => {
      if (!trusted) {
        await api.machineTrust(found.draft, password || undefined)
        setPassword('')
        setTrusted(true)
      }
      const { host, port, user } = found.target
      choose(await manage.addSsh(text, { alias: found.draft, host, port, user }))
    })
  return (
    <div className="add-keys">
      <label className="add-input">
        <span className="add-field-label">SSH 登录命令</span>
        <span className="add-input-box">
          <Terminal />
          <input
            className="ui-mono"
            value={command}
            placeholder="ssh -p 22 root@主机"
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => type(e.target.value)}
          />
        </span>
      </label>
      <Problem text={parseError} />
      {scan ? (
        <>
          <span className="add-field-label">主机指纹</span>
          <span className="engine-chips">
            {scan.keys.map((k) => (
              <Chip key={k.fingerprint}>
                <span>{k.type}</span>
                <span className="ui-mono">{k.fingerprint}</span>
              </Chip>
            ))}
          </span>
          <label className="add-confirm">
            <Switch checked={same} label="指纹和服务器上看到的一致" disabled={busy || trusted} onChange={setSame} />
            指纹和服务器上看到的一致
          </label>
          {!trusted && (
            <label className="add-input">
              <span className="add-field-label">密码</span>
              <span className="add-input-box">
                <SecretInput value={password} placeholder="未装密钥时填写" disabled={busy} onChange={(e) => setPassword(e.target.value)} />
                <Chip>只用一次</Chip>
              </span>
            </label>
          )}
          <InviteField text={text} busy={busy} onChange={setText} />
        </>
      ) : null}
      <Problem text={error?.message} detail={error?.detail} />
      <div className="add-actions">
        {scan ? (
          <Go
            why={!same ? '先核对主机指纹，一致再打开上面的开关' : !text.trim() ? '先粘贴邀请或配对码' : undefined}
            busy={busy}
            onClick={() => connect(scan)}
          >
            {busy ? connecting(text) : '信任并连接'}
          </Go>
        ) : (
          <Go why={target ? undefined : (parseError ?? '先填写 SSH 登录命令')} busy={busy} onClick={() => target && read(target)}>
            {busy ? '读取中' : '读取主机指纹'}
          </Go>
        )}
      </div>
    </div>
  )
}

/** Over the network: an invite pasted, its certificate checked or compared, then the window moves to the server. */
function AddNetworkServer({ manage, choose }: { manage: Servers; choose: Choose }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [asked, setAsked] = useState<Exclude<ServerAdded, { state: 'added' }> | null>(null)
  const [same, setSame] = useState(false)
  const [error, setError] = useState<Worded | null>(null)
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
      .catch((e: unknown) => setError(act.wordsOf(e)))
      .finally(() => setBusy(false))
  }
  return (
    <div className="add-keys">
      <InviteField
        text={text}
        busy={busy}
        onChange={(changed) => {
          setText(changed)
          setAsked(null)
        }}
      />
      {asked?.state === 'trust' && (
        <>
          <p className="quiet">
            这台服务器用的是自签证书，粘贴的内容里没有它的指纹。请向所有者或在已登录的设备上核对下面的指纹，一致再信任。
          </p>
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
          <Problem text="桌面应用指纹与粘贴的不一致，未连接。请重新核对指纹。" />
          <span className="engine-chips">
            <Stat label="粘贴的指纹" mono>
              {asked.expected}
            </Stat>
            <Stat label="服务器出示的指纹" mono>
              {asked.presented}
            </Stat>
          </span>
        </>
      )}
      <Problem text={error?.message} detail={error?.detail} />
      <div className="add-actions">
        {asked?.state === 'trust' ? (
          <Go why={same ? undefined : '先向所有者核对指纹，一致再打开上面的开关'} busy={busy} onClick={() => add(asked.presented)}>
            {busy ? connecting(text) : '信任并连接'}
          </Go>
        ) : (
          <Go why={text.trim() ? undefined : '先粘贴邀请或配对码'} busy={busy} onClick={() => add()}>
            {busy ? connecting(text) : '连接'}
          </Go>
        )}
      </div>
    </div>
  )
}
