import type {
  PeerDraft,
  PeerIdentityReview,
  PeerItem,
  PeerPermission,
  PeerRoom,
  PeerSettings,
  PeerUpdate,
} from '@picreation/kernel/shared/calls/collaboration'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../bridge'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { toast } from '../toast'
import { Card, Status } from '../ui/labels'
import { openPeerLink } from './link'

type Connection = 'connecting' | 'direct' | 'relay' | 'paused'
type ReviewKind = 'service' | 'invite'
const genericError = '协作出错，请重试'
const errorMessage = (_reason: unknown) => genericError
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

interface Collaboration {
  enabled: boolean
  room: PeerRoom | null
  update: PeerUpdate | null
  pendingDraft: PeerDraft | null
  connection: Connection | null
  error: string | null
  open(mode: 'join' | 'room'): void
  close(): void
  host(permission: PeerPermission): Promise<void>
  approve(): Promise<void>
  draft(key: string, value: string): Promise<void>
  submit(overwrite: boolean, revision?: number): Promise<void>
  flushDraft(): Promise<void>
  discard(): Promise<void>
  inspect(kind: ReviewKind, value: string): Promise<void>
  check(): Promise<void>
  accept(): Promise<void>
  leave(): Promise<void>
  restart(): Promise<void>
  review: Review | null
  clearReview(): void
  settings: PeerSettings | null
  enable(enabled: boolean): Promise<void>
}

