import type {
  PeerDraft,
  PeerIdentityReview,
  PeerItem,
  PeerPermission,
  PeerRoom,
  PeerSettings,
  PeerUpdate,
} from '@picreation/kernel/shared/calls/collaboration'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../bridge'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { toast } from '../toast'
import { Card, Status } from '../ui/labels'
import { openPeerLink } from './link'
import { PeerCut } from './PeerCut'
import { PeerMedia } from './PeerMedia'

type Connection = 'connecting' | 'direct' | 'relay' | 'paused'
type ReviewKind = 'service' | 'invite'
const genericError = '协作出错，请重试'
const errorMessage = (reason: unknown) => (reason instanceof KernelError && reason.code !== 'internal' ? reason.message : genericError)
const copyText = (text: string, label: string) =>
  void navigator.clipboard.writeText(text).then(
    () => toast(`已复制${label}`),
    () => toast('复制失败'),
  )

interface Review {
  kind: ReviewKind
  identity: PeerIdentityReview
  checked?: PeerIdentityReview
}

interface HostedMember {
  room: PeerRoom
  connection: Connection
}

interface Collaboration {
  enabled: boolean
  room: PeerRoom | null
  update: PeerUpdate | null
  pendingDraft: PeerDraft | null
  rejoiningWithDraft: boolean
  connection: Connection | null
  error: string | null
  open(mode: 'join' | 'room'): void
  close(): void
  host(permission: PeerPermission): Promise<void>
  approve(id: string, request: string): Promise<void>
  approving?: string
  draft(key: string, value: string): Promise<void>
  submit(overwrite: boolean, revision?: number): Promise<void>
  flushDraft(): Promise<boolean>
  discard(): Promise<void>
  inspect(kind: ReviewKind, value: string): Promise<void>
  check(): Promise<void>
  accept(): Promise<void>
  leave(): Promise<void>
  restart(): Promise<void>
  review: Review | null
  busy: boolean
  settings: PeerSettings | null
  enable(enabled: boolean): Promise<void>
  members: HostedMember[]
  addMember(permission: PeerPermission): Promise<void>
  endMember(room: string): Promise<void>
  endAll(): Promise<void>
}

const unavailable = () => undefined
const CollaborationContext = createContext<Collaboration>({
  enabled: false,
  room: null,
  update: null,
  pendingDraft: null,
  rejoiningWithDraft: false,
  connection: null,
  error: null,
  open: unavailable,
  close: unavailable,
  host: async () => undefined,
  approve: async () => undefined,
  draft: async () => undefined,
  submit: async () => undefined,
  flushDraft: async () => true,
  discard: async () => undefined,
  inspect: async () => undefined,
  check: async () => undefined,
  accept: async () => undefined,
  leave: async () => undefined,
  restart: async () => undefined,
  review: null,
  busy: false,
  settings: null,
  enable: async () => undefined,
  members: [],
  addMember: async () => undefined,
  endMember: async () => undefined,
  endAll: async () => undefined,
})

const useCollaboration = () => useContext(CollaborationContext)

