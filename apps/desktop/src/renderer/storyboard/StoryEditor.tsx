/**
 * Independent Script and Storyboard workspaces: replaces the old blocking dialog in place.
 * Saves only to the project through `useStory(store)` and creates ordinary unrun canvas cards only when the user
 * triggers 「添加到画布」, keeping the script and shot list editable afterwards.
 */
import type { ProjectDocument } from '@picreation/core'
import { activeEpisode, filmId, openFilm, readFilm, type FilmEdit, type OpenFilm } from '@picreation/kernel/shared/film'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { kindOf, readImage, shownResult, stillOf } from '@picreation/kernel/shared/image'
import { withJoined } from '@picreation/kernel/shared/editCut'
import { cutWithout, shotRuns, takenOut } from '@picreation/kernel/shared/followCut'
import { canMergeShots } from '@picreation/kernel/shared/joinShots'
import { readSeconds, shotLength, withLength } from '@picreation/kernel/shared/shotLength'
import { allCardsOf, shotShows, type Version } from '@picreation/kernel/shared/shots'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { send } from '../actions/commands'
import { randomId } from '../bridge'
import { toWorld } from '../canvas/camera'
import type { View } from '../canvas/view'
import { useFilm } from '../film/project'
import { SaveProblem } from '../film/ProjectTools'
import { PanelButton } from '../chrome/PanelButton'
import { agentAccessLabel, listAgentTokens } from '../chrome/settings/ExternalAgents'
import { shotSettings } from '../film/shotSettings'
import { StoryHistory } from '../film/StoryHistory'
import * as icon from '../icons'
import { goTo } from '../pages'
import { openPanel, usePanel, useUnsent } from '../panels'
import { chooseShot, holds, shotAmong, useStore, type Store } from '../store'
import { toast } from '../toast'
import { boardsOf, referenceChoices } from './apply'
import { BoardWorkspace, type BoardFilter, type BoardLayout } from './BoardWorkspace'
import { newShot, useStory, type StoryShot } from './draft'
import { agentRequest, agentSelectionRequest, readShots } from './plan'
import { ScriptWorkspace, type SelectionSpan, type StoryRequestAgent } from './ScriptWorkspace'
import { reorderShots, splitShot } from './shotEditing'
import './storyEditor.css'

const THUMB_WIDTH: ThumbWidth = 512

interface ShotMedia {
  kind: 'linked' | 'linked-pending' | 'ref' | 'none'
  url: string | null
  nodeId?: string
  name?: string
}

interface PendingConfirm {
  text: string
  actionLabel: string
  danger?: boolean
  run(): void
}

interface ShotRefStatus {
  validCount: number
  staleIds: string[]
  checkedNames: string[]
  missingNames: string[]
  olderNames: string[]
  needsAttention: boolean
  label: string
}

/** Display number for a shot: explicit number when given, otherwise its 1-based position in the list. */
export const shotDisplayNumber = (shot: Pick<StoryShot, 'number'>, index: number): string => shot.number.trim() || String(index + 1)

/** Evaluates a shot's reference picture state, catching both missing references and removed/invalid canvas image ids. */
export function shotRefStatus(shot: StoryShot, validIds: ReadonlySet<string>, film?: OpenFilm): ShotRefStatus {
  const staleIds = shot.imageIds.filter((id) => !validIds.has(id))
  const validCount = shot.imageIds.length - staleIds.length
  const settings = film ? shotSettings(film, shot) : []
  const visualSettings = settings.filter((setting) => setting.entity.kind !== 'voice')
  const checkedNames = visualSettings.map((setting) => setting.entity.name)
  const missingNames = visualSettings.filter((setting) => setting.missingPicture).map((setting) => setting.entity.name)
  const olderNames = visualSettings.filter((setting) => setting.stale).map((setting) => setting.entity.name)
  const wantsRef = Boolean(shot.references.trim() || shot.people.trim() || shot.scene.trim())
  const labels = [
    ...(staleIds.length > 0 ? ['参考图已失效'] : []),
    ...(missingNames.length > 0 ? [`缺${missingNames.join('、')}参考`] : []),
    ...(olderNames.length > 0 ? [`${olderNames.join('、')}旧版`] : []),
    ...(visualSettings.length === 0 && validCount === 0 && !staleIds.length && wantsRef ? ['缺参考图'] : []),
  ]
  return { validCount, staleIds, checkedNames, missingNames, olderNames, needsAttention: labels.length > 0, label: labels.join(' · ') }
}

