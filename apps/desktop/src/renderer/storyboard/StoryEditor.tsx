/**
 * Independent Script and Storyboard workspaces: replaces the old blocking dialog in place.
 * Saves only to the project through `useStory(store)`. The script never goes on the canvas; a shot gets its card there when
 * its picture is asked for on the storyboard, and stays editable afterwards.
 */
import { CommandError, equal, type ProjectDocument } from '@picreation/core'
import { activeEpisode, filmId, openFilm, readFilm, type Episode, type FilmEdit } from '@picreation/kernel/shared/film'
import { castOf, readImage } from '@picreation/kernel/shared/image'
import { withJoined } from '@picreation/kernel/shared/editCut'
import { cutWithout, shotRuns, takenOut } from '@picreation/kernel/shared/followCut'
import { canMergeShots } from '@picreation/kernel/shared/joinShots'
import { boardsOf } from '@picreation/kernel/shared/board'
import type { Worded } from '@picreation/kernel/shared/reason'
import { withNextJoined, withShotLength, withShotMoved } from '@picreation/kernel/shared/shotEdits'
import { readSeconds, shotLength, withLength } from '@picreation/kernel/shared/shotLength'
import { allCardsOf, type Version } from '@picreation/kernel/shared/shots'
import { readShots } from '@picreation/kernel/shared/shotTable'
import { referenceChoices, shotDisplayNumber, withShotAdded, withShotSplit } from '@picreation/kernel/shared/storyboard'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { send } from '../actions/commands'
import { randomId } from '../bridge'
import { alsoDeleted } from '../film/names'
import { useFilm, type FilmEditor } from '../film/project'
import { PanelButton } from '../chrome/PanelButton'
import { agentAccessLabel, listAgentTokens } from '../chrome/settings/agentTokens'
import { SidePart } from '../chrome/Part'
import { StoryHistory } from '../film/StoryHistory'
import * as icon from '../icons'
import { goTo } from '../pages'
import { openPanel, usePanel, useUnsent } from '../panels'
import { Said } from '../said'
import { chooseShot, holds, shotAmong, useStore, type Store } from '../store'
import { toast } from '../toast'
import type { ShotActions } from './boardRows'
import { BoardWorkspace, type BoardFilter } from './BoardWorkspace'
import { ConfirmBar, type Question } from './ConfirmBar'
import { newShot, useStory, type StoryShot } from './draft'
import { agentRequest, agentSelectionRequest } from './plan'
import { addScriptShots, scriptShots } from './scriptShots'
import { ScriptWorkspace, type SelectionSpan, type StoryRequestAgent } from './ScriptWorkspace'
import { reorderShots } from './shotEditing'
import { drawingCard, startCast } from './shotMakes'
import { shotRefStatus } from './shotPresentation'
import './storyEditor.css'

const SHOT_TABLE = 'shot table'

/** A replacement takes the shots' cards, bindings and clips with them. A save can give the same board new objects. */
const boardToReplace = (doc: ProjectDocument, episode: Episode, shots = episode.story.shots) => ({
  shots,
  bindings: episode.shots,
  cuts: episode.cuts,
  cards: shots.length ? allCardsOf(doc.nodes, new Set(shots.map(({ id }) => id))) : [],
})

interface Replacement {
  kind: 'split' | 'import'
  input: string
  parsed: ReturnType<typeof readShots>
  board: ReturnType<typeof boardToReplace>
}

/** Said where no answer came to a request, which the project may have. */
const UNKNOWN = '未连接，提交状态待确认'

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

