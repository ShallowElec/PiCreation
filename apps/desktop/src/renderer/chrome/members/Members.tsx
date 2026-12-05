/**
 * 成员, the server's owner's: everyone on the server with whether they are online, their devices, their GPU time this
 * month and, at a rate, what it comes to, their jobs waiting and what their folder holds; inviting someone, and inviting
 * a member again. Who they are comes from the gateway (`members.list`); their time and jobs from the worker, through the
 * project's kernel (`onWorker`), and stay out when it cannot be reached.
 */
import { useEffect, useState, type CSSProperties } from 'react'
import type { Cost } from '@picreation/plugin-api'
import { OWNER, type QueuedJob, type UsageTotal } from '@picreation/kernel/shared/calls/worker'
import type { InviteInfo, MemberInfo } from '@picreation/kernel/shared/gateway'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { reason } from '../../actions/commands'
import { gateway, onGateway, onGatewayOpen } from '../../gateway'
import { Again, IconButton } from '../../icons'
import { isEnter } from '../../keys'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip, CountBadge, Stat, StatusDot } from '../../ui/labels'
import { bytes, Foot, Group, Row, timeLeft } from '../settings/primitives'
import { PairCode } from '../settings/Remote'
import { onWorker } from './worker'

/** What the worker says of everyone's use of it: this month's GPU time, the jobs waiting, and its rate. */
interface WorkerUse {
  usage: UsageTotal[]
  queue: QueuedJob[]
  rate: Cost | null
}

/** A person's colour, the same on every page, from their account. */
const hueOf = (id: string) => Number.parseInt(id.slice(0, 4), 16) % 360 || 0

/** The worker's accounts that are person `m`'s: their own, and for the owner the worker's admin, their desktop's. */
const accountsOf = (m: MemberInfo) => (m.role === 'owner' ? [m.id, OWNER.id] : [m.id])

const gpuTime = (seconds: number) => (seconds < 60 ? '不到 1 分' : timeLeft(seconds))

