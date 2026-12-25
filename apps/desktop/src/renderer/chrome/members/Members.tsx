/**
 * 成员, the server's owner's: everyone on the server with whether they are online, their devices, their GPU time this
 * month and, at a rate, what it comes to, their jobs waiting, what their folder holds and their agent tokens, each of
 * which the owner may revoke; inviting someone, inviting a member again, disabling one, and deleting one into the
 * archive, from where they come back or go for good; and the downloads and dropped workflows members asked for
 * (`Requests`). Who they are comes from the gateway (`members.list`); their time and jobs from the worker, through the
 * project's kernel (`onWorker`), and stay out when it cannot be reached.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Cost } from '@picreation/plugin-api'
import { OWNER, type QueuedJob, type UsageTotal } from '@picreation/kernel/shared/calls/worker'
import type { InviteInfo, MemberInfo } from '@picreation/kernel/shared/gateway'
import { money } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { SERVER_RAISE_VERSION } from '../../../shared/shell'
import * as act from '../../actions'
import { gateway, onGateway, onGatewayOpen, selfSigned } from '../../gateway'
import { Again, IconButton, Off, Play, Trash, Undo } from '../../icons'
import { isEnter } from '../../keys'
import { serverShell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip, Stat, StatusDot } from '../../ui/labels'
import { listedToken, type ListedToken } from '../settings/agentTokens'
import { TokenList } from '../settings/ExternalAgents'
import { bytes, Foot, Group, Row, timeLeft } from '../settings/primitives'
import { PairCode } from '../settings/Remote'
import { Requests } from './Requests'
import { onWorker, pointedRow } from './worker'

/** What the worker says of everyone's use of it: this month's GPU time, the jobs waiting, and its rate. */
interface WorkerUse {
  usage: UsageTotal[]
  queue: QueuedJob[]
  rate: Cost | null
}

/**
 * The desktop app's shell where it invites, after a dialog of the system's: only an invite made so lets the member's own
 * desktop app do more than a browser (`UNMARKED`).
 */
const asksItself = () => (serverShell && serverShell.version >= SERVER_RAISE_VERSION ? serverShell : undefined)

/** A person's colour, the same on every page, from their account. */
const hueOf = (id: string) => Number.parseInt(id.slice(0, 4), 16) % 360 || 0

/** The worker's accounts that are person `m`'s: their own, and for the owner the worker's admin, their desktop's. */
const accountsOf = (m: MemberInfo) => (m.role === 'owner' ? [m.id, OWNER.id] : [m.id])

/** An invite just made, shown this once, and the member it signs in. */
interface ShownInvite {
  id: string
  name: string
  made: InviteInfo
  /** The list of members has shown them invited since. */
  listed?: boolean
}

/** GPU time in words: none is 0 分, a few seconds 不到 1 分, as a month's total is read in minutes. */
export const gpuTime = (seconds: number) => (seconds <= 0 ? '0 分' : seconds < 60 ? '不到 1 分' : timeLeft(seconds))

