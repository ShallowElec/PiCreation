import type {
  PeerDraft,
  PeerIdentityReview,
  PeerItem,
  PeerPermission,
  PeerRoom,
  PeerSettings,
  PeerUpdate,
} from '@picreation/kernel/shared/calls/collaboration'
import type { Worded } from '@picreation/kernel/shared/reason'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import * as icon from '../icons'
import { holdModal } from '../modal'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { holds, useStore, type State, type Store } from '../store'
import { toast } from '../toast'
import { Switch } from '../ui/inputs'
import { Card, Status } from '../ui/labels'
import { openPeerLink } from './link'
import { PeerCut } from './PeerCut'
import { PeerAssets, PeerLayout, PeerMedia } from './PeerMedia'

type Connection = 'connecting' | 'direct' | 'relay' | 'paused'
type ReviewKind = 'service' | 'invite'
type SharedView = 'canvas' | 'script' | 'board' | 'edit'
const easyTierPlugin = 'picreation.easytier'
const easyTierCore = 'easytier-core'
const easyTierState = (s: State) => s.plugins.plugins.find((p) => p.id === easyTierPlugin)?.state
const genericError = '协作出错，请重试'
const errorMessage = (reason: unknown) => wordsOf(reason, genericError)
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
  error: Worded | null
  /** Why the link of one of the rooms was lost, for as long as that room is here. */
  lost?: Worded | undefined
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
  saveSettings(change: Promise<PeerSettings>): Promise<void>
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
  saveSettings: async () => undefined,
  members: [],
  addMember: async () => undefined,
  endMember: async () => undefined,
  endAll: async () => undefined,
})

const useCollaboration = () => useContext(CollaborationContext)

/** Whether the person has the open project's room open to others. */
export function useHosting(): boolean {
  const { members, room } = useCollaboration()
  return members.length > 0 || room?.owner === true
}

