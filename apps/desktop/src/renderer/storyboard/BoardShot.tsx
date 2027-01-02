import { assetUrl } from '@picreation/kernel/shared/api'
import { activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { shotVersions, type Version } from '@picreation/kernel/shared/shots'
import { useEffect, useId, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { failed } from '../actions'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { busy } from '../canvas/cardControls/run'
import { Flyout } from '../chrome/Flyout'
import * as icon from '../icons'
import { videoFromShot } from '../pages'
import { moveInMenu } from '../popover'
import type { VideoSetup } from '../state/workspace'
import { holds, useStore } from '../store'
import { toast } from '../toast'
import { BoardReferences } from './BoardReferences'
import type { BoardAccess, BoardRow, ShotActions } from './boardRows'
import type { StoryShot } from './draft'
import { ShotGeneration, type Choosing } from './ShotGeneration'
import { ShotCell, type MakeWays } from './ShotMake'
import { drawingCard, makingOf, type ShotMake } from './shotMakes'
import { resolveShotMedia, ShotThumbImage, stillUrl } from './shotPresentation'
import { runOf, ShotState } from './ShotState'
import { ShotSteps } from './ShotSteps'
import { ShotVideo } from './ShotVideo'
import { videoCard } from './videoOrder'

const SIZES = ['大远景', '远景', '全景', '中远景', '中景', '中近景', '近景', '特写', '大特写']
const MOVES = ['固定', '缓慢推镜', '拉镜', '缓慢摇镜', '跟拍', '手持']
const FIELDS = {
  number: '镜号',
  size: '景别',
  camera: '运镜',
  people: '角色',
  scene: '场景',
  sound: '声音',
  references: '参考说明',
  imageIds: '参考图',
} as const

type Field = keyof typeof FIELDS
const fields = Object.keys(FIELDS) as Field[]
export type ShotPopup = Field | 'source' | 'add' | 'parameters' | Choosing

/** In a cut somebody has edited, a change trims the clip. Commit once on leaving the field, not with every key. */
export function ShotDuration({
  row: { shot, length },
  inputRef,
  editable,
  onSetLength,
}: {
  row: BoardRow
  inputRef: Ref<HTMLInputElement>
  editable: boolean
  onSetLength: ShotActions['onSetLength']
}) {
  const [typed, setTyped] = useState<string>()
  const whyId = useId()
  const shown = lengthText(length.seconds)
  const several = length.clips > 1
  const unread = length.unread && !length.inCut
  const why = several ? `剪辑中有 ${length.clips} 个片段，请在剪辑中调整` : unread ? `无法识别，按 ${shown} 计算` : null
  return (
    <label className="shot-duration">
      <icon.Clock />
      <input
        ref={inputRef}
        aria-label="时长"
        aria-invalid={unread || undefined}
        aria-describedby={why ? whyId : undefined}
        readOnly={!editable || several}
        placeholder={shown}
        value={length.inCut ? (typed ?? shown) : length.held || unread ? shot.duration : ''}
        onChange={(event) => (length.inCut ? setTyped(event.target.value) : onSetLength(shot.id, event.target.value))}
        onBlur={() => {
          setTyped(undefined)
          if (editable && length.inCut && !several && typed !== undefined && typed.trim() !== shown) onSetLength(shot.id, typed)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
        }}
      />
      {why && <span id={whyId}>{why}</span>}
    </label>
  )
}

interface Props {
  access: BoardAccess
  film: OpenFilm
  row: BoardRow
  steps: readonly StoryShot[]
  position: number
  onStep(shot: StoryShot): void
  selected: Ref<HTMLElement>
  words: Ref<HTMLTextAreaElement>
  choices: readonly { id: string; name: string }[]
  validChoiceIds: ReadonlySet<string>
  actions: ShotActions
  make: ShotMake | undefined
  ways: MakeWays
  popup: ShotPopup
  show(popup: ShotPopup): void
  primary: boolean
}

function References({ access: { store, editable }, film, row, choices, validChoiceIds, actions }: Props) {
  const { shot, refStatus } = row
  const chosen = new Set(shot.imageIds)
  const set = (imageIds: string[]) => actions.onUpdateShot(shot.id, { imageIds })
  return (
    <section className="detail-section" aria-label="参考图">
      <div className="detail-sec-head">
        <strong>参考图</strong>
        {refStatus.validCount > 0 && <span>已关联 {refStatus.validCount} 张</span>}
        {refStatus.staleIds.length > 0 && editable && (
          <button type="button" className="story-btn xs" onClick={() => set(shot.imageIds.filter((id) => validChoiceIds.has(id)))}>
            移除失效参考图
          </button>
        )}
      </div>
      {editable && <BoardReferences store={store} film={film} row={row} />}
      {editable && choices.length > 0 && (
        <select
          aria-label="选择参考图"
          value=""
          onChange={(event) => {
            const id = event.target.value
            if (id && !chosen.has(id)) set([...shot.imageIds, id])
          }}
        >
          <option value="">选择参考图</option>
          {choices
            .filter(({ id }) => !chosen.has(id))
            .map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
        </select>
      )}
      {shot.imageIds.length ? (
        <div className="detail-ref-list">
          {shot.imageIds.map((id) => {
            const choice = choices.find((item) => item.id === id)
            return (
              <span key={id} className="detail-ref-chip">
                <span>{choice?.name ?? '图片已移除'}</span>
                {editable && (
                  <button
                    type="button"
                    aria-label={`移除参考图 ${choice?.name ?? id}`}
                    onClick={() => set(shot.imageIds.filter((item) => item !== id))}
                  >
                    <icon.Close size={14} />
                  </button>
                )}
              </span>
            )
          })}
        </div>
      ) : !choices.length && !refStatus.missing.length && !refStatus.withNames.length && !refStatus.detail ? (
        <span>项目中还没有图片</span>
      ) : null}
    </section>
  )
}

function FieldEditor({
  field,
  shot,
  editable,
  onUpdateShot,
  close,
}: {
  field: Exclude<Field, 'imageIds'>
  shot: StoryShot
  editable: boolean
  onUpdateShot: ShotActions['onUpdateShot']
  close(): void
}) {
  const id = useId()
  const options = field === 'camera' ? MOVES : field === 'size' ? SIZES : undefined
  const label = FIELDS[field]
  const set = (value: string) => onUpdateShot(shot.id, { [field]: value })
  return (
    <label className="detail-field">
      <span>{label}</span>
      {field === 'sound' ? (
        <textarea
          autoFocus
          aria-label={label}
          readOnly={!editable}
          rows={3}
          value={shot.sound}
          placeholder="对白、旁白或环境音，每句一行"
          onChange={(event) => set(event.target.value)}
        />
      ) : (
        <input
          autoFocus
          aria-label={label}
          readOnly={!editable}
          list={options ? id : undefined}
          value={shot[field] ?? ''}
          placeholder={field === 'number' ? '默认按顺序' : undefined}
          onChange={(event) => set(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) close()
          }}
        />
      )}
      {options && (
        <datalist id={id}>
          {options.map((option) => (
            <option key={option} value={option} />
          ))}
        </datalist>
      )}
    </label>
  )
}

function Tags(props: Props) {
  const {
    row: { shot, refStatus },
    access: { editable },
    actions,
    show,
    popup,
  } = props
  const tags = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const entered = (key: Field) => (key === 'imageIds' ? shot.imageIds.length > 0 || !!refStatus.withNames.length : !!shot[key]?.trim())
  const empty = fields.filter((key) => !entered(key))
  const refs = [refStatus.validCount > 0 && `${refStatus.validCount} 张`, ...refStatus.withNames].filter(Boolean).join('、')
  const warning = refStatus.warning
  const field = fields.find((key) => key === popup)
  const editing = popup === 'add' || popup === 'source' || field
  const fromAdd = popup === 'add' || (field && !entered(field) && (field !== 'imageIds' || !warning))
  const toggle = (field: ShotPopup) => show(popup === field ? null : field)
  const close = () => {
    if (tags.current?.contains(document.activeElement)) opener.current?.focus({ preventScroll: true })
    show(null)
  }
  return (
    <div ref={tags} className="shot-tags" role="group" aria-label="镜头标注">
      {fields.filter(entered).map((key) => {
        const value = key === 'imageIds' ? refs : shot[key]
        return (
          <button
            key={key}
            type="button"
            ref={popup === key ? opener : undefined}
            className="story-btn sm shot-tag"
            aria-label={FIELDS[key]}
            aria-expanded={popup === key}
            data-tip={value}
            onClick={() => toggle(key)}
          >
            {key === 'imageIds' && refStatus.withNames.length ? (
              <span>参考：{value}</span>
            ) : (
              <>
                <span>{FIELDS[key]}</span>
                <span>{value}</span>
              </>
            )}
          </button>
        )
      })}
      {shot.source.trim() && (
        <button
          type="button"
          className="story-btn sm quiet"
          ref={popup === 'source' ? opener : undefined}
          aria-expanded={popup === 'source'}
          onClick={() => toggle('source')}
        >
          原文来源
        </button>
      )}
      {warning && (
        <button
          type="button"
          ref={popup === 'imageIds' && !entered('imageIds') ? opener : undefined}
          className="shot-gap-action"
          aria-label={refStatus.missing.length ? `缺参考图：${warning}` : warning}
          aria-expanded={popup === 'imageIds'}
          data-tip={refStatus.detail ?? warning}
          onClick={() => toggle('imageIds')}
        >
          <icon.Alert />
          <span>{warning}</span>
        </button>
      )}
      {editable && empty.length > 0 && (
        <button
          type="button"
          className="story-btn sm quiet"
          ref={fromAdd ? opener : undefined}
          aria-expanded={popup === 'add'}
          onClick={() => toggle('add')}
        >
          <icon.Plus />
          添加
        </button>
      )}
      {editing && (
        <Flyout close={close}>
          {popup === 'add' ? (
            <div
              role="menu"
              aria-label="添加标注"
              onKeyDown={(event) => {
                if (moveInMenu(event.currentTarget, event.key)) event.preventDefault()
              }}
            >
              {empty.map((key, i) => (
                <button key={key} type="button" className="menu-item" autoFocus={i === 0} role="menuitem" onClick={() => show(key)}>
                  {FIELDS[key]}
                </button>
              ))}
            </div>
          ) : popup === 'source' ? (
            <section className="detail-section" aria-label="原文来源">
              <p className="detail-source-text">{shot.source}</p>
              <button type="button" className="story-btn sm" onClick={() => actions.onLocateScript(shot.id)}>
                定位原文
              </button>
            </section>
          ) : field === 'imageIds' ? (
            <References {...props} />
          ) : (
            field && (
              <FieldEditor key={field} field={field} shot={shot} editable={editable} onUpdateShot={actions.onUpdateShot} close={close} />
            )
          )}
        </Flyout>
      )}
    </div>
  )
}

/** A blocked run can ask for a chooser directly. Mount its parent first so Escape belongs to the chooser. */
function Parameters({ access: { store, doc, editable }, film, row: { shot }, popup, show }: Props) {
  const [choosing, choose] = useState<Choosing>(null)
  const open = popup === 'parameters' || popup === 'model' || popup === 'place'
  useEffect(() => choose(popup === 'model' || popup === 'place' ? popup : null), [popup])
  return (
    <div className="shot-parameters">
      <button type="button" className="story-btn sm quiet" aria-expanded={open} onClick={() => show(open ? null : 'parameters')}>
        <icon.Settings />
        参数
      </button>
      {open && (
        <Flyout close={() => show(null)}>
          <ShotGeneration
            store={store}
            doc={doc}
            episode={activeEpisode(film)}
            shot={shot}
            card={drawingCard(doc, shot)}
            mayEdit={editable}
            choosing={choosing}
            choose={choose}
          />
        </Flyout>
      )}
    </div>
  )
}

function Picture({
  row: { shot, linkedId, num },
  access: { store, doc },
  current,
  make,
}: Pick<Props, 'row' | 'access' | 'make'> & { current: Version | undefined }) {
  const media = resolveShotMedia(doc, shot, linkedId)
  const [unplayable, setUnplayable] = useState(false)
  const name = `镜头 ${num}`
  return (
    <div className="shot-picture">
      {current?.source.kind === 'video' ? (
        unplayable ? (
          <span role="alert">无法播放视频</span>
        ) : (
          <video
            controls
            preload="metadata"
            src={assetUrl(current.source.asset)}
            poster={stillUrl(current.source) ?? undefined}
            aria-label={name}
            onError={() => setUnplayable(true)}
          />
        )
      ) : current ? (
        <ShotThumbImage src={assetUrl(current.source.asset)} alt={name} fallback="暂无画面" />
      ) : media.url ? (
        <>
          <ShotThumbImage key={media.url} src={media.url} alt={name} fallback="暂无画面" />
          <span className="still-top-tag">参考图</span>
        </>
      ) : (
        <span className="story-thumb-empty">暂无画面</span>
      )}
      {(current || !linkedId) && <ShotState store={store} shot={shot.id} drawing={make?.card} className="still-corner-tag" />}
    </div>
  )
}

export function BoardShot(props: Props) {
  const {
    access: { store, doc, editable },
    row,
    film,
    actions,
    words,
    selected,
    make,
    ways,
    choices,
    steps,
    position,
    onStep,
    primary,
  } = props
  const { shot } = row
  const versions = shotVersions(doc, shot.id)
  const current = versions.find((version) => version.inUse)
  const picking = actions.usingVersion?.shot === shot.id ? actions.usingVersion : null
  const intended = picking?.version ?? current
  const still = intended?.source.kind === 'image' ? intended : undefined
  const documentId = useStore(store, (s) => s.documentId)
  const running = useStore(store, (s) => busy(runOf(s, shot.id, make?.card)))
  const starting = useStore(store, (s) => s.starting.has(makingOf(shot.id)))
  const card = still && videoCard(doc, shot.id, still.card)
  // A refusal can be the only event for a submission, with no running state before it.
  const ordered = useStore(store, (s) => !!card && s.ordered.includes(card.id))
  const [video, setVideo] = useState<string>()
  const frame = still && JSON.stringify([documentId, still.card, still.result.asset, still.source.asset])
  const expanded = !!video && video === frame && !running && !ordered && editable
  if (video && !expanded) setVideo(undefined)
  const [waiting, setWaiting] = useState(false)
  const opening = useRef(false)
  // Going back to the wall or stepping to another shot ends this visit, even if the same shot is opened again.
  useLayoutEffect(
    () => () => {
      opening.current = false
    },
    [],
  )
  const openVideo = async (from: Version, canvas?: VideoSetup) => {
    if (!editable || opening.current || starting || running) return
    opening.current = true
    setWaiting(true)
    const { here } = store.operation()
    try {
      // Leaving before shot.use gets its answer can cancel the choice itself. The canvas also reads the saved cut's length.
      if (picking && !(await picking.done)) return
      if (!opening.current || !here()) return
      const saved = await actions.saveForVideo()
      if (!opening.current || !here()) return
      if (!saved) return void toast('分镜未保存，未打开视频草稿')
      if (!holds(store.state, 'edit')) return
      const shown = shotVersions(store.state.doc, shot.id).find((version) => version.inUse)
      if (
        shown?.card !== from.card ||
        shown.result.asset !== from.result.asset ||
        (from.inUse && shown.source.asset !== from.source.asset)
      ) {
        toast('镜头画面已更改，请重新选择')
        return
      }
      if (canvas) videoFromShot(store, from.card, canvas)
      else setVideo(JSON.stringify([documentId, shown.card, shown.result.asset, shown.source.asset]))
    } finally {
      if (opening.current) setWaiting(false)
      opening.current = false
    }
  }
  const chosen = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    chosen.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current?.card, current?.result.asset])
  return (
    <article className="story-shot board-shot selected" ref={selected} aria-label="单镜" tabIndex={-1}>
      <AgentMark store={store} place={filmPiece(shot.id)} />
      <div className="shot-stage">
        <ShotSteps board shots={steps} index={position} onStep={onStep} />
        <div className="shot-screen">
          <Picture key={current?.source.asset} row={row} access={props.access} current={current} make={make} />
          {(versions.length > 0 || row.linkedId) && (
            <section className="shot-versions" aria-label="版本" aria-busy={!!picking}>
              {!versions.length && (
                <ShotState store={store} shot={shot.id} drawing={make?.card} className="story-thumb-empty" rest="暂无画面" />
              )}
              {versions.map((version, i) => {
                const url = stillUrl(version.source)
                return (
                  <button
                    key={`${version.card}:${version.result.asset}:${i}`}
                    type="button"
                    ref={version.inUse ? chosen : undefined}
                    aria-label={`版本 ${i + 1}`}
                    aria-pressed={version.inUse}
                    disabled={!editable || !!actions.usingVersion || waiting || starting}
                    onClick={() => {
                      setVideo(undefined)
                      actions.onUse(shot.id, version)
                    }}
                  >
                    {url && <ShotThumbImage key={url} src={url} alt="" fallback="暂无画面" />}
                    {version.source.kind === 'video' && <icon.Film />}
                  </button>
                )
              })}
            </section>
          )}
        </div>
      </div>
      <textarea
        ref={words}
        className="shot-text-input"
        aria-label="画面"
        aria-keyshortcuts={editable ? 'Control+Shift+Enter Meta+Shift+Enter' : undefined}
        aria-description={editable ? '在光标处拆分（Ctrl/⌘+Shift+Enter）' : undefined}
        rows={1}
        readOnly={!editable}
        value={shot.action}
        placeholder="填写画面描述"
        onChange={(event) => actions.onUpdateShot(shot.id, { action: event.target.value })}
        onKeyDown={(event) => {
          if (editable && (event.metaKey || event.ctrlKey) && event.shiftKey && event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            actions.onSplitShot(shot.id, event.currentTarget.selectionStart)
          }
        }}
      />
      {!expanded && <Tags {...props} />}
      <div className="shot-actions">
        {!expanded && (
          <>
            <Parameters {...props} />
            <ShotCell
              store={store}
              episode={film.activeEpisode}
              shot={shot.id}
              make={running && still ? undefined : make}
              video={card?.id}
              ways={ways}
              choices={choices}
              primary={primary && !still}
              offerTranslation={editable && !picking && !waiting}
            />
          </>
        )}
        {still && !running && (
          <ShotVideo
            key={frame}
            access={props.access}
            shot={shot.id}
            frame={still}
            card={card}
            actions={actions}
            primary={primary}
            expanded={expanded}
            waiting={waiting}
            open={(canvas) => void openVideo(still, canvas).catch(failed)}
            close={() => setVideo(undefined)}
          />
        )}
      </div>
    </article>
  )
}