export function StoryEditor({ store, mode }: { store: Store; mode: 'script' | 'board' }) {
  const backend = useStore(store, (s) => s.backend)
  const server = useStore(store, (s) => s.server)
  const mayBrowseAgents = useStore(store, (s) => holds(s, server ? 'own' : 'admin'))
  const visible = useStore(store, (s) => s.place.place === 'canvas')
  const { film, plan, change, closed, flush, linked } = useStory(store)
  const mayEdit = useStore(store, (s) => holds(s, 'edit')) && !closed
  // The episode's versions, drafts and cuts, which are records of their own, and the project with what is not saved yet.
  const records = useFilm(store)
  const { doc } = records
  const episode = activeEpisode(film)
  const documentId = useStore(store, (s) => s.documentId)
  const side = usePanel(store, 'right')

  const [scriptFocus, setScriptFocus] = useState(false)
  const [hideStills, setHideStills] = useState(false)
  const [hideNotes, setHideNotes] = useState(false)
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('all')
  const shotId = useStore(store, (s) => shotAmong(s, plan.shots)?.id ?? null)
  const [entry, setEntry] = useState<'table' | 'lines' | null>(() =>
    mode === 'board' && mayEdit && store.state.homeAction === 'board' ? 'lines' : null,
  )
  const appending = mode === 'board' && entry === 'lines'
  const [entryText, setEntryText] = useUnsent(store, appending ? `shot lines ${film.activeEpisode}` : SHOT_TABLE, '')
  const [localError, setProblem] = useState<Worded | null>(null)
  const setLocalError = (message: string) => setProblem(message ? { message } : null)
  const [busy, setBusy] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<Question | { text: string; request: Replacement } | null>(null)
  const matches = ({ kind, input, board }: Replacement, sent = false) =>
    (kind === 'split' ? input === plan.script : entry === 'table' && input === entryText) &&
    (sent || equal(board, boardToReplace(doc, episode, plan.shots)))
  // What the one page says or asks is not the other's.
  const [shown, setShown] = useState({ mode, documentId, episode: episode.id })
  if (shown.mode !== mode || shown.documentId !== documentId || shown.episode !== episode.id) {
    setShown({ mode, documentId, episode: episode.id })
    setLocalError('')
    setPendingConfirm(null)
  } else if (pendingConfirm && 'request' in pendingConfirm && (!mayEdit || busy || !matches(pendingConfirm.request))) {
    setPendingConfirm(null)
  }
  // The reply can arrive after leaving and coming back, even with the same words. Our own replacement changes the board.
  const replacing = useRef<{ request: Replacement; sent: boolean } | null>(null)
  useLayoutEffect(() => {
    return () => {
      replacing.current = null
    }
  }, [store, shown, visible, mayEdit, entry])
  useLayoutEffect(() => {
    const active = replacing.current
    if (active && !matches(active.request, active.sent)) replacing.current = null
  })
  const [requestAgents, setRequestAgents] = useState<StoryRequestAgent[] | null>(null)
  const [requestLoading, setRequestLoading] = useState(false)
  const [requestError, setRequestError] = useState('')
  const [submittedRequest, setSubmittedRequest] = useState<string | null>(null)
  // Begun with from an empty canvas, a board with no shots starts with an empty one, whose words take the keys.
  const [firstShot, setFirstShot] = useState(() =>
    mode === 'board' && mayEdit && store.state.firstShot && !appending && plan.shots.length === 0 ? newShot() : null,
  )
  useEffect(() => {
    if (store.state.firstShot) {
      store.set({ firstShot: false })
      if (firstShot && !plan.shots.length) {
        change((prev) => (prev.shots.length > 0 ? prev : { ...prev, shots: [firstShot] }))
        chooseShot(store, firstShot.id)
      }
    }
    if (firstShot && plan.shots.length) setFirstShot(null)
  }, [store, firstShot, change, plan.shots.length])

  // Both the canvas and the home shortcut can open the manuscript ready for writing.
  const [writing, setWriting] = useState(() => mode === 'script' && (store.state.writeScript || store.state.homeAction === 'script'))
  useEffect(() => {
    if (store.state.homeAction === mode) store.set({ homeAction: null })
    setWriting(false)
  }, [store, mode])

  const choices = useMemo(() => referenceChoices(doc), [doc])
  const validChoiceIds = useMemo(() => new Set(choices.map((choice) => choice.id)), [choices])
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

  // What a shot without a card starts with is of these too.
  useStore(store, (s) => s.boardPicks)
  useStore(store, (s) => s.settings)
  const refOf = (shot: StoryShot) => {
    const card = mode === 'board' ? drawingCard(doc, shot) : linked(shot.id)
    if (card === undefined) return shotRefStatus(shot, validChoiceIds, film, startCast(store, doc, episode, shot))
    const recipe = readImage(doc.nodes[card])?.recipe
    return shotRefStatus(shot, validChoiceIds, film, recipe ? castOf(doc, card, recipe, backend) : startCast(store, doc, episode, shot))
  }
  const lengthOf = (shot: StoryShot) => ({ ...shotLength(doc, shot, backend), ...shotRuns(doc, shot, backend) })

  const locateAllOnCanvas = () => {
    const cards = plan.shots.flatMap((shot) => linked(shot.id) ?? [])
    if (cards.length) goTo(store, { cards, sight: [...boardsOf(doc, episode).slice(0, 1), ...cards] })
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
    const { here } = store.operation()
    const saved = await flush()
    if (!here()) return
    if (!saved) {
      setLocalError('保存失败，未复制')
      return
    }
    const { id, name, story } = savedEpisode()
    if (episode.id !== id || story.script.slice(start, end) !== text) {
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
    void listAgentTokens(!!server).then(
      (tokens) => {
        setRequestAgents(
          tokens
            .filter(
              (token) =>
                token.scopes.includes('view') &&
                token.scopes.includes('edit') &&
                (token.expiresAt === null || token.expiresAt > Date.now()),
            )
            .map((token) => ({
              id: token.id,
              name: token.name,
              access: agentAccessLabel(token.scopes, server?.role ?? 'owner'),
              expiresAt: token.expiresAt,
            })),
        )
        setRequestLoading(false)
      },
      () => {
        setRequestError('无法读取外部 Agent')
        setRequestLoading(false)
      },
    )
  }, [mayRequestStoryboard, server])

  const changeRequest = async (change: { selection: SelectionSpan; agentId: string } | { cancel: string }): Promise<boolean> => {
    const { here } = store.operation()
    const failure = 'cancel' in change ? '保存失败，未取消' : '保存失败，未提交'
    const refuse = (message: string) => {
      setLocalError(message)
      return false
    }
    setBusy(true)
    setLocalError('')
    try {
      const saved = await flush()
      if (!here()) return false
      if (!saved) return refuse(failure)
      const current = savedEpisode()
      if (current.id !== episode.id) return refuse('剧集已切换，请重新选择')
      const id = filmId('story-request', current.id)
      let requestId: string | null = null
      let edit: FilmEdit
      if ('cancel' in change) {
        if (current.storyRequest?.id !== change.cancel) return refuse('请求已更新，请重试')
        edit = { put: [], remove: [id] }
      } else {
        const {
          agentId,
          selection: { start, end, text },
        } = change
        if (current.story.script.slice(start, end) !== text) return refuse('原文已修改，请重新选择')
        if (current.storyRequest) return refuse('已有待处理任务')
        requestId = randomId()
        const params = { id: requestId, agentId, scene: current.story.title.trim() || current.name, source: text, anchor: { start, end } }
        edit = { put: [{ id, params }], remove: [] }
      }
      const outcome = await send('film.save', edit, { ...store.operation(), id: randomId() })
      if (!here()) return false
      // The project has an unsaved request even though its file does not. `send` has reported the write failure.
      if (!outcome.ok && outcome.code !== 'unsaved')
        return refuse(outcome.code === 'stale' ? '项目已更新，请重试' : outcome.rev < 0 ? UNKNOWN : failure)
      const received = await store.received(documentId, outcome.rev)
      if (!here()) return false
      if (!received) return refuse(UNKNOWN)
      setSubmittedRequest(requestId)
      if (outcome.ok) toast(requestId ? '等待助手处理' : '已取消请求')
      return true
    } finally {
      setBusy(false)
    }
  }

  const saveStoryRequest = async ({ start, end, text }: SelectionSpan, agentId: string): Promise<boolean> => {
    if (!mayRequestStoryboard || busy || text.length > 6000) return false
    const agent = requestAgents?.find((item) => item.id === agentId)
    if (!agent || (agent.expiresAt !== null && agent.expiresAt <= Date.now())) {
      setRequestError('请选择可用的外部 Agent')
      return false
    }
    return changeRequest({ selection: { start, end, text }, agentId })
  }

  const cancelStoryRequest = async () => {
    if (mayRequestStoryboard && pendingRequest && !busy) await changeRequest({ cancel: pendingRequest.id })
  }

  const openAgentSettings = () => store.set({ place: { place: 'settings', section: 'external-agents', from: store.state.place } })

  const replaceShots = async (request: Replacement) => {
    if (!mayEdit || busy) return
    const active = { request, sent: false }
    replacing.current = active
    const operation = store.operation()
    const here = () => {
      const state = store.state
      return (
        replacing.current === active &&
        operation.here() &&
        state.workspace === mode &&
        state.place.place === 'canvas' &&
        !state.home &&
        holds(state, 'edit')
      )
    }
    const sameSource = (current: Episode) =>
      current.id === episode.id && (request.kind === 'split' ? current.story.script : store.state.unsent[SHOT_TABLE]) === request.input
    setLocalError('')
    try {
      const saved = await flush()
      if (!here()) return
      if (!saved) return setLocalError('保存失败，未替换')
      // The writer has finished, but React need not have shown what the project holds now.
      const current = savedEpisode()
      if (!sameSource(current) || !equal(request.board, boardToReplace(store.state.doc, current)))
        return setLocalError('分镜或原文已更新，请重试')
      active.sent = true
      const shots =
        request.kind === 'split' ? scriptShots(request.input, request.parsed) : request.parsed.shots.map((shot) => newShot(shot))
      const args = { episode: current.id, shots }
      const outcome = await send('shot.replace', args, store.operation())
      if (!outcome.ok) {
        if (outcome.code === 'stale' && here()) setLocalError('项目已更新，请重试')
        return
      }
      if (!(await store.received(documentId, outcome.rev)) || !here() || !sameSource(savedEpisode())) return
      if (request.kind === 'import') {
        setEntry(null)
        setEntryText('')
      }
      setBoardFilter('all')
      goTo(store, { workspace: 'board' })
    } finally {
      if (replacing.current === active) replacing.current = null
    }
  }

  const replaceShotsFromText = (input: string, kind: Replacement['kind']) => {
    if (!mayEdit || busy) return
    let parsed
    try {
      parsed = readShots(input, kind === 'split' ? 'script' : 'auto')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法读取分镜表，请检查格式'))
      return
    }
    const request = { kind, input, parsed, board: boardToReplace(doc, episode, plan.shots) }
    if (!plan.shots.length) return void replaceShots(request)
    const action = kind === 'split' ? '按行拆分' : '导入分镜'
    const lost = goesWith(plan.shots, request.board.cards.length)
    setPendingConfirm({ request, text: `${action}将替换现有 ${plan.shots.length} 个镜头${lost}，确认继续？` })
  }

  const extractSelection = (text: string, start: number, end: number, openBoard: boolean) => {
    if (!mayEdit || busy || !text.trim()) return
    const fresh: StoryShot = { ...newShot({ action: text, source: text }), anchor: { start, end } }
    const nextOrder = plan.shots.length + 1
    change((prev) => withShotAdded(prev, fresh))
    setLocalError('')
    toast(`已添加镜头 ${nextOrder}`)
    if (openBoard) {
      setBoardFilter('all')
      goTo(store, { workspace: 'board', shot: fresh.id })
    } else chooseShot(store, fresh.id)
  }

  // Pasted lines are pictures, not a replacement table or quotations from the manuscript.
  const appendLines = () => {
    if (!mayEdit || busy) return
    const added: StoryShot[] = []
    for (const line of entryText.split(/\r\n?|\n/)) {
      const action = line.trim()
      if (action) added.push(newShot({ action }))
    }
    if (!added[0]) return
    change((prev) => ({ ...prev, shots: [...prev.shots, ...added] }))
    chooseShot(store, added[0].id)
    setBoardFilter('all')
    setLocalError('')
    setEntryText('')
    setEntry(null)
  }

  const addBlankShot = (afterIndex?: number) => {
    if (!mayEdit || busy) return
    const fresh = newShot()
    change((prev) => withShotAdded(prev, fresh, afterIndex))
    setLocalError('')
    return fresh.id
  }

  const editShot = (id: string, edit: (shot: StoryShot) => StoryShot) => {
    if (!mayEdit || busy) return
    change({ ...plan, shots: plan.shots.map((shot) => (shot.id === id ? edit(shot) : shot)) })
  }

  /** Edits the shots with the cuts and the cards they are in, as one step that is saved like any other; says why if it cannot. */
  const editEpisode = (edit: Parameters<FilmEditor['changeEpisode']>[0]) => {
    if (!mayEdit || busy) return
    setLocalError('')
    try {
      void records.changeEpisode(edit)
    } catch (refusal) {
      if (!(refusal instanceof CommandError)) throw refusal
      setLocalError(refusal.message)
    }
  }

  /**
   * Has a command change a shot with its cards, once the page's own words are saved, so that undo takes both back in order.
   * False when it was refused, or the page has not heard of it. `unsaved` says what is not done while they cannot be saved.
   */
  const editShots = async (command: `shot.${string}`, args: object, unsaved: string): Promise<boolean> => {
    if (!mayEdit || busy) return false
    setLocalError('')
    const { here } = store.operation()
    const saved = await flush()
    if (!here() || savedEpisode().id !== episode.id) return false
    if (!saved) {
      setLocalError(`保存失败，${unsaved}`)
      return false
    }
    const outcome = await send(command, args, store.operation())
    if (!here()) return false
    if (!outcome.ok) {
      if (outcome.code === 'stale') setLocalError('项目已更新，请重试')
      return false
    }
    return (await store.received(documentId, outcome.rev)) && here()
  }

  const setLength = (id: string, text: string, source?: 'strip') => {
    const shot = plan.shots.find((shot) => shot.id === id)
    if (!shot) return
    if (source !== 'strip' && !lengthOf(shot).inCut) return editShot(id, (shot) => withLength(shot, text))
    const seconds = text.trim() ? readSeconds(text) : null
    if (seconds === undefined) return setLocalError(`无法识别时长「${text.trim()}」`)
    editEpisode((doc, episode) => ({ episode: withShotLength(doc, episode, id, seconds), separate: source === 'strip' }))
  }

  const reorderShot = (from: number, to: number) => {
    const shot = plan.shots[from]
    const order = reorderShots(plan.shots, from, to).map(({ id }) => id)
    const at = shot ? order.indexOf(shot.id) : from
    if (!shot || at === from) return
    // A board starts on its first shot implicitly. Keep that same shot selected if it changes position.
    if (store.state.focusShot === undefined && shotId) chooseShot(store, shotId)
    editEpisode((doc, episode) => ({ episode: withShotMoved(doc, episode, shot.id, order[at - 1] ?? null) }))
  }

  const splitBoardShot = (id: string, at: number) => {
    if (!mayEdit || busy) return
    const newId = newShot().id
    editEpisode((_, episode) => ({ episode: withShotSplit(episode, id, at, newId) }))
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
    const run = () => editEpisode((doc, episode) => withNextJoined(doc, episode, id))
    const lost = alsoGone(0, (cut) => withJoined(cut, current.id, next.id))
    if (!lost) return run()
    const numbers = `${shotDisplayNumber(current, index)} 和 ${shotDisplayNumber(next, index + 1)}`
    setPendingConfirm({ text: `合并镜头 ${numbers}${lost}？`, actionLabel: '合并', danger: true, run })
  }

  /** What is deleted besides, for the question before: `cards`, and what `change` takes out of the cuts. */
  const alsoGone = (cards: number, change: Parameters<typeof takenOut>[2]) => alsoDeleted({ cards, ...takenOut(doc, episode, change) })
  const goesWith = (shots: readonly StoryShot[], cards: number) => alsoGone(cards, (cut) => cutWithout(doc, cut, shots))

  const removeShot = (shot: StoryShot, index: number) => {
    if (!mayEdit || busy) return
    const doRemove = () => void editShots('shot.delete', { shots: [shot.id] }, '未删除')
    const others = goesWith([shot], allCardsOf(doc.nodes, new Set([shot.id])).length)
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

  const [usingVersion, setUsingVersion] = useState<ShotActions['usingVersion']>(null)
  const chooseVersion = (shot: string, version: Version) => {
    if (usingVersion) return
    const done = editShots('shot.use', { shot, card: version.card, asset: version.result.asset }, '未选用')
      .catch((error: unknown) => {
        setProblem(wordsOf(error))
        return false
      })
      .finally(() => setUsingVersion(null))
    setUsingVersion({ shot, version, done })
  }

  const question =
    pendingConfirm && 'request' in pendingConfirm
      ? { text: pendingConfirm.text, actionLabel: '确认替换', danger: true, run: () => void replaceShots(pendingConfirm.request) }
      : pendingConfirm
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
      {question && <ConfirmBar question={question} onClose={() => setPendingConfirm(null)} />}

      {localError && (
        <div className="story-banner danger" role="alert">
          <span>{localError.message}</span>
          <div className="story-banner-actions">
            <button type="button" className="icon-button small" aria-label="关闭提示" onClick={() => setLocalError('')}>
              <icon.Close size={14} />
            </button>
          </div>
          <Said text={localError.detail} />
        </div>
      )}

      <div className="story-content" inert={busy} aria-busy={busy || undefined}>
        {mode === 'script' ? (
          <ScriptWorkspace
            // Someone's undo can turn the page to another episode while a person types: the rest must not go into its script.
            key={film.activeEpisode}
            episode={film.activeEpisode}
            store={store}
            doc={doc}
            plan={plan}
            refOf={refOf}
            mayEdit={mayEdit}
            locked={busy}
            focus={scriptFocus}
            writing={writing}
            tools={tools}
            litShotId={shotId}
            importOpen={entry === 'table'}
            importedText={entryText}
            linked={linked}
            lengthOf={lengthOf}
            onChangeTitle={(title) => mayEdit && !busy && change({ ...plan, title })}
            onChangeScript={(script) => mayEdit && !busy && change({ ...plan, script })}
            onToggleFocus={() => setScriptFocus((v) => !v)}
            onToggleImport={() => setEntry(entry === 'table' ? null : 'table')}
            onChangeImported={setEntryText}
            onSplitScript={() => replaceShotsFromText(plan.script, 'split')}
            onAddShots={(additions) => {
              const [first] = additions.added
              if (!mayEdit || busy || !first) return
              change((prev) => addScriptShots(prev, additions))
              setBoardFilter('all')
              setLocalError('')
              goTo(store, { workspace: 'board', shot: first.id })
            }}
            onImportTable={() => replaceShotsFromText(entryText, 'import')}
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
            onMissingSource={setLocalError}
            onOpenBoard={() => !busy && goTo(store, { workspace: 'board' })}
          />
        ) : (
          <BoardWorkspace
            key={film.activeEpisode}
            store={store}
            doc={doc}
            plan={plan}
            film={film}
            refOf={refOf}
            choices={choices}
            validChoiceIds={validChoiceIds}
            mayEdit={mayEdit}
            applying={busy}
            hideStills={hideStills}
            hideNotes={hideNotes}
            filter={boardFilter}
            detailShotId={shotId}
            firstShotId={firstShot?.id}
            entry={entry}
            entryText={entryText}
            linked={linked}
            lengthOf={lengthOf}
            onToggleHideStills={() => setHideStills((v) => !v)}
            onToggleHideNotes={() => setHideNotes((v) => !v)}
            onChangeFilter={setBoardFilter}
            onSelectDetail={(id) => chooseShot(store, id)}
            onEntry={(next) => {
              setPendingConfirm(null)
              setEntry(next)
            }}
            onChangeEntry={setEntryText}
            onSubmitEntry={appending ? appendLines : () => replaceShotsFromText(entryText, 'import')}
            onAddShot={addBlankShot}
            onUpdateShot={(id, patch) => editShot(id, (shot) => ({ ...shot, ...patch }))}
            onSetLength={setLength}
            onMoveShot={(index, direction) => reorderShot(index, index + direction)}
            onReorderShot={reorderShot}
            onSplitShot={splitBoardShot}
            onMergeShot={mergeBoardShot}
            onRemoveShot={removeShot}
            onUse={chooseVersion}
            usingVersion={usingVersion}
            saveForVideo={flush}
            onLocateCanvas={(card) => goTo(store, { card })}
            onLocateAllCanvas={locateAllOnCanvas}
            onLocateScript={(shot) => goTo(store, { workspace: 'script', shot })}
            onBackToScript={() => !busy && goTo(store, { workspace: 'script' })}
          />
        )}
        {mode === 'script' && side && (
          <SidePart id="panel history" label="版本与建议" at={film.activeEpisode} close={() => openPanel(store, 'right', false)}>
            <StoryHistory
              // What is being written there is of the episode it was opened at.
              key={`versions ${film.activeEpisode}`}
              store={store}
              editor={records}
              story={plan}
              readOnly={!mayEdit || busy}
              onClose={() => openPanel(store, 'right', false)}
              onLocate={selectInScript}
            />
          </SidePart>
        )}
      </div>
    </div>
  )
}
