/** The lines of what a task came to (outcome.ts), in 「任务结果」 and in 活动 alike: each with the way there and the way back. */
import { filmPlace } from '@picreation/kernel/shared/film'
import type { ActivityChange, ActivityValue, ActivityView } from '@picreation/kernel/shared/activity'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { isPicture } from '@picreation/kernel/shared/turnCounts'
import { useState, type ReactNode } from 'react'
import * as act from '../actions'
import { showAgentNode } from '../agent/follow'
import { costsText } from '../agent/receiptText'
import { engineWay, stopOf } from '../canvas/CardControls'
import { Fixes } from '../canvas/RunStatus'
import { SettingsText } from '../chrome/settings/sections'
import * as icon from '../icons'
import { goTo } from '../pages'
import { jump } from '../places/places'
import { drafterOf, holds, useStore, type State, type Store } from '../store'
import { Chip, Status } from '../ui/labels'
import { Changed } from './Changed'
import { hasFailed, isAwaited, pictureBefore, runWord, undoOf, workOn, type Line } from './outcome'
import { isYours, keptOutside } from './tasks'
import { changedSince, isSettingBack, settingNow, undoableSetting, undoSetting } from './undoSetting'
import { changeText, fieldName, settingPlace, valueText, type Names } from './words'

/** What the words of 活动 need of the page. */
export function useNames(store: Store): Names {
  const backend = useStore(store, (s) => s.backend)
  const models = useStore(store, (s) => s.models)
  const contributions = useStore(store, (s) => s.contributions)
  return { backend, models, contributions }
}

/** Where a click on `entry` goes, or that it is gone. */
export function targetOf(
  entry: Pick<ActivityView, 'kind' | 'changes' | 'targets'>,
  nodes: State['doc']['nodes'],
): 'gone' | ((store: Store) => void) | undefined {
  if (entry.kind === 'setting') {
    const at = settingPlace(entry.changes?.[0]?.field ?? '')
    return at && ((store) => jump(store, at))
  }
  const ids = (entry.targets ?? []).map(({ id }) => id)
  if (!ids.length) return undefined
  const card = ids.find((id) => nodes[id])
  if (card === undefined) return 'gone'
  const film = filmPlace(card)
  return (store) => {
    const episode = film?.episode
    const cut = film?.type === 'cut' ? film.item : undefined
    const opened = episode && cut && { opened: { episode, cuts: { ...store.state.opened.cuts, [episode]: cut } } }
    if (film?.type === 'story' || film?.type === 'shot') showAgentNode(store, card)
    else if (film) goTo(store, { workspace: film.type === 'cut' || film.type === 'export' ? 'edit' : 'script', ...opened })
    else goTo(store, { card, cards: [card] })
  }
}

/** The question 撤销 asks where someone changed the same since, in the place of the button that asks it. */
function Since({ what, deletes, answer }: { what: string; deletes: boolean; answer(edited: 'keep' | 'replace'): void }) {
  return (
    <span className="activity-ask" role="group" aria-label="之后又改过">
      {what}
      <button type="button" className="btn small" autoFocus onClick={() => answer('keep')}>
        保留我的
      </button>
      <button type="button" className="btn small" onClick={() => answer('replace')}>
        {deletes ? '仍然删除' : '改回原来的'}
      </button>
    </span>
  )
}

/** How many cards a question names before it only counts the rest. */
const NAMED = 3

/** 「「灯塔」的提示词、步数之后又改过」, or of several cards 「「灯塔」「海鸥」之后又改过」, with the settings by theirs. */
function sinceText(edits: readonly ActivityChange[], lines: readonly Line[], names: Names): string {
  const fields = (of: readonly ActivityChange[]) => [...new Set(of.map((edit) => fieldName(edit, names)))].join('、')
  const cards = Map.groupBy(edits, ({ node, field }) => node ?? field)
  const said = [...cards].map(([id, its]) =>
    its[0]?.node === undefined ? fields(its) : `「${lines.find((line) => line.id === id)?.name || '未命名'}」`,
  )
  const [first] = edits
  if (said.length === 1) return `${said[0]}${first?.node === undefined || deletes({ edits }) ? '' : `的${fields(edits)}`}之后又改过`
  return `${said.slice(0, NAMED).join('')}${said.length > NAMED ? ` 等 ${said.length} 处` : ''}之后又改过`
}

