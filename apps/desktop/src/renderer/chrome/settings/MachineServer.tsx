/**
 * 开放给多人使用 on a machine card: opening a machine added over SSH to several people (`machineServe`), signing this
 * desktop in to the server as its owner, and then, on the server, 更新服务器 (`machineServerUpdate`) and 邀请, which
 * moves the window to the server, where 成员 is. The kernel tells each step on the channel `machineServe`.
 */
import { useEffect, useState } from 'react'
import type { MachineInfo, MachineServeStep, ServerOpened, ServerTls } from '@picreation/kernel/shared/calls/machines'
import type { Servers } from '../../../shared/shell'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Download, Globe, IconButton, People } from '../../icons'
import { servers } from '../../shell'
import { Chip, Stat, Status, Unavailable, type Tone } from '../../ui/labels'
import { SegmentedProgress } from '../../ui/meters'
import { Problem } from './Machines'
import { PortInput } from './primitives'

/** The port a server listens on unless the person picks another. */
const PORT = 47610

const TLS: { value: ServerTls['mode']; label: string }[] = [
  { value: 'self-signed', label: '自签名证书' },
  { value: 'platform', label: '平台提供 HTTPS' },
  { value: 'ssh', label: '只通过 SSH' },
]

const NAMES: Record<MachineServeStep['step'], string> = { bundle: '获取服务器', start: '启动', update: '更新' }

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
      ? '服务器出示的证书和邀请里的指纹不一致，没有登录'
      : '邀请里没有证书指纹，没有登录；请在「服务器」里用下面的邀请添加',
  )
}

/** The server id here of the one on machine `m`, which this desktop signed in to as its owner. */
async function serverOn(manage: Servers, m: MachineInfo): Promise<string | undefined> {
  if (m.transport.kind !== 'ssh') return undefined
  const { host, port, user, server } = m.transport
  const { servers: list } = await manage.list()
  return list.find((s) => (s.ssh ? s.ssh.host === host && s.ssh.port === port && s.ssh.user === user : s.url === server?.address))?.id
}

/** What 邀请 does: moves the window to the server on machine `m`, where 成员 makes invites. */
function invite(m: MachineInfo): void {
  if (!servers) return
  const manage = servers
  void serverOn(manage, m)
    .then((id) => {
      if (!id) throw new Error('这台电脑没有以所有者身份登录这台服务器，请在「服务器」里用所有者的邀请添加')
      return manage.choose(id)
    })
    .catch(act.failed)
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
        <Stat label="地址" mono>
          {server.address}
        </Stat>
      )}
      {updating && <Progress steps={steps} order={['bundle', 'update']} />}
      <span className="engine-actions">
        <IconButton label="更新服务器" disabled={updating === 'running'} onClick={update}>
          <Download />
        </IconButton>
        {servers ? (
          <IconButton label="邀请" onClick={() => invite(m)}>
            <People />
          </IconButton>
        ) : (
          <Unavailable look="icon-button" label="邀请">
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
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<ServerOpened | null>(null)
  const [signedIn, setSignedIn] = useState<string | null>(null)
  const tls: ServerTls | null =
    mode !== 'platform' ? { mode } : /^https:\/\/\S+$/.test(publicUrl.trim()) ? { mode, publicUrl: publicUrl.trim() } : null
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
      .catch((e: unknown) => setError(act.reason(e)))
      .finally(() => setBusy(false))
  }
  if (opened)
    return (
      <div className="add-keys">
        <Status tone={signedIn ? 'ok' : 'warn'}>{signedIn ? '已开放，这台电脑已作为所有者登录' : '已开放'}</Status>
        <span className="engine-chips">
          {opened.address && (
            <Stat label="地址" mono>
              {opened.address}
            </Stat>
          )}
          {opened.fingerprint && (
            <Stat label="证书指纹" mono>
              {opened.fingerprint}
            </Stat>
          )}
        </span>
        <Problem text={error} />
        {!signedIn && (
          <Stat label="所有者的邀请" mono>
            <pre className="ui-mono">{opened.invite}</pre>
          </Stat>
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
          <span className="add-field-label">平台给的 HTTPS 地址</span>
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
        {!m.billed
          ? '这台机器不计费：服务器不会让它关机。'
          : m.idleShutdown
            ? '这台机器计费：服务器按现在的上限和空闲时间自己关机，这台电脑关着也一样；开放后不能再改。'
            : '这台机器计费：服务器到上限时自己关机，空闲时不关，这台电脑关着也一样；开放后不能再改。'}
      </p>
      {(busy || error) && <Progress steps={steps} order={['bundle', 'start']} />}
      <Problem text={error} />
      <div className="add-actions">
        <button className="pill" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button className="pill primary" disabled={busy || !tls} onClick={() => tls && open(tls)}>
          {error ? '重试' : '开放'}
        </button>
      </div>
    </div>
  )
}