export function Members({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.server?.name ?? '')
  const requested = useStore(store, (s) => s.place.row)
  const form = useStore(store, (s) => s.place.form)
  const member = form?.kind === 'reinvite' ? form.member : undefined
  const [members, setMembers] = useState<MemberInfo[] | { failed: Worded } | null>(null)
  const [use, setUse] = useState<WorkerUse | { failed: Worded } | null>(null)
  const [invite, setInvite] = useState<ShownInvite | null>(null)
  const read = useCallback(
    () => void gateway['members.list']().then(setMembers, (error: unknown) => setMembers({ failed: act.wordsOf(error) })),
    [],
  )
  // Redeemed, on whatever device, the invite opens nothing more, and its link and code go. Only once the list has
  // shown the member invited: the list read before the invite, or before a member was invited again, says otherwise.
  useEffect(() => {
    if (!invite || !Array.isArray(members)) return
    const invited = members.some((m) => m.id === invite.id && m.invited !== undefined)
    if (invited && !invite.listed) setInvite({ ...invite, listed: true })
    else if (!invited && invite.listed) setInvite(null)
  }, [invite, members])
  useEffect(() => {
    const stops = [onGateway('members', setMembers), onGatewayOpen(read)]
    read()
    const now = new Date()
    const since = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
    Promise.all([onWorker('usage', { since }), onWorker('jobsList'), onWorker('workerHello')]).then(
      ([usage, list, hello]) => setUse({ usage, queue: list.queue ?? [], rate: hello.rate }),
      (error: unknown) => setUse({ failed: act.wordsOf(error) }),
    )
    return () => stops.forEach((stop) => stop())
  }, [read])
  if (members === null) return <p className="settings-text">正在读取成员…</p>
  if ('failed' in members)
    return (
      <Foot text={`无法读取成员：${members.failed.message}`} detail={members.failed.detail} bad>
        <button className="link" onClick={read}>
          重试
        </button>
      </Foot>
    )
  const reinvite = (m: MemberInfo) =>
    void (asksItself() ?? { reinvite: gateway['members.reinvite'] })
      .reinvite(m.id)
      .then((made) => made && setInvite({ id: m.id, name: m.name, made }), act.failed)
  const archived = members.filter((m) => m.archived)
  return (
    <>
      <Group title="成员">
        {member !== undefined && !members.some((m) => m.id === member && !m.archived) && (
          <p className="settings-text">要重新邀请的成员已不在列表中。</p>
        )}
        <ul className="library">
          {members
            .filter((m) => !m.archived)
            .map((m) => (
              <li key={m.id} className="library-item" {...(m.id === member && pointedRow)}>
                <span className="member-dot" style={{ '--hue': hueOf(m.id) } as CSSProperties} aria-hidden="true">
                  {[...m.name][0]}
                </span>
                <div className="library-text">
                  <span className="library-name">
                    {m.name}
                    <Chip tone={m.role === 'owner' ? 'accent' : 'neutral'}>{m.role === 'owner' ? '所有者' : '成员'}</Chip>
                    <StatusDot tone={m.online ? 'ok' : 'neutral'} label={m.online ? '在线' : '离线'} />
                    {m.disabled && <Chip tone="warn">已停用</Chip>}
                    {m.invited && <Chip tone="info">待接受</Chip>}
                  </span>
                  <span className="library-facts">
                    <Stat label="设备">{m.devices.length}</Stat>
                    {use && !('failed' in use) && <Usage m={m} use={use} />}
                    {m.disk !== undefined && (
                      <Stat label="占用空间" mono>
                        {bytes(m.disk)}
                      </Stat>
                    )}
                  </span>
                  <MemberTokens m={m} />
                </div>
                {m.role === 'member' && <MemberActions m={m} onReinvite={() => reinvite(m)} />}
              </li>
            ))}
        </ul>
      </Group>
      <Foot text="服务器的所有者能看到服务器上的所有文件。">{null}</Foot>
      {archived.length > 0 && <Archived members={archived} onReinvite={reinvite} />}
      <Requests requested={requested} />
      {use && 'failed' in use && (
        <Foot text={`无法读取显卡时长和排队任务：${use.failed.message}`} detail={use.failed.detail} bad>
          {null}
        </Foot>
      )}
      <Invite store={store} server={server} shown={invite} onMade={setInvite} />
    </>
  )
}

/**
 * What the owner does to member `m`: invite them again, disable or enable them, and delete them. Each of the three that
 * takes something away asks first, in the row, saying what goes: deleting lists the projects of theirs others lose with
 * them, as a deleted person's projects are no one's to open.
 */