const unavailable = () => undefined
const CollaborationContext = createContext<Collaboration>({
  enabled: false,
  room: null,
  update: null,
  pendingDraft: null,
  connection: null,
  error: null,
  open: unavailable,
  close: unavailable,
  host: async () => undefined,
  approve: async () => undefined,
  draft: async () => undefined,
  submit: async () => undefined,
  flushDraft: async () => undefined,
  discard: async () => undefined,
  inspect: async () => undefined,
  check: async () => undefined,
  accept: async () => undefined,
  leave: async () => undefined,
  restart: async () => undefined,
  review: null,
  clearReview: unavailable,
  settings: null,
  enable: async () => undefined,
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
  const [connection, setConnection] = useState<Connection | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<'join' | 'room' | null>(null)
  const link = useRef<(() => void) | null>(null)
  const activeRoom = useRef<PeerRoom | null>(null)
  const draftRef = useRef<PeerDraft | null>(null)
  const draftWritesRef = useRef(Promise.resolve(true))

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
        },
        () => {
          if (activeRoom.current?.room !== next.room) return
          setConnection('paused')
        },
      )
    },
    [stop],
  )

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
    return () => {
      const current = activeRoom.current
      stop()
      if (current) void api.peerLeave(current.room).catch(() => undefined)
    }
  }, [stop])

  const previousDocument = useRef(documentId)
  useEffect(() => {
    if (previousDocument.current === documentId) return
    previousDocument.current = documentId
    const current = activeRoom.current
    stop()
    if (current) void api.peerLeave(current.room).catch(() => undefined)
    activeRoom.current = null
    setRoom(null)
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
    setError(null)
    try {
      const next = await api.peerHost(permission)
      connect(next)
      setOpen('room')
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const inspect = async (kind: ReviewKind, value: string) => {
    setError(null)
    try {
      const identity = await api.peerInspect(kind, value)
      setReview({ kind, identity })
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const approve = async () => {
    const current = activeRoom.current
    if (!current?.request) return
    setError(null)
    try {
      await api.peerApprove(current.room, current.request)
    } catch (reason) {
      setError(errorMessage(reason))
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
    await draftWritesRef.current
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
      await flushDraft()
      await api.peerDiscard(current.room)
      draftRef.current = null
      setLocalDraft(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const check = async () => {
    if (!review) return
    setError(null)
    try {
      const checked = await api.peerCheck(review.identity.id)
      setReview({ ...review, checked })
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const accept = async () => {
    if (!review?.checked) return
    setError(null)
    try {
      const next = await api.peerAccept(review.checked.id)
      setReview(null)
      if (next) {
        connect(next)
        setOpen('room')
      } else setSettings(await api.peerSettings())
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const leave = async () => {
    const current = activeRoom.current
    if (!current) return
    setError(null)
    try {
      await flushDraft()
      await api.peerLeave(current.room)
      stop()
      activeRoom.current = null
      setRoom(null)
      setUpdate(null)
      draftRef.current = null
      setLocalDraft(null)
      setConnection(null)
      setOpen(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const restart = async () => {
    const current = activeRoom.current
    if (!current) return
    setError(null)
    try {
      await flushDraft()
      await api.peerLeave(current.room)
      stop()
      activeRoom.current = null
      setRoom(null)
      setUpdate(null)
      draftRef.current = null
      setLocalDraft(null)
      setConnection(null)
      if (current.owner) {
        const next = await api.peerHost(current.permission)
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
    room,
    update,
    pendingDraft: localDraft,
    connection,
    error,
    open: show,
    close,
    host,
    approve,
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
    clearReview: () => setReview(null),
    settings,
    enable,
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
            disabled={!value.trim()}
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
        {!room ? (
          <>
            {collaboration.settings?.origin ? (
              <div className="collaboration-actions">
                <select aria-label="邀请权限" value={permission} onChange={(e) => setPermission(e.currentTarget.value as PeerPermission)}>
                  <option value="view">仅查看</option>
                  <option value="edit">可编辑</option>
                </select>
                <button type="button" className="pill primary" onClick={() => void collaboration.host(permission)}>
                  邀请协作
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
              disabled={!invite.trim()}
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
            {owner && <OwnerRoom room={room} onApprove={() => void collaboration.approve()} />}

            {!owner && (
              <PeerDocument
                update={update}
                draft={draft}
                editable={editable}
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
            {owner && room.phase === 'connected' ? (
              <button type="button" className="pill danger" onClick={leave}>
                结束协作
              </button>
            ) : confirm === 'leave' ? (
              <button type="button" className="pill danger" onClick={leave}>
                确认退出
              </button>
            ) : (
              <button type="button" className="link" onClick={() => setConfirm('leave')}>
                退出协作
              </button>
            )}
          </>
        )}
        {collaboration.error && <p className="collaboration-error">{collaboration.error}</p>}
      </section>
    </div>
  )
}

function ReviewSteps({ review, onCheck, onAccept }: { review: Review; onCheck(): void; onAccept(): void }) {
  const checked = review.checked
  return (
    <Card className="collaboration-review">
      <p>{review.identity.origin}</p>
      <code>{review.identity.fingerprint}</code>
      {review.identity.turnUri && <code>{review.identity.turnUri}</code>}
      {!checked ? (
        <button type="button" className="link" onClick={onCheck}>
          检查连接
        </button>
      ) : (
        <>
          <code>TLS · {checked.tls ?? '已核对'}</code>
          <button type="button" className="pill primary" onClick={onAccept}>
            确认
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
        {paused ? '协作已暂停' : connection === 'relay' ? '中转' : connection === 'direct' ? '直连' : '连接中'}
      </Status>
      {!room.owner && room.phase === 'connected' && (
        <span className="collaboration-note">{room.permission === 'edit' ? '可编辑' : '仅查看'}</span>
      )}
      {paused && <span className="collaboration-note">重新加入需核对身份</span>}
      {room.code && <span className="collaboration-note">核对码：{room.code}</span>}
      {paused && (
        <button type="button" className="link" onClick={() => void onRestart()}>
          重新协作
        </button>
      )}
    </div>
  )
}

function OwnerRoom({ room, onApprove }: { room: PeerRoom; onApprove(): void }) {
  return (
    <div className="collaboration-owner">
      {room.invite && (
        <div className="collaboration-invite">
          <code>{room.invite}</code>
          <button type="button" className="link" onClick={() => copyText(room.invite ?? '', '邀请链接')}>
            复制
          </button>
        </div>
      )}
      {room.request && (
        <button type="button" className="pill primary" onClick={onApprove}>
          同意
        </button>
      )}
    </div>
  )
}

function PeerDocument({
  update,
  draft,
  editable,
  onFocus,
  onChange,
}: {
  update: PeerUpdate | null
  draft: PeerDraft | undefined
  editable: boolean
  onFocus(): void
  onChange(item: PeerItem, value: string): void
}) {
  const document = update?.document
  if (!document) return <p className="collaboration-note">等待项目内容</p>
  return (
    <div className="collaboration-document" aria-label={document.name}>
      <h3>{document.name}</h3>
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
