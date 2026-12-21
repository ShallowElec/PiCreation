/** The review stop between a scene and the canvas: no media is made from this dialog. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { holdModal, ownsKeys } from '../modal'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { agentRequest, hasContent, readShots, type Shot } from './plan'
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
      {field('references', '参考说明', true)}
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
  const missing = !selected.size && (shot.references || shot.people || shot.scene)
  return (
    <div className="story-references">
      <span className={missing ? 'missing' : undefined}>
        {missing ? '缺参考图' : selected.size ? `已关联 ${selected.size} 张` : '无参考图'}
      </span>
      {choices.length > 0 && (
        <label>
          <span className="sr-only">选择参考图</span>
          <select
            aria-label={`为镜头 ${shot.number || '新镜头'} 选择参考图`}
            value=""
            onChange={(event) => {
              const id = event.target.value
              if (id && !selected.has(id)) update({ imageIds: [...shot.imageIds, id] })
            }}
          >
            <option value="">选择参考图</option>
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
            {choice?.name ?? '图片已移除'} ×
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
  const importId = useId()
  const first = useRef<HTMLTextAreaElement>(null)
  const choices = useMemo(() => referenceChoices(document), [document])
  const review = reviewing && shots.length > 0
  const issue = shots.some((shot) => !shot.number.trim())
    ? '请填写镜号'
    : sameNumbers(shots)
      ? '镜号重复，请修改'
      : shots.some((shot) => !hasContent(shot))
        ? '请填写画面或声音'
        : ''
  const valid = review && !issue

  const requestClose = useCallback(() => {
    const changed = script.trim() || imported.trim() || shots.length
    if (changed && typeof window !== 'undefined' && !window.confirm('关闭后将丢失未保存的剧本和分镜。确定关闭？')) return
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
    if (editedReview && shots.length && typeof window !== 'undefined' && !window.confirm('将替换已编辑的分镜。继续？')) return
    try {
      setShots(drafted(readShots(text)))
      setReviewing(true)
      setEditedReview(false)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法读取分镜表，请检查格式')
    }
  }
  const copyRequest = () => {
    if (!script.trim()) return setError('请先输入剧本')
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setError('无法访问剪贴板，请手动复制剧本')
      return
    }
    setError('')
    void navigator.clipboard.writeText(agentRequest(script)).then(
      () => toast('指令已复制'),
      () => setError('复制失败，请手动复制剧本'),
    )
  }
  const apply = async () => {
    if (!valid || busy) return
    setBusy(true)
    setError('')
    try {
      await onApply({ title: title.trim() || '未命名场景', script, shots })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '添加到画布失败，请重试')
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
        aria-label="剧本与分镜"
        aria-labelledby={heading}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) requestClose()
          event.stopPropagation()
        }}
        onPaste={(event) => event.stopPropagation()}
      >
        <header>
          <h2 id={heading}>剧本与分镜</h2>
          <button type="button" className="story-close" aria-label="关闭" disabled={busy} onClick={requestClose}>
            ×
          </button>
        </header>
        {!review ? (
          <div className="story-compose">
            <label className="story-title">
              <span>场景名称</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="未命名场景" />
            </label>
            <label className="story-script">
              <span>剧本</span>
              <textarea
                aria-label="剧本"
                ref={first}
                value={script}
                onChange={(event) => setScript(event.target.value)}
                placeholder={'人物：阿遥\n场景：海岛码头，黄昏\n阿遥提着录音机跑向灯塔。\n她说：今晚的潮声不对。'}
              />
            </label>
            <div className="story-actions">
              <button type="button" className="primary" onClick={() => reviewText(script)}>
                按行拆分
              </button>
              <button type="button" onClick={copyRequest}>
                复制指令
              </button>
            </div>
            <p className="story-help">点击「复制指令」才会复制剧本。粘贴到外部 Agent 获取分镜表。</p>
            <div className="story-import">
              <label htmlFor={importId}>粘贴分镜表</label>
              <textarea
                id={importId}
                value={imported}
                onChange={(event) => setImported(event.target.value)}
                placeholder="支持 Markdown 表格或从表格软件复制的内容"
              />
              <button type="button" disabled={!imported.trim()} onClick={() => reviewText(imported)}>
                导入分镜
              </button>
            </div>
            {error && (
              <p className="story-error" role="alert">
                {error}
              </p>
            )}
          </div>
        ) : (
          <div className="story-review">
            <div className="story-review-head">
              <div>
                <label className="story-title">
                  <span>场景名称</span>
                  <input value={title} onChange={(event) => setTitle(event.target.value)} />
                </label>
                <p>只添加卡片，不自动生成图片</p>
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
                  {busy ? '添加中…' : '添加到画布'}
                </button>
              </div>
            </div>
            {(issue || error) && (
              <p className="story-error" role="alert">
                {issue || error}
              </p>
            )}
            <div className="story-shots" aria-label="分镜列表">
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
          </div>
        )}
      </section>
    </div>
  )
}