/** What stands for `source` when small; null for a video without a poster. */
export function stillUrl({ kind, asset, poster }: FilmSource): string | null {
  const still = kind === 'image' ? asset : poster
  return still === undefined ? null : thumbUrl(still, THUMB_WIDTH)
}

/**
 * Resolves the real thumbnail and canvas link state for a shot without inventing placeholder media.
 * Priority: what the shot shows > valid reference picture preview > ungenerated linked card > empty.
 */
export function resolveShotMedia(doc: ProjectDocument, shot: StoryShot, linkedNodeId: string | undefined): ShotMedia {
  const shows = shotShows(doc, shot.id)
  const url = shows && stillUrl(shows.source)
  if (url) return { kind: 'linked', url, nodeId: shows.card, name: shows.source.name }
  for (const id of shot.imageIds) {
    const picture = readImage(doc.nodes[id])
    const shown = picture && shownResult(picture)
    const still = shown && kindOf(shown) === 'image' ? stillOf(shown) : null
    if (picture && still) {
      return { kind: 'ref', url: thumbUrl(still, THUMB_WIDTH), nodeId: linkedNodeId ?? id, name: picture.name }
    }
  }
  const linkedPicture = linkedNodeId ? readImage(doc.nodes[linkedNodeId]) : null
  if (linkedNodeId && linkedPicture) {
    return { kind: 'linked-pending', url: null, nodeId: linkedNodeId, name: linkedPicture.name }
  }
  return { kind: 'none', url: null }
}

/**
 * Finds the exact character range of `shot.source` inside `script`.
 * Prefers `shot.anchor` only when that exact slice still matches `shot.source`; otherwise searches for the whole
 * `shot.source` text (closest to the original anchor). Returns null whenever the source was edited or removed.
 */
export function findSourceRange(script: string, shot: Pick<StoryShot, 'source' | 'anchor'>): { start: number; end: number } | null {
  const source = shot.source
  if (!source) return null
  if (shot.anchor && shot.anchor.start >= 0 && shot.anchor.end > shot.anchor.start && shot.anchor.end <= script.length) {
    if (script.slice(shot.anchor.start, shot.anchor.end) === source) return shot.anchor
  }
  let best = -1
  let bestDist = Infinity
  const prefer = shot.anchor?.start ?? 0
  let from = 0
  while (from <= script.length) {
    const idx = script.indexOf(source, from)
    if (idx === -1) break
    const dist = Math.abs(idx - prefer)
    if (dist < bestDist) {
      best = idx
      bestDist = dist
    }
    from = idx + 1
  }
  return best >= 0 ? { start: best, end: best + source.length } : null
}

/** Whether a shot's source quote was modified or deleted from the current script (including empty script). */
export const isSourceChanged = (script: string, shot: Pick<StoryShot, 'source' | 'anchor'>): boolean =>
  Boolean(shot.source) && findSourceRange(script, shot) === null

/** Keyed thumbnail image that falls back cleanly to a quiet empty label when a thumbnail fails to load. */
export function ShotThumbImage({ src, alt, fallback }: { src: string; alt: string; fallback: string }) {
  const [broken, setBroken] = useState(false)
  if (broken) return <span className="story-thumb-empty">{fallback}</span>
  return <img className="story-thumb-img" src={src} alt={alt} draggable={false} onError={() => setBroken(true)} />
}

