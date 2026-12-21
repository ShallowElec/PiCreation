/** The review stop between a scene and the canvas: no media is made from this dialog. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as act from '../actions'
import { holdModal, ownsKeys } from '../modal'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { agentRequest, readShots, type Shot } from './plan'
import { referenceChoices, type StoryPlan } from './apply'
import './storyEditor.css'

type DraftShot = Shot & { id: string; imageIds: string[] }

let nextDraftId = 1
const draftId = () => `shot-draft-${nextDraftId++}`

const blankShot = (number: string): DraftShot => ({
  id: draftId(),
  number,
  action: '',
  people: '',
  scene: '',
  sound: '',
  duration: '',
  references: '',
  source: '',
  imageIds: [],
})

const drafted = (shots: readonly Shot[]): DraftShot[] => shots.map((shot) => ({ ...shot, id: draftId(), imageIds: [] }))

const sameNumbers = (shots: readonly DraftShot[]): boolean => {
  const numbers = shots.map((shot) => shot.number.trim()).filter(Boolean)
  return new Set(numbers).size !== numbers.length
}

function ShotFields({ shot, update }: { shot: DraftShot; update(change: Partial<DraftShot>): void }) {
  const field = (key: keyof Shot, label: string, wide = false) => (
    <label className={wide ? 'story-field wide' : 'story-field'}>
      <span>{label}</span>
      {key === 'action' ? (
        <textarea value={shot[key]} onChange={(event) => update({ [key]: event.target.value })} />
      ) : (
        <input value={shot[key]} onChange={(event) => update({ [key]: event.target.value })} />
      )}
    </label>
  )
  return (
    <>
      {field('number', '镜号')}
      {field('action', '画面', true)}
      {field('people', '人物')}
      {field('scene', '场景')}
      {field('sound', '声音')}
      {field('duration', '时长')}
      {field('references', '参考需求', true)}
    </>
  )
}

function ReferencePicker({
  choices,
  shot,
  update,
}: {
  choices: readonly { id: string; name: string }[]
  shot: DraftShot
  update(change: Partial<DraftShot>): void
}) {
  const selected = new Set(shot.imageIds)
  const required = [shot.references, shot.people, shot.scene].filter(Boolean)
  const missing = required.length > 0 && selected.size === 0
  return (
    <div className="story-references">
      <span className={missing ? 'missing' : undefined}>
        {missing
          ? `缺参考图${required.length > 1 ? '，人物、场景待核对' : '，待核对'}`
          : selected.size
            ? `已关联 ${selected.size} 张`
            : '未要求参考图'}
      </span>
      {choices.length > 0 && (
        <label>
          <span className="sr-only">关联已有图片</span>
          <select
            aria-label={`为镜头 ${shot.number || '新镜头'} 关联已有图片`}
            value=""
            onChange={(event) => {
              const id = event.target.value
              if (id && !selected.has(id)) update({ imageIds: [...shot.imageIds, id] })
            }}
          >
            <option value="">关联已有图片</option>
            {choices
              .filter((choice) => !selected.has(choice.id))
              .map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {shot.imageIds.map((id) => {
        const choice = choices.find((item) => item.id === id)
        return (
          <button
            type="button"
            className="story-reference"
            key={id}
            onClick={() => update({ imageIds: shot.imageIds.filter((item) => item !== id) })}
          >
            {choice?.name ?? '已移除的图片'} ×
          </button>
        )
      })}
    </div>
  )
}

export function StoryEditor({ store, onApply, onClose }: { store: Store; onApply(plan: StoryPlan): Promise<void>; onClose(): void }) {
  const document = useStore(store, (state) => state.doc)
  const [title, setTitle] = useState('未命名场景')
  const [script, setScript] = useState('')
  const [imported, setImported] = useState('')
  const [shots, setShots] = useState<DraftShot[]>([])
  const [reviewing, setReviewing] = useState(false)
  const [editedReview, setEditedReview] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const heading = useId()
  const first = useRef<HTMLTextAreaElement>(null)
  const choices = useMemo(() => referenceChoices(document), [document])
  const review = reviewing && shots.length > 0
  const valid = review && shots.every((shot) => shot.number.trim() && shot.action.trim()) && !sameNumbers(shots)

  const requestClose = useCallback(() => {
    const changed = script.trim() || imported.trim() || shots.length
    if (changed && typeof window !== 'undefined' && !window.confirm('关闭会丢失这次未放到画布的剧本和分镜。确定关闭吗？')) return
    onClose()
  }, [imported, onClose, script, shots.length])
  useEffect(() => {
    const release = holdModal('story-editor', { above: true })
    first.current?.focus()
    return release
  }, [])
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && ownsKeys('story-editor') && !busy) requestClose()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [busy, requestClose])

  const update = (id: string, change: Partial<DraftShot>) => {
    setEditedReview(true)
    setShots((current) => current.map((shot) => (shot.id === id ? { ...shot, ...change } : shot)))
  }
  const moveShot = (index: number, direction: -1 | 1) => {
    setEditedReview(true)
    setShots((current) => {
      const target = index + direction
      if (target < 0 || target >= current.length) return current
      const next = [...current]
      const moved = next[index]
      const swapped = next[target]
      if (!moved || !swapped) return current
      next[index] = swapped
      next[target] = moved
      return next
    })
  }
  const reviewText = (text: string) => {
    if (editedReview && shots.length && typeof window !== 'undefined' && !window.confirm('重新拆镜会替换你刚才修改过的分镜。确定继续吗？'))
      return
    try {
      setShots(drafted(readShots(text)))
      setReviewing(true)
      setEditedReview(false)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '分镜表无法读取，请检查格式。')
    }
  }
  const copyRequest = () => {
    if (!script.trim()) return setError('先写下这一场的剧本，再复制给 Agent。')
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setError('当前页面无法访问剪贴板，请手动复制下方剧本。')
      return
    }
    void navigator.clipboard.writeText(agentRequest(script)).then(() => toast('已复制给 Agent 的拆镜请求'), act.failed)
  }
  const apply = async () => {
    if (!valid || busy) return
    setBusy(true)
    setError('')
    try {
      await onApply({ title: title.trim() || '未命名场景', script, shots })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法放到画布，请重试。')
      setBusy(false)
    }
  }

  return (
    <div
      className="story-backdrop"
      role="presentation"
      onPointerDown={(event) => event.stopPropagation()}
      onDrop={(event) => event.preventDefault()}
    >
      <section
        className="story-editor"
        role="dialog"
        aria-modal="true"
        aria-label="从故事开始"
        aria-labelledby={heading}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) requestClose()
          event.stopPropagation()
        }}
        onPaste={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <p>短片创作</p>
            <h2 id={heading}>从故事开始</h2>
          </div>
          <button type="button" className="story-close" aria-label="关闭剧本分镜" disabled={busy} onClick={requestClose}>
            ×
          </button>
        </header>
        {!review ? (
          <div className="story-compose">
            <label className="story-title">
              <span>场景名称</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如 海岛晚霞" />
            </label>
            <label className="story-script">
              <span>这一场的剧本</span>
              <textarea
                aria-label="这一场的剧本"
                ref={first}
                value={script}
                onChange={(event) => setScript(event.target.value)}
                placeholder={'人物：阿遥\n场景：海岛码头，黄昏\n阿遥提着录音机跑向灯塔。\n她说：今晚的潮声不对。'}
              />
            </label>
            <div className="story-actions">
              <button type="button" className="primary" onClick={() => reviewText(script)}>
                按行拆镜
              </button>
              <button type="button" onClick={copyRequest}>
                复制给 Agent
              </button>
            </div>
            <p className="story-help">也可让你自己的外部 Agent 按请求生成分镜表，再粘贴回来。剧本只会在你点击复制时进入剪贴板。</p>
            <label className="story-import">
              <span>粘贴分镜表</span>
              <textarea
                value={imported}
                onChange={(event) => setImported(event.target.value)}
                placeholder="粘贴 Agent 返回的表格。可用镜号、画面、人物、场景、声音、时长、参考图。"
              />
              <button type="button" disabled={!imported.trim()} onClick={() => reviewText(imported)}>
                审阅分镜表
              </button>
            </label>
          </div>
        ) : (
          <div className="story-review">
            <div className="story-review-head">
              <div>
                <label className="story-title">
                  <span>场景名称</span>
                  <input value={title} onChange={(event) => setTitle(event.target.value)} />
                </label>
                <p>逐格修改后再放到画布。这里只创建待生成的图片卡片。</p>
              </div>
              <div className="story-head-actions">
                <button
                  type="button"
                  onClick={() => {
                    setReviewing(false)
                    setError('')
                  }}
                >
                  返回剧本
                </button>
                <button type="button" className="primary" disabled={!valid || busy} onClick={() => void apply()}>
                  {busy ? '正在放到画布…' : '放到画布'}
                </button>
              </div>
            </div>
            <div className="story-shots" aria-label="可编辑的文字分镜">
              {shots.map((shot, index) => (
                <article className="story-shot" key={shot.id}>
                  <div className="story-shot-top">
                    <strong>镜头 {shot.number || '未编号'}</strong>
                    <div>
                      <button type="button" aria-label="前移镜头" disabled={index === 0} onClick={() => moveShot(index, -1)}>
                        ←
                      </button>
                      <button type="button" aria-label="后移镜头" disabled={index === shots.length - 1} onClick={() => moveShot(index, 1)}>
                        →
                      </button>
                      <button
                        type="button"
                        aria-label="删除镜头"
                        onClick={() => {
                          setEditedReview(true)
                          setShots((all) => all.filter((item) => item.id !== shot.id))
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  <div className="story-shot-fields">
                    <ShotFields shot={shot} update={(change) => update(shot.id, change)} />
                  </div>
                  <ReferencePicker choices={choices} shot={shot} update={(change) => update(shot.id, change)} />
                  {shot.source && <p className="story-source">来源：{shot.source}</p>}
                </article>
              ))}
              <button
                type="button"
                className="story-add-shot"
                onClick={() => {
                  setEditedReview(true)
                  setShots((all) => [...all, blankShot(String(all.length + 1))])
                }}
              >
                ＋ 添加镜头
              </button>
            </div>
            <footer>
              <div>
                {error && (
                  <p className="story-error" role="alert">
                    {error}
                  </p>
                )}
                {sameNumbers(shots) && <p className="story-error">镜号不能重复。</p>}
              </div>
              <span>横向滚动以查看全部镜头</span>
            </footer>
          </div>
        )}
        {error && !review && (
          <p className="story-error" role="alert">
            {error}
          </p>
        )}
      </section>
    </div>
  )
}