function MemberActions({ m, onReinvite }: { m: MemberInfo; onReinvite(): void }) {
  const [asking, setAsking] = useState<{ text: string; action: string; yes(): Promise<unknown> } | null>(null)
  const deleting = () =>
    void gateway['members.deletePreview'](m.id).then(
      (losing) =>
        setAsking({
          text: losing.length
            ? `删除后，${losing.map((p) => `${p.members.map((x) => x.name).join('、')} 不能再打开「${p.name}」`).join('；')}。`
            : `删除后，${m.name} 的文件夹移到归档，可以恢复。`,
          action: '确认删除',
          yes: () => gateway['members.delete'](m.id),
        }),
      act.failed,
    )
  if (asking)
    return (
      <span className="links">
        <span className="quiet-inline">{asking.text}</span>
        <button className="link bad" onClick={() => void asking.yes().then(() => setAsking(null), act.failed)}>
          {asking.action}
        </button>
        <button className="link quiet-link" onClick={() => setAsking(null)}>
          取消
        </button>
      </span>
    )
  return (
    <span className="links">
      <IconButton
        label="重新邀请"
        small
        onClick={() =>
          asksItself()
            ? onReinvite()
            : setAsking({
                text: `${m.name} 之前的邀请随即失效。`,
                action: '重新邀请',
                yes: async () => onReinvite(),
              })
        }
      >
        <Again />
      </IconButton>
      {m.disabled ? (
        <IconButton label="启用：之后用新的邀请登录" small onClick={() => void gateway['members.enable'](m.id).catch(act.failed)}>
          <Play playing={false} />
        </IconButton>
      ) : (
        <IconButton
          label="停用"
          small
          onClick={() =>
            setAsking({
              text: `停用后，${m.name} 的设备全部退出，排队的任务被取消，文件保留。`,
              action: '停用',
              yes: () => gateway['members.disable'](m.id),
            })
          }
        >
          <Off />
        </IconButton>
      )}
      <IconButton label="删除：停用，并把文件夹移到归档" small onClick={deleting}>
        <Trash />
      </IconButton>
    </span>
  )
}

/**
 * Person `m`'s agent tokens, each with what it may do, when it was last used and 撤销; none shows nothing. They follow
 * the gateway's news of them, a token made, revoked (disabling revokes them all) or used anywhere.
 */
function MemberTokens({ m }: { m: MemberInfo }) {
  const [tokens, setTokens] = useState<ListedToken[]>([])
  const read = useCallback(() => void gateway['agentTokens.list'](m.id).then((all) => setTokens(all.map(listedToken)), act.failed), [m.id])
  useEffect(() => {
    // What the stream told while it was down is lost, so the list is read again when it is back.
    const stops = [
      onGateway('agentTokens', (news) => news.account === m.id && setTokens(news.tokens.map(listedToken))),
      onGatewayOpen(read),
    ]
    read()
    return () => stops.forEach((stop) => stop())
  }, [m.id, read])
  if (tokens.length === 0) return null
  return (
    <div className="member-tokens">
      <small>Agent 访问令牌</small>
      <TokenList tokens={tokens} role={m.role} revoke={(id) => void gateway['agentTokens.revoke'](id).then(read, act.failed)} />
    </div>
  )
}

/**
 * 已归档: the members the owner deleted, whose folders wait in the archive to be restored or deleted for good. One
 * restored signs in again only with a new invite, which the notice of it offers.
 */