const hasShotData = (shot: StoryShot): boolean =>
  Boolean(
    shot.number.trim() ||
    shot.action.trim() ||
    shot.people.trim() ||
    shot.scene.trim() ||
    shot.sound.trim() ||
    shot.duration.trim() ||
    shot.references.trim() ||
    shot.source.trim() ||
    shot.size?.trim() ||
    shot.camera?.trim() ||
    shot.imageIds.length,
  )

export function StoryEditor({ store, mode, view }: { store: Store; mode: 'script' | 'board'; view?: Pick<View, 'camera' | 'viewport'> }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const onServer = useStore(store, (s) => Boolean(s.server))
  const mayBrowseAgents = useStore(store, (s) => holds(s, onServer ? 'own' : 'admin'))
  const visible = useStore(store, (s) => s.place.place === 'canvas')
  const { film, plan, change, status, error, flush, reload, apply, linked } = useStory(store)
  // The episode's versions, takes and drafts, which are records of their own.
  const records = useFilm(store)
  const side = usePanel(store, 'right')

  const [scriptFocus, setScriptFocus] = useState(false)
  const [showAnchors, setShowAnchors] = useState(false)
  const [locateShotId, setLocateShotId] = useState<string | null>(null)
  const [boardLayout, setBoardLayout] = useState<BoardLayout>('read')
  const [hideStills, setHideStills] = useState(false)
  const [hideNotes, setHideNotes] = useState(false)
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('all')
  const shotId = useStore(store, (s) => shotAmong(s, plan.shots)?.id ?? null)
  const [rulerOpen, setRulerOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importedText, setImportedText] = useUnsent(store, 'shot table', '')
  const [localError, setLocalError] = useState('')
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  // What the one page says or asks is not the other's.
  const [shownMode, setShownMode] = useState(mode)
  if (shownMode !== mode) {
    setShownMode(mode)
    setLocalError('')
    setPendingConfirm(null)
  }
  /** While the page sends an edit of its own, nothing in it takes a press or a key. */
  const [sending, setBusy] = useState(false)
  /**
   * While 版本与建议 saves, the script takes no words, which it would write over, but keeps the keys. With the connection
   * lost there is no telling when that ends, so the script is free again.
   */
  const [keeping, setKeeping] = useState(false)
  const online = useStore(store, (s) => s.online)
  const busy = sending || (keeping && online)
  const [requestAgents, setRequestAgents] = useState<StoryRequestAgent[] | null>(null)
  const [requestLoading, setRequestLoading] = useState(false)
  const [requestError, setRequestError] = useState('')
  const [submittedRequest, setSubmittedRequest] = useState<string | null>(null)
  // Begun with from an empty canvas, a board with no shots starts with an empty one, whose words take the keys.
  const [firstShot] = useState(() => (store.state.firstShot && plan.shots.length === 0 ? newShot() : null))
  useEffect(() => {
    store.set({ firstShot: false })
    if (firstShot) change((prev) => (prev.shots.length > 0 ? prev : { ...prev, shots: [firstShot] }))
  }, [store, firstShot, change])

  // Begun with from the canvas, which says where its cards go (`storyAt`), the script takes the keys as it opens.
  const [writing, setWriting] = useState(() => mode === 'script' && store.state.storyAt !== null)
  useEffect(() => setWriting(false), [])

  const choices = useMemo(() => referenceChoices(doc), [doc])
  const validChoiceIds = useMemo(() => new Set(choices.map((choice) => choice.id)), [choices])
  const episode = activeEpisode(film)
  const pendingRequest = episode.storyRequest
  const requestStale = Boolean(
    pendingRequest &&
    (plan.script.slice(pendingRequest.anchor.start, pendingRequest.anchor.end) !== pendingRequest.source ||
      (plan.title.trim() || episode.name) !== pendingRequest.scene),
  )
  const mayRequestStoryboard = mayEdit && mayBrowseAgents

  useEffect(() => {
    if (!submittedRequest || pendingRequest) return
    if (episode.suggestions?.some((suggestion) => suggestion.requestId === submittedRequest)) toast('分镜候选已返回')
    setSubmittedRequest(null)
  }, [episode.suggestions, pendingRequest, submittedRequest])

  const lengthOf = (shot: StoryShot) => ({ ...shotLength(doc, shot, backend), ...shotRuns(doc, shot, backend) })

  const locateAllOnCanvas = () => {
    const cards = plan.shots.flatMap((shot) => linked(shot.id) ?? [])
    if (cards.length) void goTo(store, { cards, sight: boardsOf(doc, cards) })
  }

  const applyToCanvas = async () => {
    if (!mayEdit || busy) return
    setBusy(true)
    setLocalError('')
    setPendingConfirm(null)
    const at = store.state.storyAt ?? (view ? toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 }) : { x: 0, y: 0 })
    try {
      const { frame, pictures } = await apply(at)
      // The header can have taken the person elsewhere meanwhile, where they stay. The frame, for its name, the script and
      // the notes show with the pictures.
      if (store.state.workspace === 'board') await goTo(store, { cards: pictures, sight: [frame] })
    } catch (reason) {
      setLocalError((reason instanceof Error && reason.message) || '添加到画布失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const copyAgentRequest = () => {
    if (!plan.script.trim()) {
      setLocalError('请先输入剧本')
      return
    }
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setLocalError('无法访问剪贴板，请手动复制剧本')
      return
    }
    setLocalError('')
    void navigator.clipboard.writeText(agentRequest(plan.script)).then(
      () => toast('指令已复制'),
      () => setLocalError('复制失败，请手动复制剧本'),
    )
  }

  /** The episode open as the project has it by now, which this render may not show yet. */
  const savedEpisode = () => activeEpisode(openFilm(readFilm(store.state.doc.nodes).film, store.state.opened))

  const copySelectionForAgent = async ({ start, end, text }: { start: number; end: number; text: string }) => {
    if (text.length > 6000) {
      setLocalError('选区不能超过 6000 个字符')
      return
    }
    setLocalError('')
    if (!(await flush())) {
      setLocalError('保存失败，未复制')
      return
    }
    const { id, name, story } = savedEpisode()
    if (story.script.slice(start, end) !== text) {
      setLocalError('剧本已更新，请重新选择')
      return
    }
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setLocalError('无法访问剪贴板，请手动复制')
      return
    }
    try {
      await navigator.clipboard.writeText(
        agentSelectionRequest({
          episodeId: id,
          scene: story.title.trim() || name,
          anchor: { start, end },
          source: text,
        }),
      )
      toast('已复制选区指令')
    } catch {
      setLocalError('复制失败，请手动复制')
    }
  }

  const loadRequestAgents = useCallback(() => {
    if (!mayRequestStoryboard) return
    setRequestLoading(true)
    setRequestAgents(null)
    setRequestError('')
    void listAgentTokens(onServer).then(
      (tokens) => {
        setRequestAgents(
          tokens
            .filter(
              (token) =>
                token.scopes.includes('view') &&
                token.scopes.includes('edit') &&
                (token.expiresAt === null || token.expiresAt > Date.now()),
            )
            .map((token) => ({ id: token.id, name: token.name, access: agentAccessLabel(token.scopes), expiresAt: token.expiresAt })),
        )
        setRequestLoading(false)
      },
      () => {
        setRequestError('无法读取外部 Agent')
        setRequestLoading(false)
      },
    )
  }, [mayRequestStoryboard, onServer])

  const saveStoryRequest = async (selection: SelectionSpan, agentId: string): Promise<boolean> => {
    if (!mayRequestStoryboard || busy || selection.text.length > 6000) return false
    const agent = requestAgents?.find((item) => item.id === agentId)
    if (!agent || (agent.expiresAt !== null && agent.expiresAt <= Date.now())) {
      setRequestError('请选择可用的外部 Agent')
      return false
    }
    setBusy(true)
    setLocalError('')
    try {
      if (!(await flush())) {
        setLocalError('保存失败，未提交')
        return false
      }
      const current = savedEpisode()
      if (current.story.script.slice(selection.start, selection.end) !== selection.text) {
        setLocalError('原文已修改，请重新选择')
        return false
      }
      if (current.id !== episode.id) {
        setLocalError('剧集已切换，请重新选择')
        return false
      }
      if (current.storyRequest) {
        setLocalError('已有待处理任务')
        return false
      }
      const request = {
        id: randomId(),
        agentId,
        scene: current.story.title.trim() || current.name,
        source: selection.text,
        anchor: { start: selection.start, end: selection.end },
      }
      const edit: FilmEdit = { put: [{ id: filmId('story-request', current.id), params: request }], remove: [] }
      const { rev, documentId } = store.state
      const outcome = await send('film.save', edit, undefined, rev, documentId)
      if (!outcome.ok) {
        setLocalError(outcome.code === 'stale' ? '项目已更新，请重试' : '保存失败，未提交')
        return false
      }
      if (!(await store.received(documentId, outcome.rev))) {
        setLocalError('未连接，提交状态待确认')
        return false
      }
      setSubmittedRequest(request.id)
      toast('等待助手处理')
      return true
    } finally {
      setBusy(false)
    }
  }

  const cancelStoryRequest = async () => {
    if (!mayRequestStoryboard || !pendingRequest || busy) return
    setBusy(true)
    setLocalError('')
    try {
      if (!(await flush())) {
        setLocalError('保存失败，未取消')
        return
      }
      const current = savedEpisode()
      if (current.storyRequest?.id !== pendingRequest.id) {
        setLocalError('请求已更新，请重试')
        return
      }
      const edit: FilmEdit = { put: [], remove: [filmId('story-request', current.id)] }
      const { rev, documentId } = store.state
      const outcome = await send('film.save', edit, undefined, rev, documentId)
      if (!outcome.ok) {
        setLocalError(outcome.code === 'stale' ? '项目已更新，请重试' : '保存失败，未取消')
        return
      }
      if (!(await store.received(documentId, outcome.rev))) {
        setLocalError('未连接，提交状态待确认')
        return
      }
      setSubmittedRequest(null)
      toast('已取消请求')
    } finally {
      setBusy(false)
    }
  }

  const openAgentSettings = () => store.set({ place: { place: 'settings', section: 'external-agents', from: store.state.place } })

  const copyLocalScript = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setLocalError('无法访问剪贴板，请手动复制剧本')
      return
    }
    setLocalError('')
    void navigator.clipboard.writeText(plan.script).then(
      () => toast('已复制本地剧本'),
      () => setLocalError('复制失败，请手动复制剧本'),
    )
  }

  const replaceShotsFromText = (text: string, sourceKind: 'split' | 'import') => {
    if (!mayEdit || busy) return
    let parsed
    try {
      parsed = readShots(text).shots
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : '无法读取分镜表，请检查格式')
      return
    }
    const commit = async () => {
      if (!(await editShots('shot.replace', { episode: episode.id, shots: parsed.map((shot) => newShot(shot)) }))) return
      if (sourceKind === 'import') {
        setImportOpen(false)
        setImportedText('')
      }
      store.set({ workspace: 'board' })
    }
    if (plan.shots.length > 0) {
      setPendingConfirm({
        text: `${sourceKind === 'split' ? '按行拆分' : '导入分镜'}将替换现有 ${plan.shots.length} 个镜头${goesWith(plan.shots)}，确认继续？`,
        actionLabel: '确认替换',
        danger: true,
        run: () => void commit(),
      })
      return
    }
    void commit()
  }

  const extractSelection = (text: string, start: number, end: number, openBoard: boolean) => {
    if (!mayEdit || busy || !text.trim()) return
    const fresh: StoryShot = { ...newShot({ action: text, source: text }), anchor: { start, end } }
    const nextOrder = plan.shots.length + 1
    change((prev) => ({ ...prev, shots: [...prev.shots, fresh] }))
    chooseShot(store, fresh.id)
    setLocalError('')
    toast(`已添加镜头 ${nextOrder}`)
    if (openBoard) store.set({ workspace: 'board' })
  }

  const addBlankShot = (afterIndex?: number) => {
    if (!mayEdit || busy) return
    const fresh = newShot()
    change((prev) => {
      const next = [...prev.shots]
      const at = afterIndex === undefined ? next.length : Math.min(next.length, afterIndex + 1)
      next.splice(at, 0, fresh)
      return { ...prev, shots: next }
    })
    setLocalError('')
  }

  const editShot = (id: string, edit: (shot: StoryShot) => StoryShot) => {
    if (!mayEdit || busy) return
    change((prev) => ({ ...prev, shots: prev.shots.map((shot) => (shot.id === id ? edit(shot) : shot)) }))
  }

  /**
   * Has a command change a shot with its cards and its clips, once the page's own words are saved, so that undo takes both
   * back in order. False when it was refused, or the page has not heard of it.
   */
  const editShots = async (command: `shot.${string}`, args: object): Promise<boolean> => {
    if (!mayEdit || busy || !(await flush())) return false
    setLocalError('')
    const { documentId } = store.state
    const outcome = await send(command, args)
    return outcome.ok && store.received(documentId, outcome.rev)
  }

  const setLength = (id: string, text: string) => {
    const shot = plan.shots.find((shot) => shot.id === id)
    if (!shot || !lengthOf(shot).inCut) return editShot(id, (shot) => withLength(shot, text))
    const seconds = text.trim() ? readSeconds(text) : null
    if (seconds === undefined) return setLocalError(`无法识别时长「${text.trim()}」`)
    void editShots('shot.setLength', { shot: id, seconds })
  }

  const reorderShot = (from: number, to: number) => {
    const shot = plan.shots[from]
    const order = reorderShots(plan.shots, from, to).map(({ id }) => id)
    const at = shot ? order.indexOf(shot.id) : from
    if (shot && at !== from) void editShots('shot.move', { shot: shot.id, after: order[at - 1] ?? null })
  }

  const splitBoardShot = (id: string, at: number) => {
    if (!mayEdit || busy) return
    const newId = newShot().id
    change((prev) => {
      const index = prev.shots.findIndex((shot) => shot.id === id)
      const current = prev.shots[index]
      if (!current || index < 0) return prev
      const split = splitShot(current, at, newId)
      if (!split) return prev
      const shots = [...prev.shots]
      shots.splice(index, 1, split.before, split.after)
      return { ...prev, shots }
    })
    setLocalError('')
  }

  const mergeBoardShot = (id: string) => {
    if (!mayEdit || busy) return
    const index = plan.shots.findIndex((shot) => shot.id === id)
    const current = plan.shots[index]
    const next = plan.shots[index + 1]
    if (!current || !next) {
      setLocalError('没有下一镜可合并')
      return
    }
    const checked = canMergeShots(current, next)
    if (!checked.ok) {
      setLocalError(checked.reason)
      return
    }
    const run = () => void editShots('shot.join', { shot: id })
    const lost = alsoGone(0, (cut) => withJoined(cut, current.id, next.id))
    if (!lost) return run()
    const numbers = `${shotDisplayNumber(current, index)} 和 ${shotDisplayNumber(next, index + 1)}`
    setPendingConfirm({ text: `合并镜头 ${numbers}${lost}？`, actionLabel: '合并', danger: true, run })
  }

  /** What is deleted besides, for the question before: `cards`, and what `change` takes out of the cuts. */
  const alsoGone = (cards: number, change: Parameters<typeof takenOut>[2]) => {
    const { clips, sounds, captions } = takenOut(doc, episode, change)
    const gone = Object.entries({ 张卡片: cards, 个剪辑片段: clips, 段声音: sounds, 条字幕: captions })
    const said = gone.flatMap(([what, count]) => (count ? `${count} ${what}` : []))
    return said.length ? `，同时删除 ${said.join('、').replace(/、([^、]+)$/, '和 $1')}` : ''
  }
  const goesWith = (shots: readonly StoryShot[]) =>
    alsoGone(allCardsOf(doc.nodes, new Set(shots.map(({ id }) => id))).length, (cut) => cutWithout(doc, cut, shots))

  const removeShot = (shot: StoryShot, index: number) => {
    if (!mayEdit || busy) return
    const doRemove = () => void editShots('shot.delete', { shots: [shot.id] })
    const others = goesWith([shot])
    if (others || hasShotData(shot)) {
      setPendingConfirm({
        text: `删除镜头 ${shotDisplayNumber(shot, index)}${others}？`,
        actionLabel: '删除',
        danger: true,
        run: doRemove,
      })
      return
    }
    doRemove()
  }

  const chooseVersion = (shot: string, { card, result }: Version) => editShots('shot.use', { shot, card, asset: result.asset })

  const locateShotInScript = (shot: string) => {
    setLocateShotId(shot)
    void goTo(store, { workspace: 'script', shot })
  }

  const askReloadConflict = () => {
    setPendingConfirm({
      text: '加载项目版本将替换本地未保存改动，确认继续？',
      actionLabel: '确认加载',
      danger: true,
      run: () => {
        setLocalError('')
        reload()
      },
    })
  }

  const drafts = episode.suggestions?.length ?? 0
  const tools = (
    <PanelButton className="story-btn sm" side="right" open={side} set={(open) => openPanel(store, 'right', open)}>
      <icon.Clock />
      <span>版本与建议</span>
      {drafts > 0 && <b>{drafts}</b>}
    </PanelButton>
  )
  const selectInScript = (start: number, end: number) => {
    const textarea = document.querySelector<HTMLTextAreaElement>('.script-shell textarea[aria-label="剧本"]')
    textarea?.focus()
    textarea?.setSelectionRange(start, end)
  }

  return (
    <div className="story-workspace">
      {records.status === 'conflict' && <SaveProblem editor={records} />}
      {status === 'conflict' && (
        <div className="story-banner warn" role="alert">
          <span>{error || '项目中的剧本和分镜已在别处更新，本地修改已保留'}</span>
          <div className="story-banner-actions">
            <button type="button" className="story-btn sm" onClick={copyLocalScript}>
              复制本地剧本
            </button>
            <button type="button" className="story-btn sm warn" onClick={askReloadConflict}>
              加载项目版本
            </button>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <div className="story-banner confirm" role="alert">
          <span>{pendingConfirm.text}</span>
          <div className="story-banner-actions">
            <button type="button" className="story-btn sm" onClick={() => setPendingConfirm(null)}>
              取消
            </button>
            <button
              type="button"
              className={pendingConfirm.danger ? 'story-btn sm danger' : 'story-btn sm primary'}
              onClick={() => {
                const run = pendingConfirm.run
                setPendingConfirm(null)
                run()
              }}
            >
              {pendingConfirm.actionLabel}
            </button>
          </div>
        </div>
      )}

      {localError && (
        <div className="story-banner danger" role="alert">
          <span>{localError}</span>
          <div className="story-banner-actions">
            <button type="button" className="icon-button small" aria-label="关闭提示" onClick={() => setLocalError('')}>
              <icon.Close size={14} />
            </button>
          </div>
        </div>
      )}

      <div className="story-content" inert={sending} aria-busy={busy || undefined}>
        {mode === 'script' ? (
          <ScriptWorkspace
            // Someone's undo can turn the page to another episode while a person types: the rest must not go into its script.
            key={film.activeEpisode}
            store={store}
            doc={doc}
            plan={plan}
            film={film}
            validChoiceIds={validChoiceIds}
            mayEdit={mayEdit}
            locked={busy}
            focus={scriptFocus}
            writing={writing}
            showAnchors={showAnchors}
            tools={tools}
            litShotId={shotId}
            locateShotId={locateShotId}
            importOpen={importOpen}
            importedText={importedText}
            linked={linked}
            lengthOf={lengthOf}
            onChangeTitle={(title) => mayEdit && !busy && change((prev) => ({ ...prev, title }))}
            onChangeScript={(script) => mayEdit && !busy && change((prev) => ({ ...prev, script }))}
            onToggleFocus={() => setScriptFocus((v) => !v)}
            onToggleAnchors={() => setShowAnchors((v) => !v)}
            onToggleImport={() => setImportOpen((v) => !v)}
            onChangeImported={setImportedText}
            onSplitScript={() => replaceShotsFromText(plan.script, 'split')}
            onImportTable={() => replaceShotsFromText(importedText, 'import')}
            onCopyRequest={copyAgentRequest}
            onCopySelection={copySelectionForAgent}
            requestEnabled={mayRequestStoryboard}
            requestPending={Boolean(pendingRequest)}
            requestStale={requestStale}
            requestAgents={requestAgents}
            requestLoading={requestLoading}
            requestError={requestError}
            visible={visible}
            onLoadAgents={loadRequestAgents}
            onSubmitRequest={saveStoryRequest}
            onCancelRequest={() => void cancelStoryRequest()}
            onManageAgents={openAgentSettings}
            onExtract={extractSelection}
            onLitShot={(id) => chooseShot(store, id)}
            onLocated={() => setLocateShotId(null)}
            onMissingSource={setLocalError}
            onOpenBoard={() => !busy && store.set({ workspace: 'board' })}
          />
        ) : (
          <BoardWorkspace
            store={store}
            doc={doc}
            plan={plan}
            film={film}
            choices={choices}
            validChoiceIds={validChoiceIds}
            mayEdit={mayEdit}
            applying={busy}
            layout={boardLayout}
            hideStills={hideStills}
            hideNotes={hideNotes}
            filter={boardFilter}
            detailShotId={shotId}
            detailOpen={side}
            firstShotId={firstShot?.id}
            rulerOpen={rulerOpen}
            importOpen={importOpen}
            importedText={importedText}
            linked={linked}
            lengthOf={lengthOf}
            onChangeLayout={setBoardLayout}
            onToggleHideStills={() => setHideStills((v) => !v)}
            onToggleHideNotes={() => setHideNotes((v) => !v)}
            onChangeFilter={setBoardFilter}
            onSelectDetail={(id) => chooseShot(store, id)}
            onDetail={(open) => openPanel(store, 'right', open)}
            onToggleRuler={() => setRulerOpen((v) => !v)}
            onToggleImport={() => setImportOpen((v) => !v)}
            onChangeImported={setImportedText}
            onImportTable={() => replaceShotsFromText(importedText, 'import')}
            onAddShot={addBlankShot}
            onUpdateShot={(id, patch) => editShot(id, (shot) => ({ ...shot, ...patch }))}
            onSetLength={setLength}
            onMoveShot={(index, direction) => reorderShot(index, index + direction)}
            onReorderShot={reorderShot}
            onSplitShot={splitBoardShot}
            onMergeShot={mergeBoardShot}
            onRemoveShot={removeShot}
            onUse={(shot, version) => void chooseVersion(shot, version)}
            onApply={() => void applyToCanvas()}
            onLocateCanvas={(card) => void goTo(store, { card })}
            onLocateAllCanvas={locateAllOnCanvas}
            onLocateScript={locateShotInScript}
            onBackToScript={() => !busy && store.set({ workspace: 'script' })}
          />
        )}
        {mode === 'script' && side && (
          <StoryHistory
            // What is being written there is of the episode it was opened at.
            key={`versions ${film.activeEpisode}`}
            store={store}
            editor={records}
            story={plan}
            readOnly={!mayEdit || sending || keeping}
            onSaving={setKeeping}
            onClose={() => openPanel(store, 'right', false)}
            onLocate={selectInScript}
          />
        )}
      </div>
    </div>
  )
}