const deletes = (since: { edits: readonly ActivityChange[] } | undefined): boolean => !!since?.edits.some(({ field }) => field === 'card')

/** 删除 of cards with pictures, which an undo keeps: a step of the person's own, that their undo takes back. */
function DeleteButton({
  store,
  ids,
  why,
  edited,
  children = '删除',
}: {
  store: Store
  ids: string[]
  why?: string | undefined
  /** What of them someone worked on since, which is told once they are gone. */
  edited?: () => Parameters<typeof act.removeCards>[2]
  children?: ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const remove = async () => {
    setBusy(true)
    // The cards are there until the page has the step, and a second press on them would be refused.
    await act.removeCards(store, ids, edited?.(), true).then(() => store.caughtUp())
    setBusy(false)
  }
  return (
    <button
      type="button"
      className="btn small"
      disabled={busy}
      aria-disabled={why !== undefined}
      data-tip={why}
      onClick={why === undefined ? () => void remove() : undefined}
    >
      <icon.Trash />
      {children}
    </button>
  )
}

function UndoButton({ why, onClick, children = '撤销' }: { why?: string | undefined; onClick(): void; children?: ReactNode }) {
  return (
    <button
      type="button"
      className="btn small"
      aria-disabled={why !== undefined}
      data-tip={why}
      onClick={why === undefined ? onClick : undefined}
    >
      <icon.Undo />
      {children}
    </button>
  )
}

/** 撤销 of the setting that `change` changed. */
export function UndoSetting({ store, change, names }: { store: Store; change: ActivityChange; names: Names }) {
  const can = useStore(store, (s) => undoableSetting(s, change))
  const since = useStore(store, (s) => changedSince(s, change))
  const now = useStore(store, (s) => settingNow(s, change.field))
  const [asking, setAsking] = useState(false)
  if (!can) return null
  if (!asking) return <UndoButton onClick={() => (since ? setAsking(true) : undoSetting(store, change))} />
  const is = valueText(change.field, now === undefined ? undefined : { value: now }, names)
  return (
    <Since
      what={is === undefined ? '之后又改过' : `之后又改过，现在是「${is}」`}
      deletes={false}
      answer={(edited) => {
        setAsking(false)
        if (edited === 'replace') undoSetting(store, change)
      }}
    />
  )
}

/** 撤销 of what `task` did to one card, or for one it made that has a picture by now 删除, as an undo keeps that. */
function UndoCard({ store, task, line, names }: { store: Store; task: string; line: Line; names: Names }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const openRequests = useStore(store, (s) => s.openRequests)
  const isKept = useStore(store, (s) => !!s.keptCards.get(task)?.includes(line.id))
  const [since, setSince] = useState<act.Since>()
  const undo = undoOf(line, { doc, runs, openRequests })
  if (!undo || isKept) return null
  if (undo === 'delete') return <DeleteButton store={store} ids={[line.id]} />
  if (undo !== true) return <UndoButton why={undo.why} onClick={() => undefined} />
  const what = { task, cards: [line.id] }
  if (!since) return <UndoButton onClick={() => void act.undoTask(store, what).then(setSince)} />
  return (
    <Since
      what={sinceText(since.edits, [line], names)}
      deletes={deletes(since)}
      answer={(choice) => {
        setSince(undefined)
        void act.undoTask(store, { ...what, edited: { choice, rev: since.rev } }).then(setSince)
      }}
    />
  )
}

/** 换回原图, for a picture the task's run took the place of, while the card still shows the new one and has the old one. */
function PictureBack({ store, line }: { store: Store; line: Line }) {
  const at = useStore(store, (s) => {
    const before = pictureBefore(line, s.doc)
    return before && !before.back ? before.at : undefined
  })
  if (at === undefined) return null
  return <UndoButton onClick={() => void act.setCurrent(store, line.id, at)}>换回原图</UndoButton>
}

/** The one way on from the failed run of `line`: its first fix, or where what keeps the card from running is mended. */
function WayOn({ store, line }: { store: Store; line: Line }) {
  const run = useStore(store, (s) => s.runs.get(line.id))
  const plugins = useStore(store, (s) => s.plugins.plugins)
  // Any of what may keep it from running can change, and the button is asked for only where one failed.
  useStore(store, (s) => s)
  if (run?.state === 'failed' && run.fixes?.length)
    return <Fixes store={store} run={run} most={1} onFix={(index, said) => void act.applyFix(store, line.id, index, said)} />
  const stop = stopOf(store, line.id)
  if (!stop || typeof stop === 'string' || !('fix' in stop) || (stop.fix !== 'key' && stop.fix !== 'engine')) return null
  const { label, at } = engineWay(plugins, stop)
  return (
    <button type="button" className="chip" onClick={() => jump(store, at)}>
      {label}
    </button>
  )
}

function LineRow({ store, task, line, names, mine }: Omit<LinesProps, 'lines' | 'own'> & { line: Line; mine: boolean }) {
  const { id, changes, came, picture, run, call, setting, outside } = line
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const nodes = useStore(store, (s) => s.doc.nodes)
  const busy = useStore(store, (s) => !outside && s.runs.get(id)?.state === 'running')
  const isBack = useStore(store, (s) => !!setting && mine && !!changes[0] && isSettingBack(s, changes[0]))
  const isKept = useStore(store, (s) => task !== undefined && !!s.keptCards.get(task)?.includes(id))
  const hasOldPicture = useStore(store, (s) => !!pictureBefore(line, s.doc)?.back)
  const target = outside
    ? run && targetOf(run, nodes)
    : targetOf({ kind: setting ? 'setting' : 'edit', changes, targets: [{ id, name: '' }] }, nodes)
  const [change] = changes
  const action = call ?? run
  const did = [
    came === 'new' ? '新建' : came === 'deleted' ? '删除' : '',
    line.unlisted ? '已修改' : '',
    line.made ? (picture?.before ? '换了画面' : '新画面') : '',
    call?.materialsKept ? `已保留 ${call.materialsKept} 项素材` : '',
    action && keptOutside(action) ? '不能在这里撤销' : '',
    line.kept || isKept ? '保留了之后的修改' : '',
  ].filter(Boolean)
  const word = busy ? '正在生成' : runWord(line)
  const failed = !busy && hasFailed(line)
  const name = setting && change ? changeText(change, names) : line.name || '未命名'
  return (
    <li className="task-line">
      {(isPicture(picture?.before) || isPicture(picture?.after)) && <Pictures change={{ field: 'picture', ...picture }} more={0} />}
      <div className="task-line-what">
        <strong>{name}</strong>
        {did.length > 0 && <span className="activity-line">{did.join('，')}</span>}
        {!setting && <Changed changes={changes} names={names} />}
        {failed && run?.reason && (
          <span className="activity-line">
            <SettingsText store={store} text={run.reason} />
          </span>
        )}
      </div>
      <span className="activity-side">
        {word && <Status tone={word === '正在生成' || word === '进行中' ? 'info' : word === '已取消' ? 'neutral' : 'warn'}>{word}</Status>}
        {(line.undone || isBack) && <Chip>已撤销</Chip>}
        {hasOldPicture && <Chip>已换回原图</Chip>}
        {target === 'gone' && came !== 'deleted' && !line.undone && <Chip>已删除</Chip>}
        {line.cost.some(({ amount }) => amount > 0) && <span className="activity-cost">{costsText(line.cost, false)}</span>}
        {failed && !outside && mayRun && target !== 'gone' && <WayOn store={store} line={line} />}
        {typeof target === 'function' && (
          <button type="button" className="btn small" onClick={() => target(store)}>
            <icon.Eye />
            查看
          </button>
        )}
        {setting
          ? mine && change && <UndoSetting store={store} change={change} names={names} />
          : mayEdit && (
              <>
                <PictureBack store={store} line={line} />
                {task !== undefined && <UndoCard store={store} task={task} line={line} names={names} />}
              </>
            )}
      </span>
    </li>
  )
}

/** Whether what `line` was before is known here: of a setting, only the person's own record says so. */
const isMine = (line: Line, own: ReadonlySet<ActivityView>) => line.entries.every((entry) => own.has(entry))

interface LinesProps {
  store: Store
  /** What an undo names the task by (`undoIdOf`); none where its calls are steps of their own. */
  task: string | undefined
  lines: readonly Line[]
  names: Names
  own: ReadonlySet<ActivityView>
}

export function Lines({ store, task, lines, names, own }: LinesProps) {
  if (!lines.length) return null
  return (
    <ul className="task-lines" aria-label="改了什么">
      {lines.map((line) => (
        <LineRow key={line.id} store={store} task={task} line={line} names={names} mine={isMine(line, own)} />
      ))}
    </ul>
  )
}

/**
 * 全部撤销: all the task did to the project as one step, the pictures its runs took the place of too, and each setting it
 * changed, asking once about what was changed since. What the person chose to keep of one card before stays, and is not
 * asked about again. Where all there is to take back are cards it made, some with pictures, 全部删除 deletes them instead, as
 * an undo would keep those, and says after it which of them someone worked on. Nothing where nothing of it can go back.
 */
export function UndoAll({
  store,
  task,
  lines,
  own,
  project,
}: Omit<LinesProps, 'names' | 'task'> & {
  task: string
  /** The project's entries, which say what people did to its cards. */
  project: readonly ActivityView[]
}) {
  const state = useStore(store, (s) => s)
  const names = useNames(store)
  /** What was changed since: of the cards, and which of the settings. */
  const [asked, setAsked] = useState<{ cards: act.Since | undefined; settings: ActivityChange[] }>()
  const kept = state.keptCards.get(task) ?? []
  const left = holds(state, 'edit') ? lines.filter(({ id, outside }) => !outside && !kept.includes(id)) : []
  const undos = left.flatMap((line) => undoOf(line, state) ?? [])
  const some = undos.includes(true) || left.some((line) => pictureBefore(line, state.doc)?.back === false)
  const settings = lines.flatMap(({ setting, changes, entries: of }) =>
    setting && changes[0] && of.every((entry) => own.has(entry)) && undoableSetting(state, changes[0]) ? [changes[0]] : [],
  )
  const [stopped] = undos.flatMap((undo) => (typeof undo === 'object' ? [undo.why] : []))
  const what = { task, ...(kept.length ? { cards: left.flatMap(({ id, setting }) => (setting ? [] : [id])) } : {}), all: true }
  const cards = left.filter((line) => undoOf(line, state) || pictureBefore(line, state.doc)?.back === false)
  if (undos.includes('delete') && !settings.length && cards.every(({ id, came }) => came === 'new' && !filmPlace(id))) {
    const ids = cards.map(({ id }) => id)
    const making = ids.some((id) => isAwaited(state, id)) ? '正在生成' : undefined
    const edited = () => {
      const { entries, ...work } = workOn(ids, project, state.doc)
      return { ...work, mine: entries.every((entry) => isYours(entry, drafterOf(state))) }
    }
    return (
      <DeleteButton store={store} ids={ids} why={making} edited={edited}>
        全部删除
      </DeleteButton>
    )
  }
  if (!some && !settings.length && !stopped) return null
  if (asked)
    return (
      <Since
        what={sinceText([...(asked.cards?.edits ?? []), ...asked.settings], lines, names)}
        deletes={deletes(asked.cards)}
        answer={(choice) => {
          setAsked(undefined)
          if (choice === 'replace') for (const change of asked.settings) undoSetting(store, change)
          if (!asked.cards) return
          const again = act.undoTask(store, { ...what, edited: { choice, rev: asked.cards.rev } })
          void again.then((cards) => cards && setAsked({ cards, settings: [] }))
        }}
      />
    )
  const undo = async () => {
    const cards = some ? await act.undoTask(store, what) : undefined
    const since = settings.filter((change) => changedSince(store.state, change))
    for (const change of settings) if (!since.includes(change)) undoSetting(store, change)
    if (cards || since.length) setAsked({ cards, settings: since })
  }
  return (
    <UndoButton why={some || settings.length ? undefined : stopped} onClick={() => void undo()}>
      全部撤销
    </UndoButton>
  )
}

export function Pictures({ change: { before, after }, more }: { change: ActivityChange; more: number }) {
  return (
    <span className="activity-pictures">
      {before && <Picture value={before} label="之前" />}
      {before && after && <span aria-hidden="true">→</span>}
      {after && <Picture value={after} label="之后" />}
      {more > 0 && <span className="activity-more">+{more}</span>}
    </span>
  )
}

/** A picture's thumbnail; an empty frame once its file is gone from the project, or for a sound, which has none. */
function Picture({ value, label }: { value: ActivityValue; label: string }) {
  const [gone, setGone] = useState(false)
  if (!isPicture(value) || gone)
    return <span className="activity-picture" role="img" aria-label={`${label}（${isPicture(value) ? '图片已删除' : '无预览图'}）`} />
  return <img className="activity-picture" src={thumbUrl(value.asset)} alt={label} loading="lazy" onError={() => setGone(true)} />
}