export function Members({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.server?.name ?? '')
  const [members, setMembers] = useState<MemberInfo[] | null>(null)
  const [use, setUse] = useState<WorkerUse | string | null>(null)
  const [invite, setInvite] = useState<{ name: string; made: InviteInfo } | null>(null)
  useEffect(() => {
    const read = () => void gateway['members.list']().then(setMembers, act.failed)
    const stops = [onGateway('members', setMembers), onGatewayOpen(read)]
    read()
    const now = new Date()
    const since = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
    Promise.all([onWorker('usage', { since }), onWorker('jobsList'), onWorker('workerHello')]).then(
      ([usage, list, hello]) => setUse({ usage, queue: list.queue ?? [], rate: hello.rate }),
      (error: unknown) => setUse(reason(error)),
    )
    return () => stops.forEach((stop) => stop())
  }, [])
  if (!members) return null
  const reinvite = (m: MemberInfo) => void gateway['members.reinvite'](m.id).then((made) => setInvite({ name: m.name, made }), act.failed)
  return (
    <>
      <Group title="成员">
        <ul className="library">
          {members.map((m) => (
            <li key={m.id} className="library-item">
              <span className="member-dot" style={{ '--hue': hueOf(m.id) } as CSSProperties} aria-hidden="true">
                {[...m.name][0]}
              </span>
              <div className="library-text">
                <span className="library-name">
                  {m.name}
                  <Chip tone={m.role === 'owner' ? 'accent' : 'neutral'}>{m.role === 'owner' ? '所有者' : '成员'}</Chip>
                  <StatusDot tone={m.online ? 'ok' : 'neutral'} label={m.online ? '在线' : '离线'} />
                  {m.disabled && <Chip tone="warn">已停用</Chip>}
                  {m.invited && <Chip tone="info">邀请未接受</Chip>}
                </span>
                <span className="library-facts">
                  <Stat label="设备">
                    <CountBadge count={m.devices.length} />
                  </Stat>
                  {typeof use === 'object' && use && <Usage m={m} use={use} />}
                  {m.disk !== undefined && (
                    <Stat label="占用空间" mono>
                      {bytes(m.disk)}
                    </Stat>
                  )}
                </span>
              </div>
              {m.role === 'member' && (
                <IconButton label="重新邀请：旧的邀请随即失效" small onClick={() => reinvite(m)}>
                  <Again />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      </Group>
      <Foot text="服务器的所有者能看到服务器上的所有文件。">{null}</Foot>
      {typeof use === 'string' && (
        <Foot text={`没有显卡时长和排队任务：${use}`} bad>
          {null}
        </Foot>
      )}
      <Invite server={server} shown={invite} onMade={setInvite} />
    </>
  )
}

/** Person `m`'s GPU time this month, what it comes to at the rate, and their jobs waiting. */
function Usage({ m, use }: { m: MemberInfo; use: WorkerUse }) {
  const theirs = accountsOf(m)
  const seconds = use.usage.filter((u) => theirs.includes(u.account)).reduce((sum, u) => sum + u.gpuSeconds, 0)
  const waiting = use.queue.filter((job) => theirs.includes(job.account.id) && job.state === 'queued').length
  return (
    <>
      <Stat label="本月显卡时长" mono>
        {gpuTime(seconds)}
      </Stat>
      {use.rate && (
        <Stat label="本月费用" mono>
          {money({ amount: (seconds * use.rate.amount) / 3600, currency: use.rate.currency })}
        </Stat>
      )}
      <Stat label="排队任务" mono>
        {waiting}
      </Stat>
    </>
  )
}

/**
 * 邀请成员: a name makes the member and their invite, whose link, code and the certificate's fingerprint show once,
 * with 复制邀请 for sending them all in one message.
 */
function Invite({
  server,
  shown,
  onMade,
}: {
  server: string
  shown: { name: string; made: InviteInfo } | null
  onMade(invite: { name: string; made: InviteInfo }): void
}) {
  const [name, setName] = useState('')
  const [spki, setSpki] = useState<string | null>(null)
  useEffect(() => {
    void fetch('../../hello')
      .then((res) => res.json() as Promise<{ fingerprints?: { spki: string } }>)
      .then((hello) => setSpki(hello.fingerprints?.spki ?? null), act.failed)
  }, [])
  const make = () => {
    const given = name.trim()
    if (!given) return
    void gateway['members.invite'](given).then(({ invite }) => {
      setName('')
      onMade({ name: given, made: invite })
    }, act.failed)
  }
  const link = shown && new URL(shown.made.path, shown.made.origin ?? location.origin).href
  const text =
    shown &&
    [
      `PiCreation 服务器「${server}」给 ${shown.name} 的邀请，${timeLeft((shown.made.expiresAt - Date.now()) / 1000)}内有效，只能用一次：`,
      `链接  ${link}`,
      `验证码  ${shown.made.code}`,
      ...(spki ? [`证书指纹  ${spki}`] : []),
    ].join('\n')
  const copy = () => text && void navigator.clipboard.writeText(text).then(() => toast('已复制邀请'), act.failed)
  return (
    <Group title="邀请成员">
      <Row label="名字" note="成员用邀请里的链接和验证码登录，之后可以在自己的设备上添加其他设备。">
        <span className="links">
          <input
            className="pref-input"
            aria-label="成员的名字"
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => isEnter(e) && make()}
          />
          <button className="link" disabled={!name.trim()} onClick={make}>
            邀请
          </button>
        </span>
      </Row>
      {shown && link && (
        <Row
          label={`给 ${shown.name} 的邀请`}
          note="只显示这一次，只能使用一次。"
          detail={
            <span className="library-facts">
              <Stat label="链接" mono>
                {link}
              </Stat>
              <Stat label="验证码">
                <PairCode code={shown.made.code} label="验证码" />
              </Stat>
              {spki && (
                <Stat label="证书指纹" mono>
                  {spki}
                </Stat>
              )}
            </span>
          }
        >
          <button className="link" onClick={copy}>
            复制邀请
          </button>
        </Row>
      )}
    </Group>
  )
}
