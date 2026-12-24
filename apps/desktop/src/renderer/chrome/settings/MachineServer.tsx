/**
 * 开放给多人使用 on a machine card: opening a machine added over SSH to several people (`machineServe`), signing this
 * desktop in to the server as its owner, and then, on the server, 更新服务器 (`machineServerUpdate`) and 邀请, which
 * moves the window to the server, where 成员 is; while this desktop is not signed in there, 用所有者邀请登录 signs it in
 * with the owner's invite read again (`machineOwnerInvite`). The kernel tells each step on the channel `machineServe`.
 */
import { useEffect, useState } from 'react'
import type { MachineInfo, MachineServeStep, ServerOpened, ServerTls } from '@picreation/kernel/shared/calls/machines'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { Servers } from '../../../shared/shell'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Copy, Download, Globe, IconButton, Import, People } from '../../icons'
import { servers } from '../../shell'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Chip, Stat, Status, Unavailable, type Tone } from '../../ui/labels'
import { SegmentedProgress } from '../../ui/meters'
import { Problem } from './Machines'
import { PortInput } from './primitives'

/** The port a server listens on unless the person picks another. */
const PORT = 47610

const TLS: { value: ServerTls['mode']; label: string }[] = [
  { value: 'self-signed', label: '自签证书' },
  { value: 'platform', label: '平台 HTTPS' },
  { value: 'ssh', label: '仅 SSH' },
]

const NAMES: Record<MachineServeStep['step'], string> = { bundle: '下载程序', start: '启动', update: '更新' }

/** The steps of opening or updating machine `id` as the kernel last told each, and a way to start over. */
function useSteps(id: string): [Partial<Record<MachineServeStep['step'], MachineServeStep>>, () => void] {
  const [steps, setSteps] = useState<Partial<Record<MachineServeStep['step'], MachineServeStep>>>({})
  useEffect(() => api.on('machineServe', (s) => s.machine === id && setSteps((before) => ({ ...before, [s.step]: s }))), [id])
  return [steps, () => setSteps({})]
}

function Progress({ steps, order }: { steps: ReturnType<typeof useSteps>[0]; order: MachineServeStep['step'][] }) {
  const tone = (s: MachineServeStep | undefined): Tone => (s?.state === 'failed' ? 'danger' : s?.state === 'done' ? 'ok' : 'info')
  const parts = order.map((step) => {
    const s = steps[step]
    return { key: step, size: 1, progress: s === undefined ? 0 : s.state === 'running' ? 0.5 : 1, legend: NAMES[step], tone: tone(s) }
  })
  return <SegmentedProgress parts={parts} label="进度" />
}

/**
 * Signs this desktop in to the server just opened as its owner with the invite `opened` answers, once, as its code
 * works once: through the machine's SSH login, or at the address people reach it at. Answers the server's id here.
 */
export async function redeem(manage: Servers, opened: ServerOpened): Promise<string> {
  if (opened.ssh) return manage.addSsh(opened.invite, opened.ssh)
  const added = await manage.add(opened.invite)
  if (added.state === 'added') return added.id
  throw new Error(
    added.state === 'mismatch'
      ? '桌面应用指纹与邀请不一致，未登录。请向所有者核对邀请'
      : '邀请缺少桌面应用指纹，未登录：在「服务器」中用下方邀请添加',
  )
}

/**
 * The server id here of the one on machine `m`, which this desktop signed in to as its owner: null when it did not,
 * undefined until known, and a way to look again.
 */
function useSignedIn(m: MachineInfo): [string | null | undefined, () => void] {
  const [id, setId] = useState<string | null | undefined>(undefined)
  const [looks, setLooks] = useState(0)
  const address = m.transport.kind === 'ssh' ? m.transport.server?.address : undefined
  useEffect(() => {
    if (!servers) return
    let live = true
    servers.onMachine(m.id, address).then((found) => live && setId(found), act.failed)
    return () => {
      live = false
    }
  }, [m.id, address, looks])
  return [id, () => setLooks((n) => n + 1)]
}