/** One local peer link stays alive while the owner switches canvas, project home, and settings. */
export function CollaborationProvider({ store, children }: { store: Store; children: ReactNode }) {
  const documentId = useStore(store, (s) => s.documentId)
  const own = useStore(store, (s) => holds(s, 'own'))
  const [settings, setSettings] = useState<PeerSettings | null>(null)
  const [room, setRoom] = useState<PeerRoom | null>(null)
  const [update, setUpdate] = useState<PeerUpdate | null>(null)
  const [localDraft, setLocalDraft] = useState<PeerDraft | null>(null)
  const [rejoiningWithDraft, setRejoiningWithDraft] = useState(false)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [members, setMembers] = useState<HostedMember[]>([])
  const [review, setReview] = useState<Review | null>(null)
  const [busy, setBusy] = useState(false)
  const [approving, setApproving] = useState<string>()
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<'join' | 'room' | null>(null)
  const link = useRef<(() => void) | null>(null)
  const memberLinks = useRef(new Map<string, () => void>())
  const hostedRooms = useRef<HostedMember[]>([])
  const activeRoom = useRef<PeerRoom | null>(null)
  const draftRef = useRef<PeerDraft | null>(null)
  const draftWritesRef = useRef(Promise.resolve(true))

  useEffect(() => {
    hostedRooms.current = members
  }, [members])

  const stop = useCallback(() => {
    link.current?.()
    link.current = null
  }, [])

  const connect = useCallback(
    (next: PeerRoom) => {
      stop()
      activeRoom.current = next
      draftWritesRef.current = Promise.resolve(true)
      setRoom(next)
      setUpdate(null)
      draftRef.current = null
      setLocalDraft(null)
      setConnection('connecting')
      link.current = openPeerLink(
        api,
        next,
        (value, state) => {
          if (activeRoom.current?.room !== next.room) return
          activeRoom.current = value.state
          setRoom(value.state)
          if (value.document) setRejoiningWithDraft(false)
          const ours = draftRef.current
          // An absent draft after submission means the kernel has processed the owner's receipt (or a no-op).
          // Before submission a poll can predate the latest keystroke, so keep the editor's value.
          if (ours?.status === 'sent' && !value.draft) {
            draftRef.current = null
            setLocalDraft(null)
            setUpdate(value)
          } else if (ours) {
            const incoming = value.draft
            const status = incoming?.key === ours.key && incoming.status !== 'draft' ? incoming.status : ours.status
            const merged = { ...ours, status }
            draftRef.current = merged
            setLocalDraft(merged)
            setUpdate({ ...value, draft: merged })
          } else setUpdate(value)
          setConnection(state)
          if (value.state.owner)
            setMembers((members) =>
              members.map((member) => (member.room.room === next.room ? { room: value.state, connection: state } : member)),
            )
        },
        () => {
          if (activeRoom.current?.room !== next.room) return
          setConnection('paused')
        },
      )
    },
    [stop],
  )

  const addMember = async (permission: PeerPermission) => {
    setError(null)
    try {
      const next = await api.peerHost(permission)
      setMembers((members) => [...members, { room: next, connection: 'connecting' }])
      const stopMember = openPeerLink(
        api,
        next,
        (value, state) =>
          setMembers((members) =>
            members.map((member) => (member.room.room === next.room ? { room: value.state, connection: state } : member)),
          ),
        () =>
          setMembers((members) => members.map((member) => (member.room.room === next.room ? { ...member, connection: 'paused' } : member))),
      )
      memberLinks.current.set(next.room, stopMember)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const endMember = async (id: string) => {
    if (activeRoom.current?.room === id) return leave()
    setError(null)
    try {
      memberLinks.current.get(id)?.()
      memberLinks.current.delete(id)
      await api.peerLeave(id)
      setMembers((members) => members.filter((member) => member.room.room !== id))
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const endAll = async () => {
    const ids = [
      ...new Set(
        [activeRoom.current?.owner ? activeRoom.current.room : undefined, ...members.map((member) => member.room.room)].filter(
          (id): id is string => id !== undefined,
        ),
      ),
    ]
    await Promise.all(ids.map((id) => endMember(id)))
  }

  useEffect(() => {
    let live = true
    void api.peerSettings().then(
      (next) => live && setSettings(next),
      () => live && setError(genericError),
    )
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    const links = memberLinks.current
    return () => {
      const current = activeRoom.current
      stop()
      for (const close of links.values()) close()
      links.clear()
      for (const member of hostedRooms.current) void api.peerLeave(member.room.room).catch(() => undefined)
      if (current) void api.peerLeave(current.room).catch(() => undefined)
    }
  }, [stop])

  const previousDocument = useRef(documentId)
  useEffect(() => {
    if (previousDocument.current === documentId) return
    previousDocument.current = documentId
    const current = activeRoom.current
    stop()
    for (const close of memberLinks.current.values()) close()
    memberLinks.current.clear()
    for (const member of hostedRooms.current) void api.peerLeave(member.room.room).catch(() => undefined)
    setMembers([])
    if (current) void api.peerLeave(current.room).catch(() => undefined)
    activeRoom.current = null
    setRoom(null)
    setRejoiningWithDraft(false)
    setUpdate(null)
    draftRef.current = null
    setLocalDraft(null)
    setConnection(null)
    setOpen(null)
  }, [documentId, stop])

  const enabled = own && settings?.available === true && settings.enabled === true
  const show = (mode: 'join' | 'room') => {
    if (!enabled) return
    setError(null)
    setOpen(mode)
  }
  const close = () => {
    setError(null)
    setReview(null)
    setOpen(null)
  }
  const host = async (permission: PeerPermission) => {
    if (activeRoom.current?.owner) return addMember(permission)
    setError(null)
    setBusy(true)
    try {
      const next = await api.peerHost(permission)
      setRejoiningWithDraft(false)
      setMembers([{ room: next, connection: 'connecting' }])
      connect(next)
      setOpen('room')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }
  const inspect = async (kind: ReviewKind, value: string) => {
    setError(null)
    setReview(null)
    try {
      const identity = await api.peerInspect(kind, value)
      setReview({ kind, identity })
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const approve = async (id: string, request: string) => {
    if (approving) return
    setError(null)
    setApproving(id)
    try {
      await api.peerApprove(id, request)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setApproving(undefined)
    }
  }
  const draft = async (key: string, value: string) => {
    const current = activeRoom.current
    if (!current || current.permission !== 'edit') return
    setError(null)
    const next: PeerDraft = { key, value, status: 'draft' }
    draftRef.current = next
    setLocalDraft(next)
    const save = draftWritesRef.current.then(async () => {
      if (activeRoom.current?.room === current.room) await api.peerDraft(current.room, key, value)
    })
    draftWritesRef.current = save.then(
      () => true,
      () => false,
    )
    try {
      await save
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const flushDraft = async () => {
    if (await draftWritesRef.current) return true
    setError('草稿保存失败，请重试')
    return false
  }
  const submit = async (overwrite: boolean, revision?: number) => {
    const current = activeRoom.current
    if (!current || current.permission !== 'edit') return
    setError(null)
    try {
      if (revision === undefined) return
      if (!(await draftWritesRef.current)) {
        setError('草稿保存失败，请重新编辑')
        return
      }
      if (activeRoom.current?.room !== current.room) return
      await api.peerSubmit(current.room, overwrite, revision)
      if (draftRef.current) {
        const sent: PeerDraft = { ...draftRef.current, status: 'sent' }
        draftRef.current = sent
        setLocalDraft(sent)
      }
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const discard = async () => {
    const current = activeRoom.current
    if (!current) return
    setError(null)
    try {
      await draftWritesRef.current
      await api.peerDiscard(current.room)
      draftWritesRef.current = Promise.resolve(true)
      draftRef.current = null
      setLocalDraft(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const check = async () => {
    if (!review || busy) return
    setError(null)
    setBusy(true)
    try {
      const checked = await api.peerCheck(review.identity.id)
      setReview((current) => (current?.identity.id === checked.id ? { ...current, checked } : current))
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }
  const accept = async () => {
    if (!review?.checked || busy) return
    setError(null)
    setBusy(true)
    try {
      const next = await api.peerAccept(review.checked.id)
      setReview(null)
      if (next) {
        connect(next)
        setOpen('room')
      } else setSettings(await api.peerSettings())
    } catch (reason) {
      // Accept consumes the approval. A failed join needs a new identity review.
      setReview(null)
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }
  const leave = async () => {
    const current = activeRoom.current
    if (!current) return
    setError(null)
    try {
      if (!(await flushDraft())) return
      await api.peerLeave(current.room)
      stop()
      activeRoom.current = null
      setRoom(null)
      setRejoiningWithDraft(false)
      setUpdate(null)
      draftRef.current = null
      setLocalDraft(null)
      setConnection(null)
      setMembers((members) => members.filter((member) => member.room.room !== current.room))
      if (!current.owner || members.length < 2) setOpen(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const restart = async () => {
    const current = activeRoom.current
    if (!current) return
    setError(null)
    try {
      if (!(await flushDraft())) return
      await api.peerLeave(current.room)
      stop()
      setRejoiningWithDraft(!current.owner && !!(draftRef.current ?? update?.draft))
      activeRoom.current = null
      setRoom(null)
      setUpdate(null)
      draftRef.current = null
      setLocalDraft(null)
      setConnection(null)
      setMembers((members) => members.filter((member) => member.room.room !== current.room))
      if (current.owner) {
        const next = await api.peerHost(current.permission)
        setMembers((members) => [...members, { room: next, connection: 'connecting' }])
        connect(next)
        setOpen('room')
      } else setOpen('join')
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const enable = async (next: boolean) => {
    setError(null)
    try {
      setSettings(await api.peerEnable(next))
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const value: Collaboration = {
    enabled,
    room: room ?? members[0]?.room ?? null,
    update,
    pendingDraft: localDraft,
    rejoiningWithDraft,
    connection: room ? connection : (members[0]?.connection ?? null),
    error,
    open: show,
    close,
    host,
    approve,
    approving,
    draft,
    submit,
    flushDraft,
    discard,
    inspect,
    check,
    accept,
    leave,
    restart,
    review,
    busy,
    settings,
    enable,
    members,
    addMember,
    endMember,
    endAll,
  }
  return (
    <CollaborationContext value={value}>
      {children}
      {open && <CollaborationDialog />}
    </CollaborationContext>
  )
}

/** Hidden until the owner enables an available local collaboration service. */
export function CollaborationButton({ home = false }: { home?: boolean }) {
  const collaboration = useCollaboration()
  if (!collaboration.enabled) return null
  return (
    <button
      type="button"
      className={home ? 'home-nav-btn' : 'icon-button small'}
      aria-label={home ? undefined : '协作'}
      data-tip={home ? undefined : '协作'}
      onClick={() => collaboration.open(collaboration.room ? 'room' : 'join')}
    >
      <icon.People />
      {home && <span>协作</span>}
    </button>
  )
}

export function CollaborationSettings({ store }: { store: Store }) {
  const own = useStore(store, (s) => holds(s, 'own'))
  const collaboration = useCollaboration()
  const [value, setValue] = useState('')
  if (!own || !collaboration.settings?.available) return null
  const { settings, review } = collaboration
  return (
    <section className="settings-group" aria-label="协作服务">
      <header>
        <h2>协作服务</h2>
      </header>
      <label className="collaboration-setting">
        <span>启用协作</span>
        <input type="checkbox" checked={settings.enabled} onChange={(e) => void collaboration.enable(e.currentTarget.checked)} />
      </label>
      {settings.enabled && (
        <>
          {settings.origin && <p className="collaboration-note">当前服务 · {settings.origin}</p>}
          {settings.deviceKey && (
            <div className="collaboration-device-key">
              <span>设备码：{settings.deviceKey}</span>
              <button type="button" className="link" onClick={() => copyText(settings.deviceKey ?? '', '设备码')}>
                复制
              </button>
            </div>
          )}
          <label className="collaboration-import">
            <span>导入服务</span>
            <textarea aria-label="服务配置" value={value} onChange={(e) => setValue(e.currentTarget.value)} placeholder="粘贴服务配置" />
          </label>
          <button
            type="button"
            className="link"
            disabled={!value.trim() || collaboration.busy}
            onClick={() => {
              void collaboration.inspect('service', value)
              setValue('')
            }}
          >
            核对服务
          </button>
          {review?.kind === 'service' && (
            <ReviewSteps review={review} onCheck={() => void collaboration.check()} onAccept={() => void collaboration.accept()} />
          )}
        </>
      )}
      {collaboration.error && <p className="collaboration-error">{collaboration.error}</p>}
    </section>
  )
}

function CollaborationDialog() {
  const collaboration = useCollaboration()
  const [invite, setInvite] = useState('')
  const [permission, setPermission] = useState<PeerPermission>('view')
  const [confirm, setConfirm] = useState<'discard' | 'overwrite' | 'leave' | null>(null)
  const [reviewedRevision, setReviewedRevision] = useState<number | null>(null)
  const { room, update, review } = collaboration
  const owner = room?.owner === true
  const draft = collaboration.pendingDraft ?? update?.draft
  const paused = collaboration.connection === 'paused' || room?.phase === 'paused'
  const connected = collaboration.connection === 'direct' || collaboration.connection === 'relay'
  const editable = !owner && room?.permission === 'edit' && connected && !paused && draft?.status !== 'sent' && draft?.status !== 'conflict'
  const target = draft && update?.document?.items.find((item) => item.key === draft.key)
  const canOverwrite = !!target && connected && !paused && room?.permission === 'edit'
  const change = (item: PeerItem, value: string) => {
    if (!room || !editable || (draft?.key && draft.key !== item.key)) return
    void collaboration.draft(item.key, value)
  }
  const submit = (overwrite = false, revision?: number) => {
    if (!room) return
    void collaboration.submit(overwrite, revision)
    setConfirm(null)
    setReviewedRevision(null)
  }
  const discard = () => {
    if (!room) return
    void collaboration.discard()
    setConfirm(null)
  }
  const leave = () => {
    setConfirm(null)
    void collaboration.leave()
  }
  return (
    <div className="collaboration-backdrop" role="presentation">
      <section className="collaboration-dialog" role="dialog" aria-modal="true" aria-label="协作">
        <header className="collaboration-head">
          <h2>协作</h2>
          <button type="button" className="icon-button small" aria-label="关闭" onClick={collaboration.close}>
            <icon.Close />
          </button>
        </header>
        {collaboration.rejoiningWithDraft && (
          <div className="collaboration-status" role="status">
            <Status tone="warn">草稿已保存在本机</Status>
            {!room && <span className="collaboration-note">{review ? '核对身份' : '请重新加入原项目'}</span>}
          </div>
        )}
        {!room ? (
          <>
            {collaboration.settings?.origin ? (
              <div className="collaboration-actions">
                <select aria-label="邀请权限" value={permission} onChange={(e) => setPermission(e.currentTarget.value as PeerPermission)}>
                  <option value="view">仅查看</option>
                  <option value="edit">可编辑</option>
                </select>
                <button
                  type="button"
                  disabled={collaboration.busy}
                  className="pill primary"
                  onClick={() => void collaboration.host(permission)}
                >
                  {collaboration.busy && !review ? '连接中…' : '邀请协作'}
                </button>
              </div>
            ) : (
              <p className="collaboration-note">发起协作前，请在设置中添加协作服务。</p>
            )}
            <label className="collaboration-import">
              <span>加入协作</span>
              <textarea
                aria-label="邀请链接"
                value={invite}
                onChange={(e) => setInvite(e.currentTarget.value)}
                placeholder="粘贴邀请链接"
              />
            </label>
            <button
              type="button"
              className="link"
              disabled={!invite.trim() || collaboration.busy}
              onClick={() => {
                void collaboration.inspect('invite', invite)
                setInvite('')
              }}
            >
              核对邀请
            </button>
            {review?.kind === 'invite' && (
              <ReviewSteps review={review} onCheck={() => void collaboration.check()} onAccept={() => void collaboration.accept()} />
            )}
          </>
        ) : (
          <>
            <RoomStatus room={room} connection={collaboration.connection} onRestart={collaboration.restart} />
            {owner && (
              <OwnerRooms
                rooms={collaboration.members}
                permission={permission}
                onPermission={setPermission}
                onInvite={() => void collaboration.addMember(permission)}
                onApprove={(id, request) => void collaboration.approve(id, request)}
                onEnd={(id) => void collaboration.endMember(id)}
                onEndAll={() => void collaboration.endAll()}
              />
            )}

            {!owner && (
              <PeerDocument
                update={update}
                draft={draft}
                editable={editable}
                room={room.room}
                connected={connected}
                onFocus={() => void collaboration.flushDraft()}
                onChange={change}
              />
            )}
            {!owner && draft && (
              <div className="collaboration-draft">
                <Status tone={draft.status === 'conflict' ? 'warn' : 'info'}>
                  {paused ? '本地草稿' : draft.status === 'conflict' ? '有冲突' : draft.status === 'sent' ? '已发送' : '草稿'}
                </Status>
                {draft.status === 'conflict' ? (
                  <>
                    <ConflictReview draft={draft} target={target} revision={update?.document?.rev} />
                    {confirm === 'overwrite' ? (
                      <button
                        type="button"
                        className="pill danger"
                        disabled={!canOverwrite || reviewedRevision !== update?.document?.rev}
                        onClick={() => reviewedRevision !== null && submit(true, reviewedRevision)}
                      >
                        确认覆盖项目版本
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="link"
                        disabled={!canOverwrite}
                        onClick={() => {
                          setReviewedRevision(update?.document?.rev ?? null)
                          setConfirm('overwrite')
                        }}
                      >
                        覆盖项目版本
                      </button>
                    )}
                  </>
                ) : draft.status === 'draft' ? (
                  <button
                    type="button"
                    className="pill primary"
                    disabled={!editable || update?.document === undefined}
                    onClick={() => submit(false, update?.document?.rev)}
                  >
                    提交
                  </button>
                ) : null}
                {confirm === 'discard' ? (
                  <button type="button" className="pill danger" onClick={discard}>
                    确认放弃草稿
                  </button>
                ) : (
                  <button type="button" className="link" onClick={() => setConfirm('discard')}>
                    放弃草稿
                  </button>
                )}
              </div>
            )}
            {!owner && confirm === 'leave' ? (
              <button type="button" className="pill danger" onClick={leave}>
                确认退出
              </button>
            ) : !owner ? (
              <button type="button" className="link" onClick={() => setConfirm('leave')}>
                {room.phase === 'checking' ? '取消申请' : '退出协作'}
              </button>
            ) : null}
          </>
        )}
        {collaboration.error && <p className="collaboration-error">{collaboration.error}</p>}
      </section>
    </div>
  )
}

function ReviewSteps({ review, onCheck, onAccept }: { review: Review; onCheck(): void; onAccept(): void }) {
  const checked = review.checked
  const { busy } = useCollaboration()
  return (
    <Card className="collaboration-review">
      <p>{review.identity.origin}</p>
      <code>{review.identity.fingerprint}</code>
      {review.identity.turnUri && <code>{review.identity.turnUri}</code>}
      {!checked ? (
        <button type="button" className="link" disabled={busy} onClick={onCheck}>
          {busy ? '检查中…' : '检查连接'}
        </button>
      ) : (
        <>
          <code>TLS · {checked.tls ?? '已核对'}</code>
          <button type="button" className="pill primary" disabled={busy} onClick={onAccept}>
            {busy ? '连接中…' : '确认'}
          </button>
        </>
      )}
    </Card>
  )
}

function RoomStatus({ room, connection, onRestart }: { room: PeerRoom; connection: Connection | null; onRestart(): Promise<void> }) {
  const paused = connection === 'paused' || room.phase === 'paused'
  return (
    <div className="collaboration-status">
      <Status tone={paused ? 'warn' : connection === 'relay' ? 'info' : 'ok'}>
        {paused
          ? '协作已暂停'
          : connection === 'relay'
            ? '中转'
            : connection === 'direct'
              ? '直连'
              : room.phase === 'checking'
                ? room.owner
                  ? '待确认'
                  : '等待同意'
                : room.phase === 'waiting'
                  ? '等待加入'
                  : '连接中'}
      </Status>
      {!room.owner && room.phase === 'connected' && (
        <span className="collaboration-note">{room.permission === 'edit' ? '可编辑' : '仅查看'}</span>
      )}
      {paused && <span className="collaboration-note">{room.error === '协作连接已断开' ? '连接已断开' : '重新加入需核对身份'}</span>}
      {room.code && <span className="collaboration-note">核对码：{room.code}</span>}
      {paused && (
        <button type="button" className="link" onClick={() => void onRestart()}>
          重新协作
        </button>
      )}
    </div>
  )
}

function OwnerRooms({
  rooms,
  permission,
  onPermission,
  onInvite,
  onApprove,
  onEnd,
  onEndAll,
}: {
  rooms: HostedMember[]
  permission: PeerPermission
  onPermission(permission: PeerPermission): void
  onInvite(): void
  onApprove(room: string, request: string): void
  onEnd(room: string): void
  onEndAll(): void
}) {
  const { approving } = useCollaboration()
  return (
    <div className="collaboration-owner">
      <div className="collaboration-owner-actions">
        <select
          aria-label="新增邀请权限"
          value={permission}
          onChange={(event) => onPermission(event.currentTarget.value as PeerPermission)}
        >
          <option value="view">仅查看</option>
          <option value="edit">可编辑</option>
        </select>
        <button type="button" className="pill primary" onClick={onInvite}>
          添加邀请
        </button>
        {rooms.length > 1 && (
          <button type="button" className="link" onClick={onEndAll}>
            结束全部
          </button>
        )}
      </div>
      <details open>
        <summary>成员 {rooms.length}</summary>
        {rooms.map(({ room, connection }) => (
          <div className="collaboration-member" key={room.room}>
            <span>
              {room.permission === 'edit' ? '可编辑' : '仅查看'} ·{' '}
              {connection === 'relay' ? '中转' : connection === 'direct' ? '直连' : connection === 'paused' ? '已暂停' : '等待'}
            </span>
            {room.code && <code>{room.code}</code>}
            {room.invite && (
              <button type="button" className="link" onClick={() => copyText(room.invite ?? '', '邀请链接')}>
                复制
              </button>
            )}
            {room.request && (
              <button type="button" disabled={!!approving} className="pill primary" onClick={() => onApprove(room.room, room.request!)}>
                {approving === room.room ? '连接中…' : '同意'}
              </button>
            )}
            <button type="button" className="link" onClick={() => onEnd(room.room)}>
              结束
            </button>
          </div>
        ))}
      </details>
    </div>
  )
}

function PeerDocument({
  update,
  draft,
  editable,
  room,
  connected,
  onFocus,
  onChange,
}: {
  update: PeerUpdate | null
  draft: PeerDraft | undefined
  editable: boolean
  room: string
  connected: boolean
  onFocus(): void
  onChange(item: PeerItem, value: string): void
}) {
  const document = update?.document
  if (!document) return <p className="collaboration-note">等待项目内容</p>
  return (
    <div className="collaboration-document" aria-label={document.name}>
      <h3>{document.name}</h3>
      {connected && (
        <PeerMedia key={room} document={document} room={room} transfer={update?.transfer} availableMedia={update?.availableMedia} />
      )}
      {document.items.filter((item) => item.kind !== 'position').map(field)}
      {document.items.some((item) => item.kind === 'position') && (
        <details open={draft?.key.startsWith('position:') || undefined}>
          <summary>卡片位置</summary>
          {document.items.filter((item) => item.kind === 'position').map(field)}
        </details>
      )}
    </div>
  )

  function field(item: PeerItem) {
    const value = draft?.key === item.key ? draft.value : item.value
    if (item.kind === 'cut')
      return (
        <PeerCut
          key={item.key}
          item={item}
          value={value}
          editable={editable && (!draft || draft.key === item.key)}
          onChange={(next) => onChange(item, next)}
          onFocus={onFocus}
        />
      )
    const label = item.kind === 'position' ? `${item.name}（x,y）` : item.name
    return (
      <label key={item.key}>
        <span>{label}</span>
        <textarea
          aria-label={label}
          rows={item.kind === 'position' ? 1 : 2}
          value={value}
          readOnly={!editable || (!!draft && draft.key !== item.key)}
          onFocus={onFocus}
          onChange={(e) => onChange(item, e.currentTarget.value)}
        />
      </label>
    )
  }
}

function ConflictReview({ draft, target, revision }: { draft: PeerDraft; target: PeerItem | undefined; revision: number | undefined }) {
  if (target?.kind === 'cut')
    return (
      <div className="collaboration-conflict">
        <section>
          <span>我的修改</span>
          <PeerCut item={target} value={draft.value} editable={false} onChange={() => undefined} onFocus={() => undefined} />
        </section>
        <section>
          <span>项目版本</span>
          <PeerCut item={target} value={target.value} editable={false} onChange={() => undefined} onFocus={() => undefined} />
        </section>
      </div>
    )
  if (!target && draft.key.startsWith('cut:'))
    return (
      <div className="collaboration-conflict">
        <section>
          <span>我的修改</span>
          <p>剪辑版本无法载入</p>
        </section>
        <section>
          <span>项目版本</span>
          <p>项目版本已删除</p>
        </section>
      </div>
    )
  return (
    <div className="collaboration-conflict">
      <label>
        <span>我的修改</span>
        <textarea aria-label="我的修改" value={draft.value} readOnly />
      </label>
      <label>
        <span>项目版本{revision === undefined ? '' : ` · r${revision}`}</span>
        <textarea aria-label="项目版本" value={target?.value ?? '项目版本已删除'} readOnly />
      </label>
    </div>
  )
}
