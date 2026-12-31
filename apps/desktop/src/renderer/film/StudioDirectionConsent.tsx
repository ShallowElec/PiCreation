import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { equal } from '@picreation/core'
import {
  directionBatch,
  directionCalls,
  directionScript,
  maxDirectionCalls,
  type DirectionEvidence,
} from '@picreation/kernel/shared/directionEvidence'
import { activeCut } from '@picreation/kernel/shared/film'
import { money } from '@picreation/kernel/shared/image'
import { mediaKindOf, VISUAL_ID } from '@picreation/kernel/shared/mediaId'
import type { FilmRange } from '@picreation/kernel/shared/productionFields'
import { endOf, filmLength, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { api, randomId } from '../bridge'
import { closesOnEscape } from '../modal'
import { useStore } from '../store'
import { timecode } from './assemble'
import { creationTarget, modelBlock } from './creationJob'
import { finishModel } from './finishJob'
import { productionBlock, type StudioTab } from './productionJob'

interface Props {
  view: StudioTab
  range: FilmRange
  refs?: string[]
  label?: string
  /** `range` and `refs` are those sent, whatever is marked or chosen since. */
  /** `cut` is the one it saw, with the pictures that played then. */
  onEvidence?(evidence: DirectionEvidence, range: FilmRange, refs: string[], cut: Cut): void
}

const noRefs: string[] = []

function prepare(view: StudioTab, range: FilmRange, refs: string[], maxCalls: number) {
  const blocked = modelBlock(view.store.state)
  if (blocked) throw new Error(blocked)
  const model = finishModel(view.store.state)
  if (!model) throw new Error('请先在「设置 › Agent」中登录并选择模型。')
  if (refs.length > 8) throw new Error('联网分析最多附带 8 份素材，请减少候选。')
  const played = playedCut(view.cut)
  if (range.start < 0 || range.start >= range.end || range.end > filmLength(played)) throw new Error('请重新标记入出点。')
  const clips = played.clips.filter((clip) => clip.start < range.end && endOf(clip) > range.start)
  if (clips.some(({ source }) => !source || !VISUAL_ID.test(source.asset) || mediaKindOf(source.asset) !== source.kind))
    throw new Error('所选镜头缺少画面，请先补齐素材或调整入出点。')
  const names = refs.map((ref) => {
    const source = view.media.find((item) => item.ref === ref)?.source
    if (!source || source.kind === 'audio') throw new Error('请重新选择图片或视频。')
    return `${source.kind === 'video' ? '视频' : '图片'} · ${source.name}`
  })
  if (!maxCalls) throw new Error('请在主轨有画面的位置标记入出点。')
  return { target: creationTarget(view), model, maxCalls, range, refs, names, count: clips.length }
}

type Plan = ReturnType<typeof prepare> & { lines?: ReturnType<typeof directionScript> }

function invalid(plan: Plan, view: StudioTab) {
  const { state } = view.store
  return (
    productionBlock(plan.target, view) ||
    modelBlock(state) ||
    (!equal(plan.model, finishModel(state)) && '模型或费用设置已变更，请重新确认。') ||
    ''
  )
}

/** The host saves and rechecks the edit before starting a task. Bind the recipient and the extra media to the same consent. */
export function StudioDirectionConsent({ view, range, refs = noRefs, label = '小派看画面 · 联网', onEvidence }: Props) {
  const [plan, show] = useState<Plan>()
  const [problem, tell] = useState('')
  const launch = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // Until it is sent it is for what is marked and chosen now; once sent, for what it was sent with.
  const moved = plan && (!equal(range, plan.range) || !equal(refs, plan.refs)) ? '发送范围已变更，请重新确认。' : ''
  const stale = useStore(view.store, () => (plan ? invalid(plan, view) || moved : ''))
  const { start, end } = range
  const maxCalls = useMemo(() => directionCalls(view.cut, { start, end }, refs), [view.cut, start, end, refs])
  const limit = (maxDirectionCalls - 1) * directionBatch - refs.length
  const blocked =
    stale ||
    view.blocked ||
    (maxCalls > maxDirectionCalls
      ? `本次联网最多看 ${limit} 镜${refs.length ? `（已留出 ${refs.length} 份参考素材）` : ''}。用 I / O 标记入出点后可分段发送，本地分析仍可处理整片。`
      : '')
  const disabled = view.busy || view.readOnly || !!blocked
  const latest = useRef(view)
  useLayoutEffect(() => {
    latest.current = view
  })
  const opened = !!plan
  useLayoutEffect(() => {
    if (opened) {
      heading.current?.focus({ preventScroll: true })
      heading.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [opened])
  const back = () => {
    tell('')
    show(undefined)
    launch.current?.focus({ preventScroll: true })
  }
  const open = () => {
    tell('')
    try {
      show(prepare(view, range, refs, maxCalls))
    } catch (error) {
      tell(wordsOf(error, '未能确定发送范围').message)
    }
  }
  const toggleScript = (checked: boolean) => {
    if (!plan) return
    tell('')
    try {
      const lines = checked ? directionScript(view.cut, view.episode, plan.range) : []
      if (checked && !lines.length) tell('该范围没有可附带的文字。')
      show({ ...plan, lines })
    } catch (error) {
      tell(wordsOf(error, '未能确定发送文字').message)
    }
  }
  const confirm = () => {
    if (disabled || !plan) return
    const { target, model, maxCalls } = plan
    const { provider, cap, billing } = model
    back()
    view.task(
      async (signal) => {
        signal.throwIfAborted()
        const reason = invalid(plan, latest.current)
        if (reason) throw new Error(reason)
        const id = randomId()
        const abort = () => void api.agentDirectionAbort(id).catch(failed)
        signal.addEventListener('abort', abort, { once: true })
        try {
          const result = await api.agentDirection({
            documentId: target.documentId,
            episodeId: view.episode.id,
            cut: activeCut(view.episode),
            rev: view.store.state.rev,
            id,
            provider,
            model: model.model,
            cap,
            billing,
            range: plan.range,
            refs: plan.refs,
            script: !!plan.lines?.length,
            maxCalls,
            confirmed: true,
          })
          signal.throwIfAborted()
          if (!invalid(plan, latest.current)) onEvidence?.(result.evidence, plan.range, plan.refs, result.workedOn?.cut ?? view.cut)
          return result
        } finally {
          signal.removeEventListener('abort', abort)
        }
      },
      undefined,
      plan.range,
    )
  }
  return (
    <>
      <button type="button" ref={launch} aria-expanded={opened} disabled={disabled} onClick={opened ? back : open}>
        {label}
      </button>
      {!plan && (blocked || problem) && <p className="studio-note">{blocked || problem}</p>}
      {plan && (
        <section className="studio-section" aria-label="确认联网分析" onKeyDown={closesOnEscape(back)}>
          <h4 ref={heading} tabIndex={-1}>
            确认发送给 {plan.model.name} · {plan.model.model}
          </h4>
          <time>
            {timecode(plan.range.start, plan.target.view.cut.fps)} – {timecode(plan.range.end - 1, plan.target.view.cut.fps)} · {plan.count}{' '}
            镜
          </time>
          <p>
            按剪点、运镜和对白等事件选帧。剪辑仅发送上述范围内的镜头时长与每镜最多 3
            张缩略图，含叠加画面和素材自带文字。不发送字幕或标题图层、声音和原文件。
          </p>
          {!!plan.names.length && <p>另发素材采样图（每份最多 3 张）：{plan.names.join('、')}</p>}
          <label className="studio-check">
            <input
              type="checkbox"
              aria-label="同时发送分镜与台词"
              checked={!!plan.lines?.length}
              disabled={disabled}
              onChange={(e) => toggleScript(e.currentTarget.checked)}
            />
            同时发送分镜与台词
          </label>
          {problem && <p role="status">{problem}</p>}
          {!!plan.lines?.length && (
            <ol className="studio-list" aria-label="发送文字" tabIndex={0}>
              {plan.lines.map(({ item, words }) => (
                <li key={item}>{words.join(' / ')}</li>
              ))}
            </ol>
          )}
          <p>
            最多 {plan.maxCalls} 次调用。
            {plan.model.billing === 'plan'
              ? `使用账号套餐，本轮费用设置为 ${money(plan.model.cap)}。`
              : `按模型用量计费，累计达到 ${money(plan.model.cap)} 后停止，最后一次请求可能超出上限。`}
            取消不能撤回已发内容或费用。
          </p>
          {blocked && <p role="alert">{blocked}</p>}
          <div className="studio-actions">
            <button type="button" onClick={back}>
              返回
            </button>
            <button type="button" disabled={disabled} onClick={confirm}>
              确认发送画面
            </button>
          </div>
        </section>
      )}
    </>
  )
}