/** The chips of a machine opened to several people. */
export function ServerChips({ m }: { m: MachineInfo }) {
  if (m.transport.kind !== 'ssh' || !m.transport.server) return null
  return (
    <Chip tone="accent" icon={<People />}>
      多人服务器
    </Chip>
  )
}

/** Where people reach the server on machine `m`, and its actions: 更新服务器 and 邀请, or 开放给多人使用 on another. */
export function MachineServer({ m }: { m: MachineInfo }) {
  const [opening, setOpening] = useState(false)
  const [updating, setUpdating] = useState<'running' | 'failed' | null>(null)
  const [steps, reset] = useSteps(m.id)
  const [signedIn, lookAgain] = useSignedIn(m)
  const [owner, setOwner] = useState<SignIn | null>(null)
  if (m.transport.kind !== 'ssh') return null
  const { server } = m.transport
  if (opening || !server)
    return opening ? (
      <OpenToPeople m={m} steps={steps} reset={reset} onClose={() => setOpening(false)} />
    ) : (
      <div className="engine-actions">
        <IconButton label="开放给多人使用" onClick={() => setOpening(true)}>
          <People />
        </IconButton>
      </div>
    )
  if (owner)
    return (
      <Opened
        {...owner}
        onClose={() => {
          setOwner(null)
          lookAgain()
        }}
      />
    )
  const manage = servers
  const signIn = (manage: Servers) =>
    void api.machineOwnerInvite(m.id).then(async (opened) => {
      setOwner({ opened, signedIn: null, error: null })
      await redeem(manage, opened).then(
        (id) => setOwner({ opened, signedIn: id, error: null }),
        (error: unknown) => setOwner({ opened, signedIn: null, error: act.wordsOf(error) }),
      )
    }, act.failed)
  const update = () => {
    reset()
    setUpdating('running')
    api.machineServerUpdate(m.id).then(
      () => setUpdating(null),
      (error: unknown) => {
        setUpdating('failed')
        act.failed(error)
      },
    )
  }
  return (
    <span className="machine-part">
      <span className="machine-label">多人使用</span>
      {server.address && (
        <Stat label="地址" code>
          {server.address}
        </Stat>
      )}
      {updating && <Progress steps={steps} order={['bundle', 'update']} />}
      <span className="engine-actions">
        <IconButton label="更新服务器" disabled={updating === 'running'} onClick={update}>
          <Download />
        </IconButton>
        {manage ? (
          signedIn === null ? (
            <IconButton label="用所有者邀请登录" onClick={() => signIn(manage)}>
              <Import />
            </IconButton>
          ) : (
            <IconButton label="邀请" disabled={!signedIn} onClick={() => signedIn && void manage.choose(signedIn).catch(act.failed)}>
              <People />
            </IconButton>
          )
        ) : (
          <Unavailable look="icon-button" label="邀请" why="浏览器无法登录这台服务器">
            <People />
          </Unavailable>
        )}
      </span>
    </span>
  )
}