function Archived({ members, onReinvite }: { members: MemberInfo[]; onReinvite(m: MemberInfo): void }) {
  const restore = (m: MemberInfo) =>
    void gateway['members.restore'](m.id).then(
      () => toast(`已恢复「${m.name}」，需重新邀请`, 8000, { label: '重新邀请', run: () => onReinvite(m) }),
      act.failed,
    )
  const [purging, setPurging] = useState<string | null>(null)
  return (
    <Group title="已归档">
      <ul className="library">
        {members.map((m) => (
          <li key={m.id} className="library-item">
            <div className="library-text">
              <span className="library-name">{m.name}</span>
              {m.archived && (
                <span className="library-facts">
                  <Stat label="归档于">{new Date(m.archived.at).toLocaleDateString('zh-CN')}</Stat>
                  <Stat label="文件夹" code>
                    archive/{m.archived.folder}
                  </Stat>
                </span>
              )}
            </div>
            {purging === m.id ? (
              <span className="links">
                <button className="link bad" onClick={() => void gateway['members.purge'](m.id).then(() => setPurging(null), act.failed)}>
                  确认彻底删除
                </button>
                <button className="link quiet-link" onClick={() => setPurging(null)}>
                  取消
                </button>
              </span>
            ) : (
              <span className="links">
                <IconButton label="恢复：之后用新邀请登录" small onClick={() => restore(m)}>
                  <Undo />
                </IconButton>
                <IconButton label="彻底删除：删除归档的文件夹，不能恢复" small onClick={() => setPurging(m.id)}>
                  <Trash />
                </IconButton>
              </span>
            )}
          </li>
        ))}
      </ul>
    </Group>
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
        <Stat label="本月花费" mono>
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
 * What a member's browser does with the server's own certificate, which no authority vouches for, said so the owner can
 * pass it on as it is: the warning it shows, and the fingerprint to compare before going on.
 */
const CERTIFICATE_WARNING = '浏览器会提示连接不安全：核对浏览器 SHA-256 指纹一致后再继续。'

/**
 * 邀请成员: a name makes the member and their invite, whose link, code and the certificate's fingerprints show once,
 * with 复制邀请 for sending them all in one message.
 */
function Invite({
  store,
  server,
  shown,
  onMade,
}: {
  store: Store
  server: string
  shown: ShownInvite | null
  onMade(invite: ShownInvite): void
}) {
  const [name, setName] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const draft = useStore(store, (s) => s.place.form)
  useEffect(() => {
    if (draft?.kind !== 'invite') return
    const { form, ...place } = store.state.place
    if (form !== draft) return
    store.set({ place })
    setName(draft.name)
    input.current?.scrollIntoView({ block: 'nearest' })
  }, [draft, store])
  const [fingerprints, setFingerprints] = useState<{ spki: string; certificate: string } | null>(null)
  // A new invite shows at the page's end, which may be below what the person was looking at, as 重新邀请 is.
  const made = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (shown) made.current?.scrollIntoView({ block: 'nearest' })
  }, [shown])
  useEffect(() => void selfSigned().then(setFingerprints, act.failed), [])
  const make = () => {
    const given = name.trim()
    if (!given) return
    void (asksItself() ?? { invite: gateway['members.invite'] }).invite(given).then((invited) => {
      if (!invited) return
      setName('')
      onMade({ id: invited.member.id, name: given, made: invited.invite })
    }, act.failed)
  }
  const link = shown && new URL(shown.made.path, shown.made.origin ?? location.origin).href
  const text =
    shown &&
    [
      `PiCreation 服务器「${server}」给 ${shown.name} 的邀请，${timeLeft((shown.made.expiresAt - Date.now()) / 1000)}内有效，只能用一次：`,
      `链接  ${link}`,
      `邀请码  ${shown.made.code}`,
      ...(fingerprints
        ? [CERTIFICATE_WARNING, `桌面应用指纹  ${fingerprints.spki}`, `浏览器 SHA-256 指纹  ${fingerprints.certificate}`]
        : []),
    ].join('\n')
  const copy = () => text && void navigator.clipboard.writeText(text).then(() => toast('已复制邀请'), act.failed)
  return (
    <Group title="邀请成员">
      <Row label="名字" note="成员用邀请里的链接和邀请码登录，之后可以在自己的设备上添加其他设备。">
        <span className="links">
          <input
            className="pref-input"
            ref={input}
            aria-label="成员的名字"
            placeholder="如 小红"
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
          note={`只显示这一次，只能使用一次。${fingerprints ? CERTIFICATE_WARNING : ''}`}
          detail={
            <span className="library-facts" ref={made}>
              <Stat label="链接" code>
                {link}
              </Stat>
              <Stat label="邀请码">
                <PairCode code={shown.made.code} label="邀请码" />
              </Stat>
              {fingerprints && (
                <>
                  <Stat label="桌面应用指纹" code>
                    {fingerprints.spki}
                  </Stat>
                  <Stat label="浏览器 SHA-256 指纹" code>
                    {fingerprints.certificate}
                  </Stat>
                </>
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