/** One local peer link stays alive while the owner switches canvas, project home, and settings. */
export function CollaborationProvider({ store, children }: { store: Store; children: ReactNode }) {
  const documentId = useStore(store, (s) => s.documentId)
  const localProjectName = useStore(store, (s) => s.project.name)
  const own = useStore(store, (s) => holds(s, 'own'))
  const [settings, setSettings] = useState<PeerSettings | null>(null)
  const [room, setRoom] = useState<PeerRoom | null>(null)
  const [update, setUpdate] = useState<PeerUpdate | null>(null)
  const [localDraft, setLocalDraft] = useState<PeerDraft | null>(null)
  const [rejoiningWithDraft, setRejoiningWithDraft] = useState(false)
  const [restoredDraft, setRestoredDraft] = useState(false)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [members, setMembers] = useState<HostedMember[]>([])
  const [review, setReview] = useState<Review | null>(null)
  const [busy, setBusy] = useState(false)
  const [approving, setApproving] = useState<string>()
  const [error, setError] = useState<Worded | null>(null)
  /** Why the link of a room was lost, by the room, which stays paused from then on. */
  const [lost, setLost] = useState<Readonly<Record<string, Worded>>>({})
  const [open, setOpen] = useState<'join' | 'room' | null>(null)
  const panel = useRef<HTMLDetailsElement>(null)
  const link = useRef<(() => void) | null>(null)
  const memberLinks = useRef(new Map<string, () => void>())
  const hostedRooms = useRef<HostedMember[]>([])
  const activeRoom = useRef<PeerRoom | null>(null)
  const draftRef = useRef<PeerDraft | null>(null)
  const draftWritesRef = useRef(Promise.resolve(true))
  const rejoiningDraftRef = useRef(false)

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
          if (value.document) {
            if (rejoiningDraftRef.current && value.draft) setRestoredDraft(true)
            rejoiningDraftRef.current = false
            setRejoiningWithDraft(false)
          }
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
        (reason) => {
          if (activeRoom.current?.room !== next.room) return
          setConnection('paused')
          setLost((was) => ({ ...was, [next.room]: errorMessage(reason) }))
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
        (reason) => {
          setMembers((members) => members.map((member) => (member.room.room === next.room ? { ...member, connection: 'paused' } : member)))
          setLost((was) => ({ ...was, [next.room]: errorMessage(reason) }))
        },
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

  const plugin = useStore(store, easyTierState)
  const core = useStore(store, (s) => plugin && s.components.find((c) => c.id === easyTierCore)?.state)
  useEffect(() => {
    let live = true
    void api.peerSettings().then(
      (next) => live && setSettings(next),
      (reason: unknown) => live && setError(errorMessage(reason)),
    )
    return () => {
      live = false
    }
  }, [plugin, core])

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
    rejoiningDraftRef.current = false
    setRestoredDraft(false)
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
      rejoiningDraftRef.current = false
      setRestoredDraft(false)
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
    setError({ message: '草稿保存失败，请重试' })
    return false
  }
  const submit = async (overwrite: boolean, revision?: number) => {
    const current = activeRoom.current
    if (!current || current.permission !== 'edit') return
    setError(null)
    try {
      if (revision === undefined) return
      if (!(await draftWritesRef.current)) {
        setError({ message: '草稿保存失败，请重新编辑' })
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
      rejoiningDraftRef.current = false
      setRestoredDraft(false)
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
      const keepDraft = !current.owner && !!(draftRef.current ?? update?.draft)
      rejoiningDraftRef.current = keepDraft
      setRejoiningWithDraft(keepDraft)
      setRestoredDraft(false)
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
  const saveSettings = async (change: Promise<PeerSettings>) => {
    setError(null)
    setBusy(true)
    try {
      setSettings(await change)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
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
    lost: [room, ...members.map((member) => member.room)].flatMap((one) => (one && lost[one.room]) ?? [])[0],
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
    saveSettings,
    members,
    addMember,
    endMember,
    endAll,
  }
  const ready = new Set(update?.availableMedia)
  if (update?.transfer?.state === 'ready') ready.add(update.transfer.asset)
  return (
    <CollaborationContext value={value}>
      {children}
      {open && (
        <PeerAssets value={{ ready, panel: connection === 'direct' || connection === 'relay' ? panel : undefined }}>
          <CollaborationDialog store={store} localProjectName={localProjectName} restoredDraft={restoredDraft} />
        </PeerAssets>
      )}
    </CollaborationContext>
  )
}

/** Hidden until the owner enables an available local collaboration service. */
export function CollaborationButton() {
  const collaboration = useCollaboration()
  if (!collaboration.enabled) return null
  return (
    <button
      type="button"
      className="icon-button small"
      aria-label="协作"
      data-tip="协作"
      onClick={() => collaboration.open(collaboration.room ? 'room' : 'join')}
    >
      <icon.People />
    </button>
  )
}

function LocalDrafts() {
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof api.peerSavedDrafts>>>()
  const [reading, setReading] = useState(false)
  const [index, setIndex] = useState(0)
  const draft = saved?.drafts[index]
  const show = async () => {
    setReading(true)
    try {
      setSaved(await api.peerSavedDrafts())
      setIndex(0)
    } catch (reason) {
      toast(errorMessage(reason).message)
    } finally {
      setReading(false)
    }
  }
  return (
    <div className="collaboration-import">
      <button type="button" className="link" disabled={reading} onClick={() => (saved ? setSaved(undefined) : void show())}>
        {saved ? '收起本机草稿' : '查看本机草稿'}
      </button>
      {saved?.unreadable && <p className="collaboration-error">部分协作记录损坏，无法显示。</p>}
      {saved && !draft && !saved.unreadable && <p className="collaboration-note">本机没有保存的协作草稿。</p>}
      {saved && draft && (
        <>
          <p className="collaboration-note">这里也保留了旧版本的草稿。请核对原项目和已提交的内容，复制不会自动提交。</p>
          <select aria-label="选择本机草稿" value={index} onChange={(event) => setIndex(Number(event.currentTarget.value))}>
            {saved.drafts.map(({ status }, i) => (
              <option key={i} value={i}>
                草稿 {i + 1} · {status === 'sent' ? '已发送，未确认' : status === 'conflict' ? '有冲突' : '未发送'}
              </option>
            ))}
          </select>
          <textarea aria-label="草稿原文" value={draft.value} readOnly />
          <button type="button" className="link" onClick={() => copyText(draft.value, '草稿')}>
            复制草稿
          </button>
        </>
      )}
    </div>
  )
}

export function CollaborationSettings({ store }: { store: Store }) {
  const own = useStore(store, (s) => holds(s, 'own'))
  const localOwner = useStore(
    store,
    (s) => !s.signedOut && s.principal.kind === 'owner' && s.principal.account === undefined && holds(s, 'admin'),
  )
  const plugin = useStore(store, easyTierState)
  const collaboration = useCollaboration()
  const [value, setValue] = useState('')
  if (!own || !collaboration.settings?.available) return null
  const { settings, review } = collaboration
  const easyTier = plugin && plugin !== 'active' && plugin !== 'idle' ? undefined : settings.easyTier
  const ready = easyTier === 'available' || easyTier === 'enabled'
  return (
    <section className="settings-group" aria-label="协作服务" data-setting="collaboration">
      <header>
        <h2>协作服务</h2>
      </header>
      <label className="collaboration-setting">
        <span>启用协作</span>
        <input
          type="checkbox"
          checked={settings.enabled}
          disabled={collaboration.busy}
          onChange={(e) => void collaboration.saveSettings(api.peerEnable(e.currentTarget.checked))}
        />
      </label>
      {settings.enabled && (
        <>
          {settings.origin && <p className="collaboration-note">当前服务 · {settings.origin}</p>}
          {settings.creatorExpired && <p className="collaboration-error">建房授权已过期，请重新导入服务配置</p>}
          {settings.deviceKey && (
            <div className="collaboration-device-key">
              <span>设备码：{settings.deviceKey}</span>
              <button type="button" className="link" onClick={() => copyText(settings.deviceKey ?? '', '设备码')}>
                复制
              </button>
            </div>
          )}
          <div className="collaboration-route">
            <div className="collaboration-setting">
              <span>EasyTier 直连</span>
              <Switch
                label="EasyTier 直连"
                checked={easyTier === 'enabled'}
                disabled={!ready || collaboration.busy || !!collaboration.room}
                onChange={(on) => void collaboration.saveSettings(api.peerEasyTier(on))}
              />
            </div>
            <p className="collaboration-note">
              {ready ? (
                <>
                  双方开启且发起人同意后，才尝试直连。打洞时，DreamLife 上海节点和 EasyTier 默认的第三方 STUN 服务能看到你的公网 IP
                  和端口，不转发协作数据。失败后切回原线路，仅由原协作服务中转。
                  {collaboration.room && '结束协作后可更改。'}
                </>
              ) : easyTier === 'missing' ? (
                <button type="button" className="link" onClick={() => jump(store, { ...placeAt('engine'), setting: easyTierCore })}>
                  在「引擎与平台」下载 EasyTier Core 组件
                </button>
              ) : plugin ? (
                <button type="button" className="link" onClick={() => jump(store, placeAt('plugins', easyTierPlugin))}>
                  {plugin === 'off'
                    ? '在「已安装」启用「EasyTier 直连」'
                    : plugin === 'failed'
                      ? '「EasyTier 直连」启动失败，查看详情'
                      : '查看「EasyTier 直连」插件状态'}
                </button>
              ) : (
                <button type="button" className="link" onClick={() => jump(store, placeAt('catalog'))}>
                  在插件目录安装「EasyTier 直连」
                </button>
              )}
            </p>
          </div>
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
      {localOwner && <LocalDrafts />}
      {collaboration.error && <p className="collaboration-error">{collaboration.error.message}</p>}
      <Said text={collaboration.error?.detail} />
    </section>
  )
}

function CollaborationDialog({
  store,
  localProjectName,
  restoredDraft,
}: {
  store: Store
  localProjectName: string
  restoredDraft: boolean
}) {
  const collaboration = useCollaboration()
  const [invite, setInvite] = useState('')
  const [permission, setPermission] = useState<PeerPermission>('view')
  const [confirm, setConfirm] = useState<'discard' | 'overwrite' | 'leave' | null>(null)
  const [reviewedRevision, setReviewedRevision] = useState<number | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    // The browser owns focus. The canvas also listens for shortcuts and clipboard events on window.
    const release = holdModal('collaboration')
    return () => {
      release()
      element.close()
    }
  }, [])
  const { room, update, review } = collaboration
  const owner = room?.owner === true
  const draft = collaboration.pendingDraft ?? update?.draft
  const paused = collaboration.connection === 'paused' || room?.phase === 'paused'
  const connected = collaboration.connection === 'direct' || collaboration.connection === 'relay'
  const editable = !owner && room?.permission === 'edit' && connected && !paused && draft?.status !== 'sent' && draft?.status !== 'conflict'
  const target = draft && update?.document?.items.find((item) => item.key === draft.key)
  const canOverwrite = !!target && !target.closed && connected && !paused && room?.permission === 'edit'
  const shared = !owner && connected && update?.document !== undefined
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
    <dialog
      ref={dialog}
      className={`collaboration-dialog${shared ? ' collaboration-workspace' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={shared ? '共享工作区' : '协作'}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (confirm) setConfirm(null)
        else collaboration.close()
      }}
    >
      <header className="collaboration-head">
        <h2>{shared ? update?.document?.name : '协作'}</h2>
        <button type="button" className="icon-button small" aria-label={room ? '收起' : '关闭'} onClick={collaboration.close}>
          <icon.Close />
        </button>
      </header>
      {collaboration.rejoiningWithDraft && (
        <div className="collaboration-status" role="status">
          <Status tone="warn">草稿已保存在本机</Status>
          {!room && <span className="collaboration-note">{review ? '核对身份' : '请重新加入原项目'}</span>}
        </div>
      )}
      {restoredDraft && (
        <div className="collaboration-status" role="status">
          <Status tone="info">已恢复本机草稿</Status>
          <span className="collaboration-note">可继续编辑或放弃草稿</span>
        </div>
      )}
      {!room ? (
        <>
          {collaboration.settings?.creatorExpired ? (
            <div className="collaboration-actions">
              <span className="collaboration-error">建房授权已过期</span>
              <button
                type="button"
                className="link"
                onClick={() => {
                  collaboration.close()
                  store.set({ place: { place: 'settings', section: 'general', setting: 'collaboration', from: store.state.place } })
                }}
              >
                更新授权
              </button>
            </div>
          ) : collaboration.settings?.origin ? (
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
            <textarea aria-label="邀请链接" value={invite} onChange={(e) => setInvite(e.currentTarget.value)} placeholder="粘贴邀请链接" />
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
          {!shared && <RoomStatus room={room} connection={collaboration.connection} onRestart={collaboration.restart} />}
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

          {!owner && shared && update?.document && (
            <SharedWorkspace
              document={update.document}
              room={room}
              connection={collaboration.connection}
              update={update}
              draft={draft}
              editable={editable}
              projectName={localProjectName}
              onFocus={() => void collaboration.flushDraft()}
              onChange={change}
              onSubmit={() => submit(false, update.document?.rev)}
              onReturn={() => setConfirm('leave')}
            />
          )}
          {!owner && !shared && (
            <PeerDocument
              update={update}
              draft={draft}
              editable={editable}
              room={room.room}
              connected={connected}
              localProjectName={localProjectName}
              onFocus={() => void collaboration.flushDraft()}
              onChange={change}
            />
          )}
          {!owner && draft && (!shared || draft.status === 'conflict') && (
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
          ) : !owner && !shared ? (
            <button type="button" className="link" onClick={() => setConfirm('leave')}>
              {room.phase === 'checking' ? '取消申请' : '退出协作'}
            </button>
          ) : null}
        </>
      )}
      {collaboration.lost && <p className="collaboration-error">{collaboration.lost.message}</p>}
      <Said text={collaboration.lost?.detail} />
      {collaboration.error && <p className="collaboration-error">{collaboration.error.message}</p>}
      <Said text={collaboration.error?.detail} />
    </dialog>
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

function routeLabel({ easyTier }: PeerRoom, connection: Connection | null) {
  if (connection === 'paused') return '已暂停'
  if (easyTier === 'fallback') return `已切回原线路 · ${connection === 'relay' ? '中转' : connection === 'direct' ? '直连' : '连接中'}`
  if (connection === 'relay') return '中转'
  if (connection === 'direct') return easyTier === 'connected' ? 'EasyTier 直连' : '直连'
  return easyTier === 'connecting' ? 'EasyTier 打洞中' : undefined
}

function RoomStatus({ room, connection, onRestart }: { room: PeerRoom; connection: Connection | null; onRestart?(): Promise<void> }) {
  const paused = connection === 'paused' || room.phase === 'paused'
  const pending = room.phase === 'checking' ? (room.owner ? '待确认' : '等待同意') : room.phase === 'waiting' ? '等待加入' : '连接中'
  return (
    <div className="collaboration-status">
      <Status tone={paused ? 'warn' : connection === 'relay' ? 'info' : 'ok'}>
        {paused ? '协作已暂停' : (routeLabel(room, connection) ?? pending)}
      </Status>
      {!room.owner && room.phase === 'connected' && (
        <span className="collaboration-note">{room.permission === 'edit' ? '可编辑' : '仅查看'}</span>
      )}
      {paused && <span className="collaboration-note">{room.error === '协作连接已断开' ? '连接已断开' : '重新加入需核对身份'}</span>}
      {room.code && (
        <span className="collaboration-note">{room.owner ? `核对码：${room.code}` : `请向发起人读出核对码：${room.code}`}</span>
      )}
      {paused && onRestart && (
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
  const [approval, setApproval] = useState<{ room: string; request: string; value: string } | null>(null)
  useEffect(() => {
    setApproval((current) =>
      current && rooms.some((member) => member.room.room === current.room && member.room.request === current.request) ? current : null,
    )
  }, [rooms])
  const approve = (room: PeerRoom) => {
    if (!room.request) return
    if (approval?.room !== room.room || approval.request !== room.request) {
      setApproval({ room: room.room, request: room.request, value: '' })
      return
    }
    if (approval.value !== room.code) return
    onApprove(room.room, room.request)
  }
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
              {room.permission === 'edit' ? '可编辑' : '仅查看'} · {routeLabel(room, connection) ?? '等待'}
            </span>
            {room.code && <code>{room.code}</code>}
            {room.invite && (
              <button type="button" className="link" onClick={() => copyText(room.invite ?? '', '邀请链接')}>
                复制
              </button>
            )}
            {room.request && (
              <div className="collaboration-approval">
                {approval?.room === room.room && approval.request === room.request && (
                  <label>
                    <span>输入成员读出的核对码</span>
                    <input
                      aria-label="成员核对码"
                      autoComplete="off"
                      value={approval.value}
                      onChange={(event) => setApproval({ ...approval, value: event.currentTarget.value })}
                    />
                  </label>
                )}
                <button
                  type="button"
                  disabled={
                    !!approving || (approval?.room === room.room && approval.request === room.request && approval.value !== room.code)
                  }
                  className="pill primary"
                  onClick={() => approve(room)}
                >
                  {approving === room.room
                    ? '连接中…'
                    : approval?.room === room.room && approval.request === room.request
                      ? '同意'
                      : '核对'}
                </button>
              </div>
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

function SharedWorkspace({
  document,
  room,
  connection,
  update,
  draft,
  editable,
  projectName,
  onFocus,
  onChange,
  onSubmit,
  onReturn,
}: {
  document: NonNullable<PeerUpdate['document']>
  room: PeerRoom
  connection: Connection | null
  update: PeerUpdate
  draft: PeerDraft | undefined
  editable: boolean
  projectName: string
  onFocus(): void
  onChange(item: PeerItem, value: string): void
  onSubmit(): void
  onReturn(): void
}) {
  const [view, setView] = useState<SharedView>(() => {
    if (document.layout?.length) return 'canvas'
    if (document.items.some((item) => item.kind === 'script' && item.value.trim())) return 'script'
    if (document.items.some((item) => item.kind === 'shot')) return 'board'
    return document.items.some((item) => item.kind === 'cut') ? 'edit' : 'canvas'
  })
  const target = draft && document.items.find((item) => item.key === draft.key)
  const change = (item: PeerItem, value: string) => {
    if (!editable || (draft && draft.key !== item.key)) return
    onChange(item, value)
  }
  const positions = new Map(
    document.items.filter((item) => item.kind === 'position').map((item) => [item.key.slice('position:'.length), item]),
  )
  const { ready: media } = useContext(PeerAssets)
  const fields = (kinds: readonly PeerItem['kind'][]) =>
    document.items
      .filter((item) => kinds.includes(item.kind))
      .map((item) => <SharedField key={item.key} item={item} draft={draft} editable={editable} onFocus={onFocus} onChange={change} />)
  return (
    <main className="collaboration-shared" aria-label="共享工作区">
      <header className="collaboration-shared-head">
        <strong>{document.name}</strong>
        <span className="collaboration-shared-hint">访客</span>
        <RoomStatus room={room} connection={connection} />
        <span className="collaboration-local">本机：{projectName}</span>
        {draft && (
          <Status tone={draft.status === 'conflict' ? 'warn' : 'info'}>
            {draft.status === 'sent' ? '已发送' : draft.status === 'conflict' ? '有冲突' : '草稿'}
          </Status>
        )}
        {draft?.status === 'draft' && (
          <button type="button" className="pill primary" disabled={!editable} onClick={onSubmit}>
            提交
          </button>
        )}
        <button type="button" className="link" onClick={onReturn}>
          返回本机
        </button>
      </header>
      <nav className="collaboration-views" aria-label="共享视图">
        {(
          [
            ['canvas', '画布'],
            ['script', '剧本'],
            ['board', '分镜'],
            ['edit', '剪辑'],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" aria-current={view === id ? 'page' : undefined} onClick={() => setView(id)}>
            {label}
          </button>
        ))}
        <span className="collaboration-one-target">一次提交一个目标{target ? ` · ${target.name}` : ''}</span>
      </nav>
      <section className="collaboration-shared-view" data-view={view}>
        <PeerMedia
          document={document}
          room={room.room}
          projectName={projectName}
          transfer={update.transfer}
          availableMedia={update.availableMedia}
          showLayout={false}
        />
        {view === 'canvas' && (
          <>
            {document.layout?.length ? (
              <PeerLayout
                document={document}
                ready={media}
                editable={editable && !draft}
                onMove={(id, x, y) => {
                  const item = positions.get(id)
                  if (item) change(item, `${x},${y}`)
                }}
              />
            ) : (
              <p className="collaboration-note">没有画布卡片</p>
            )}
            <div className="collaboration-shared-fields">{fields(['text', 'position'])}</div>
          </>
        )}
        {view === 'script' && <div className="collaboration-shared-fields wide">{fields(['script', 'text'])}</div>}
        {view === 'board' && (
          <div className="collaboration-shared-fields wide">
            {/* A long script can be closed on its own. An unreadable story also hides its shots. */}
            {document.items.some((item) => item.kind === 'shot') ? (
              fields(['shot'])
            ) : document.items.some((item) => item.kind === 'script' && item.closed) ? (
              fields(['script'])
            ) : (
              <p className="collaboration-note">没有分镜</p>
            )}
          </div>
        )}
        {view === 'edit' && (
          <div className="collaboration-shared-fields wide">
            {document.items.some((item) => item.kind === 'cut') ? fields(['cut']) : <p className="collaboration-note">没有剪辑</p>}
          </div>
        )}
      </section>
    </main>
  )
}

const unread = ({ name }: PeerItem) => `无法读取${name}`

function SharedField({
  item,
  draft,
  editable,
  onFocus,
  onChange,
}: {
  item: PeerItem
  draft: PeerDraft | undefined
  editable: boolean
  onFocus(): void
  onChange(item: PeerItem, value: string): void
}) {
  if (item.closed) return <p role="alert">{unread(item)}</p>
  const value = draft?.key === item.key ? draft.value : item.value
  const readOnly = !editable || (!!draft && draft.key !== item.key)
  if (item.kind === 'cut')
    return <PeerCut item={item} value={value} editable={!readOnly} onChange={(next) => onChange(item, next)} onFocus={onFocus} />
  const label = item.kind === 'position' ? `${item.name}（x,y）` : item.name
  return (
    <label>
      <span>{label}</span>
      <textarea
        aria-label={label}
        rows={item.kind === 'position' ? 1 : item.kind === 'script' ? 12 : 4}
        value={value}
        readOnly={readOnly}
        onFocus={onFocus}
        onChange={(event) => onChange(item, event.currentTarget.value)}
      />
    </label>
  )
}

function PeerDocument({
  update,
  draft,
  editable,
  room,
  connected,
  localProjectName,
  onFocus,
  onChange,
}: {
  update: PeerUpdate | null
  draft: PeerDraft | undefined
  editable: boolean
  room: string
  connected: boolean
  localProjectName: string
  onFocus(): void
  onChange(item: PeerItem, value: string): void
}) {
  const document = update?.document
  if (!document) return <p className="collaboration-note">等待项目内容</p>
  return (
    <div className="collaboration-document" aria-label={document.name}>
      <h3>{document.name}</h3>
      {connected && (
        <PeerMedia
          key={room}
          document={document}
          room={room}
          projectName={localProjectName}
          transfer={update?.transfer}
          availableMedia={update?.availableMedia}
        />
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
    if (item.closed)
      return (
        <p key={item.key} role="alert">
          {unread(item)}
        </p>
      )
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
        <textarea aria-label="项目版本" value={target ? (target.closed ? unread(target) : target.value) : '项目版本已删除'} readOnly />
      </label>
    </div>
  )
}