/** The form that opens machine `m` to several people, then what came of it. */
function OpenToPeople({
  m,
  steps,
  reset,
  onClose,
}: {
  m: MachineInfo
  steps: ReturnType<typeof useSteps>[0]
  reset(): void
  onClose(): void
}) {
  const [port, setPort] = useState(PORT)
  const [mode, setMode] = useState<ServerTls['mode']>('self-signed')
  const [publicUrl, setPublicUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Worded | null>(null)
  const [opened, setOpened] = useState<ServerOpened | null>(null)
  const [signedIn, setSignedIn] = useState<string | null>(null)
  // A billed machine's server shuts it down by its billing as it is now, which cannot change after: the person says so first.
  const [accepted, setAccepted] = useState(!m.billed)
  const tls: ServerTls | null =
    mode !== 'platform' ? { mode } : /^https:\/\/\S+$/.test(publicUrl.trim()) ? { mode, publicUrl: publicUrl.trim() } : null
  const why = !tls ? '填写以 https:// 开头的平台地址后才能开放。' : !accepted ? '确认计费设置后才能开放。' : null
  const open = (tls: ServerTls) => {
    reset()
    setBusy(true)
    setError(null)
    api
      .machineServe(m.id, { port, tls })
      .then(async (answer) => {
        setOpened(answer)
        if (servers) setSignedIn(await redeem(servers, answer))
      })
      .catch((e: unknown) => setError(act.wordsOf(e)))
      .finally(() => setBusy(false))
  }
  if (opened) return <Opened opened={opened} signedIn={signedIn} error={error} onClose={onClose} />
  return (
    <div className="add-keys">
      <span className="machine-label">开放给多人使用</span>
      <label className="add-input">
        <span className="add-field-label">端口</span>
        <PortInput value={port} label="端口" onChange={setPort} />
      </label>
      <Choice value={mode} options={TLS} onChange={(v) => setMode(v as ServerTls['mode'])} />
      {mode === 'platform' && (
        <label className="add-input">
          <span className="add-field-label">平台 HTTPS 地址</span>
          <span className="add-input-box">
            <Globe />
            <input
              className="ui-mono"
              value={publicUrl}
              placeholder="https://"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              onChange={(e) => setPublicUrl(e.target.value)}
            />
          </span>
        </label>
      )}
      <p className="quiet">
        {mode === 'self-signed'
          ? `别人从 ${m.transport.kind === 'ssh' ? m.transport.host : ''}:${port} 访问，这个端口要能从外网连上。`
          : mode === 'platform'
            ? `平台把这个 HTTPS 地址转到机器的 ${port} 端口。`
            : '只有能用 SSH 登录这台机器的人能访问。'}
        {!m.billed && '这台机器不计费：服务器不会让它关机。'}
      </p>
      {m.billed && (
        <div className="machine-lock">
          <p>
            {m.idleShutdown
              ? '服务器按现在的花费上限和空闲关机设置自动关机。开放后，这些设置不能再改。'
              : '服务器到花费上限时自动关机。开放后，计费设置不能再改。'}
          </p>
          <label className="add-confirm">
            <Switch checked={accepted} label="开放后不再更改计费设置" disabled={busy} onChange={setAccepted} />
            开放后不再更改计费设置
          </label>
        </div>
      )}
      {(busy || error) && <Progress steps={steps} order={['bundle', 'start']} />}
      <Problem why={error} />
      <div className="add-actions">
        <button className="pill" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button className="pill primary" disabled={busy || !!why} onClick={() => tls && open(tls)}>
          {error ? '重试' : '开放'}
        </button>
      </div>
      {why && <p className="quiet">{why}</p>}
    </div>
  )
}

/** The owner's invite of a server, whether this desktop signed in with it, and why not. */
interface SignIn {
  opened: ServerOpened
  signedIn: string | null
  error: Worded | null
}

/**
 * What came of signing this desktop in as a server's owner, on opening the machine or after: where people reach it, and
 * the owner's invite while it did not, to add it by hand in 「服务器」.
 */
function Opened({ opened, signedIn, error, onClose }: SignIn & { onClose(): void }) {
  return (
    <div className="add-keys">
      <span className="machine-tip" data-tip="以所有者身份">
        <Status tone={signedIn ? 'ok' : 'warn'}>{signedIn ? '已登录' : '未登录'}</Status>
      </span>
      <span className="engine-chips">
        {opened.address && (
          <Stat label="地址" code>
            {opened.address}
          </Stat>
        )}
        {opened.fingerprint && (
          <Stat label="桌面应用指纹" code>
            {opened.fingerprint}
          </Stat>
        )}
      </span>
      <Problem why={error} />
      {!signedIn && (
        <span className="machine-invite">
          <Stat label="所有者的邀请" code>
            <pre className="ui-mono">{opened.invite}</pre>
          </Stat>
          <IconButton
            label="复制邀请"
            small
            onClick={() => void navigator.clipboard.writeText(opened.invite).then(() => toast('已复制邀请'), act.failed)}
          >
            <Copy />
          </IconButton>
        </span>
      )}
      <div className="add-actions">
        <button className="pill" onClick={onClose}>
          完成
        </button>
        {signedIn && servers && (
          <button className="pill primary" onClick={() => void servers?.choose(signedIn).catch(act.failed)}>
            邀请成员
          </button>
        )}
      </div>
    </div>
  )
}
