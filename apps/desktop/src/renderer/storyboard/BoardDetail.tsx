import { activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import type { ShotRuns } from '@picreation/kernel/shared/followCut'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { shotVersions, type Version } from '@picreation/kernel/shared/shots'
import { useId, useState, type Ref } from 'react'
import { SidePanel } from '../chrome/SidePanel'
import * as icon from '../icons'
import { Chip, Status } from '../ui/labels'
import { BoardReferences } from './BoardReferences'
import type { BoardAccess, BoardRow, ShotActions } from './boardRows'
import type { StoryShot } from './draft'
import { ShotGeneration, type Choosing } from './ShotGeneration'
import { ShotThumbImage, stillUrl } from './shotPresentation'
import { ShotState } from './ShotState'
import { ShotSteps } from './ShotSteps'

const SHOT_SIZES = ['大远景', '远景', '全景', '中远景', '中景', '中近景', '近景', '特写', '大特写']
const CAM_MOVES = ['固定', '缓慢推镜', '拉镜', '缓慢摇镜', '跟拍', '手持']

/**
 * How long a shot runs in a cut somebody has edited. Another length trims its clip there, so it is taken once it is entered
 * and not with every key. For several clips there is no one length to set.
 */
function CutLength({
  runs: { seconds, clips },
  inputRef,
  readOnly,
  onSet,
}: {
  runs: ShotRuns
  inputRef: Ref<HTMLInputElement>
  readOnly: boolean
  onSet(text: string): void
}) {
  const [typed, setTyped] = useState<string>()
  const severalId = useId()
  const shown = lengthText(seconds)
  const several = clips > 1
  return (
    <>
      <input
        ref={inputRef}
        aria-label="时长"
        aria-describedby={several ? severalId : undefined}
        readOnly={readOnly || several}
        value={typed ?? shown}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={() => {
          setTyped(undefined)
          if (typed !== undefined && typed.trim() !== shown) onSet(typed)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
        }}
      />
      {several && <span id={severalId}>{`剪辑中有 ${clips} 个片段，请在剪辑中调整`}</span>}
    </>
  )
}

export interface DetailActions extends ShotActions {
  /** `text` as typed; none has the shot be as long as its words again. */
  onSetLength(id: string, text: string): void
  onUse(shotId: string, version: Version): void
}

export function BoardDetail({
  access: { store, doc, mayEdit, editable },
  film,
  row,
  steps,
  duration,
  choosing,
  choose,
  choices,
  validChoiceIds,
  actions: { onDetail, onSelectDetail, onUpdateShot, onSetLength, onUse, onLocateCanvas, onLocateScript, onRemoveShot },
}: {
  access: BoardAccess
  film: OpenFilm
  row: BoardRow | undefined
  steps: readonly StoryShot[]
  duration: Ref<HTMLInputElement>
  /** The chooser of 生成 that is open. */
  choosing: Choosing
  choose(what: Choosing): void
  choices: readonly { id: string; name: string }[]
  validChoiceIds: ReadonlySet<string>
  actions: DetailActions
}) {
  const sizesId = useId()
  const movesId = useId()
  const unreadId = useId()
  const closeDetail = () => onDetail(false)
  if (!row)
    return (
      <SidePanel label="镜头详情" name="镜头详情" close={closeDetail}>
        <span className="detail-muted">未选择镜头</span>
      </SidePanel>
    )
  const { shot: detailShot, index: detailIndex, num, linkedId, refStatus, length } = row
  const position = steps[detailIndex] === detailShot ? detailIndex : steps.findIndex((shot) => shot === detailShot)
  const versions = linkedId ? shotVersions(doc, detailShot.id) : []
  const selectedRefs = new Set(detailShot.imageIds)

  return (
    <SidePanel
      label="镜头详情"
      name={`镜头 ${num}`}
      icon={<ShotSteps board shots={steps} index={position} onStep={(shot) => onSelectDetail(shot.id)} />}
      close={closeDetail}
    >
      <div className="detail-grid-2">
        <h3 className="detail-group">拍摄参数</h3>
        <label className="detail-field">
          <span>镜号</span>
          <input
            aria-label="镜号"
            placeholder="默认按顺序"
            readOnly={!mayEdit}
            value={detailShot.number}
            onChange={(event) => onUpdateShot(detailShot.id, { number: event.target.value })}
          />
        </label>
        <label className="detail-field">
          <span>时长</span>
          {length.inCut ? (
            <CutLength
              key={detailShot.id}
              inputRef={duration}
              runs={length}
              readOnly={!mayEdit}
              onSet={(text) => onSetLength(detailShot.id, text)}
            />
          ) : (
            <input
              ref={duration}
              aria-label="时长"
              aria-invalid={length.unread || undefined}
              aria-describedby={length.unread ? unreadId : undefined}
              placeholder={lengthText(length.seconds)}
              readOnly={!mayEdit}
              value={length.held || length.unread ? detailShot.duration : ''}
              onChange={(event) => onSetLength(detailShot.id, event.target.value)}
            />
          )}
          {length.unread && !length.inCut && <span id={unreadId}>{`无法识别，按 ${lengthText(length.seconds)} 计算`}</span>}
        </label>
        <label className="detail-field">
          <span>景别</span>
          <input
            aria-label="景别"
            placeholder="选填"
            readOnly={!mayEdit}
            list={sizesId}
            value={detailShot.size ?? ''}
            onChange={(event) => onUpdateShot(detailShot.id, { size: event.target.value })}
          />
          <datalist id={sizesId}>
            {SHOT_SIZES.map((option) => (
              <option key={option} value={option} />
            ))}
          </datalist>
        </label>
        <label className="detail-field">
          <span>运镜</span>
          <input
            aria-label="运镜"
            placeholder="选填"
            readOnly={!mayEdit}
            list={movesId}
            value={detailShot.camera ?? ''}
            onChange={(event) => onUpdateShot(detailShot.id, { camera: event.target.value })}
          />
          <datalist id={movesId}>
            {CAM_MOVES.map((option) => (
              <option key={option} value={option} />
            ))}
          </datalist>
        </label>
        <h3 className="detail-group">画面与声音</h3>
        <label className="detail-field">
          <span>角色</span>
          <input
            aria-label="角色"
            placeholder="选填"
            readOnly={!mayEdit}
            value={detailShot.people}
            onChange={(event) => onUpdateShot(detailShot.id, { people: event.target.value })}
          />
        </label>
        <label className="detail-field">
          <span>场景</span>
          <input
            aria-label="场景"
            placeholder="选填"
            readOnly={!mayEdit}
            value={detailShot.scene}
            onChange={(event) => onUpdateShot(detailShot.id, { scene: event.target.value })}
          />
        </label>
        <label className="detail-field full">
          <span>声音</span>
          <textarea
            aria-label="声音"
            rows={2}
            placeholder="对白、旁白或环境音，每句一行"
            readOnly={!mayEdit}
            value={detailShot.sound}
            onChange={(event) => onUpdateShot(detailShot.id, { sound: event.target.value })}
          />
        </label>
        <h3 className="detail-group">参考素材</h3>
        <label className="detail-field full">
          <span>参考说明</span>
          <input
            aria-label="参考说明"
            placeholder="选填"
            readOnly={!mayEdit}
            value={detailShot.references}
            onChange={(event) => onUpdateShot(detailShot.id, { references: event.target.value })}
          />
        </label>
      </div>

      <section className="detail-section" aria-label="参考图">
        <div className="detail-sec-head">
          <span>参考图</span>
          {refStatus.staleIds.length > 0 ? (
            <div className="story-inline-row">
              <Status tone="warn">参考图已失效</Status>
              {editable && (
                <button
                  type="button"
                  className="story-btn xs warn"
                  onClick={() => onUpdateShot(detailShot.id, { imageIds: detailShot.imageIds.filter((id) => validChoiceIds.has(id)) })}
                >
                  移除失效参考图
                </button>
              )}
            </div>
          ) : refStatus.needsAttention ? (
            <Status tone="warn">{refStatus.label}</Status>
          ) : refStatus.validCount > 0 ? (
            <Chip>已关联 {refStatus.validCount} 张</Chip>
          ) : (
            !refStatus.withNames.length && !refStatus.unsupported && <span className="detail-muted">无参考图</span>
          )}
          {refStatus.withNames.length > 0 && <Chip>参考：{refStatus.withNames.join('、')}</Chip>}
          {refStatus.unsupported && <Status tone="warn">不支持参考图</Status>}
        </div>
        {mayEdit && <BoardReferences store={store} film={film} row={row} />}
        {editable && choices.length > 0 && (
          <select
            aria-label="选择参考图"
            value=""
            onChange={(event) => {
              const id = event.target.value
              if (id && !selectedRefs.has(id)) onUpdateShot(detailShot.id, { imageIds: [...detailShot.imageIds, id] })
            }}
          >
            <option value="">选择参考图</option>
            {choices
              .filter((choice) => !selectedRefs.has(choice.id))
              .map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.name}
                </option>
              ))}
          </select>
        )}
        {detailShot.imageIds.length > 0 && (
          <div className="detail-ref-list">
            {detailShot.imageIds.map((id) => {
              const choice = choices.find((item) => item.id === id)
              return (
                <span key={id} className="detail-ref-chip">
                  <span>{choice?.name ?? '图片已移除'}</span>
                  {mayEdit && (
                    <button
                      type="button"
                      aria-label={`移除参考图 ${choice?.name ?? id}`}
                      onClick={() => onUpdateShot(detailShot.id, { imageIds: detailShot.imageIds.filter((item) => item !== id) })}
                    >
                      ×
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        )}
      </section>

      <ShotGeneration
        key={detailShot.id}
        store={store}
        doc={doc}
        episode={activeEpisode(film)}
        shot={detailShot}
        card={linkedId}
        mayEdit={mayEdit}
        choosing={choosing}
        choose={choose}
      />

      {linkedId && (
        <section className="detail-section" aria-label="版本">
          <div className="detail-sec-head">
            <span>版本</span>
            <button
              type="button"
              className="story-btn xs quiet"
              onClick={() => onLocateCanvas(versions.find((version) => version.inUse)?.card ?? linkedId)}
            >
              在画布中查看
            </button>
          </div>
          {versions.length > 0 ? (
            <div className="detail-versions">
              {versions.map((version, i) => {
                const still = stillUrl(version.source)
                return (
                  <button
                    key={version.card + version.result.asset}
                    type="button"
                    aria-label={`版本 ${i + 1}`}
                    aria-pressed={version.inUse}
                    disabled={!editable}
                    onClick={() => onUse(detailShot.id, version)}
                  >
                    {still ? <ShotThumbImage src={still} alt="" fallback="暂无画面" /> : <icon.Film />}
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="detail-linked-card">
              <ShotState store={store} shot={detailShot.id} className="story-thumb-empty" rest="暂无画面" />
            </div>
          )}
        </section>
      )}

      {detailShot.source.trim() && (
        <section className="detail-section" aria-label="原文来源">
          <div className="detail-sec-head">
            <span>原文来源</span>
            <button type="button" className="story-btn xs quiet" onClick={() => onLocateScript(detailShot.id)}>
              定位原文
            </button>
          </div>
          <p className="detail-source-text">{detailShot.source}</p>
        </section>
      )}

      {mayEdit && (
        <div className="detail-danger-foot">
          <button type="button" className="story-btn sm danger" onClick={() => onRemoveShot(detailShot, detailIndex)}>
            <icon.Trash />
            <span>删除镜头</span>
          </button>
        </div>
      )}
    </SidePanel>
  )
}
