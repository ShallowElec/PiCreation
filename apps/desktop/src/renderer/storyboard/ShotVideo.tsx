import { placeOf, takes, type Recipe } from '@picreation/kernel/shared/image'
import { currentValues, fieldPatch, listedModel } from '@picreation/kernel/shared/modelFields'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import type { Version } from '@picreation/kernel/shared/shots'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as act from '../actions'
import { choicesOf, ModelChip, PlaceChip, ShapeChip, TierChip } from '../canvas/cardControls/RecipeChips'
import { cardInputIssue, engineWay, placeStop, unsupported } from '../canvas/cardControls/run'
import { Chip } from '../canvas/controls'
import { engineTime } from '../canvas/engineTime'
import { NO_STEPS, placesKey, pressCost, untilAnswered, useDeviceKey } from '../canvas/hooks/useCheck'
import { PluginFieldRows } from '../canvas/PluginRecipeFields'
import { offered } from '../canvas/prices'
import { aboutSeconds, amounts, FpsItems, mayCharge, SizeItems, statusOf, useServerRate, WaitAgain } from '../canvas/RecipeBar'
import { RunStatus } from '../canvas/RunStatus'
import * as icon from '../icons'
import { useEscapeBack } from '../modal'
import { jump } from '../places/places'
import type { VideoSetup } from '../state/workspace'
import { holds, lostJob, ordersAgain, useStore, type Store } from '../store'
import { ORDERS_AGAIN, Unavailable } from '../ui/labels'
import type { BoardAccess, ShotActions } from './boardRows'
import { hourly } from './ShotMake'
import { makingOf } from './shotMakes'
import { checkVideo, firstFrameModel, orderVideo, refreshVideo, videoPlan, videoWait, type videoCard } from './videoOrder'
import './shotVideo.css'

interface Props {
  access: BoardAccess
  shot: string
  frame: Version
  card: ReturnType<typeof videoCard>
  actions: ShotActions
  primary: boolean
  expanded: boolean
  waiting: boolean
  open(canvas?: VideoSetup): void
  close(): void
}

/** The last answer belongs to the exact settings, first frame and location priced. Never show it for a later edit. */
function useQuote(store: Store, plan: ReturnType<typeof videoPlan> | undefined, stopped: boolean, retry: string) {
  const backend = useStore(store, (s) => s.backend)
  const device = useDeviceKey(store)
  const rate = useServerRate(store, plan ? [plan.sent.model] : [])
  const key =
    plan && !stopped
      ? JSON.stringify([
          plan.reuse,
          plan.sent,
          plan.first,
          plan.of,
          plan.settings,
          plan.sockets,
          placesKey(backend, [plan.sent.model]),
          rate,
          device,
          retry,
        ])
      : ''
  const [last, setLast] = useState<{ key: string; answer: JobCheck }>()
  const refresh = (answer: JobCheck) => setLast({ key, answer })
  useEffect(() => {
    if (!key || !plan) return
    return untilAnswered(
      () => [checkVideo(store, plan)],
      ([answer]) => {
        refresh(answer?.status === 'fulfilled' ? answer.value : { ok: false, reason: '未能获取价格，请检查连接' })
      },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is everything that can change the quote
  }, [store, key])
  const answer = last?.key === key ? last.answer : undefined
  if (!plan || !answer?.ok) return { refresh, reason: answer && (answer.reason || '当前参数无法生成视频') }
  const { sent } = plan
  const time = engineTime(store.state, sent.model, () => ({ recipe: sent, sockets: plan.sockets }), answer.seconds)
  const cost = pressCost(sent, 1, [], [{ result: { ...answer, ...time } }], NO_STEPS, backend)!
  const hour = answer.rate ?? rate
  const unknown = !hour && (cost.unpriced || (!answer.cost && mayCharge(backend, sent.model)))
  const price = amounts(
    cost.costs.filter((c) => c.amount !== 0),
    unknown,
  )
  const words = [price, hour && hourly(hour)].filter(Boolean).join('，') || '免费'
  const reason = unknown ? '价格未知，请更换模型或运行位置' : !answer.videoKey ? '未能核对视频输入，请重新连接' : undefined
  return { cost, words, reason, refresh, videoKey: answer.videoKey }
}

/** Keep the picture and film strip in view. Only the shot's tags and actions give way to the two rows of video controls. */
export function ShotVideo({
  access: { store, doc, editable },
  shot,
  frame,
  card,
  actions,
  primary,
  expanded,
  waiting,
  open,
  close,
}: Props) {
  const backend = useStore(store, (s) => s.backend)
  const settings = useStore(store, (s) => s.settings)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const online = useStore(store, (s) => s.online)
  const starting = useStore(store, (s) => s.starting.has(makingOf(shot)))
  const run = useStore(store, (s) => card && s.runs.get(card.id))
  const wait = useStore(store, (s) => videoWait(s, shot))
  const lost = useStore(store, (s) => (wait ? lostJob(s, wait) : undefined))
  const ordered = useStore(store, (s) => !!wait && s.ordered.includes(wait))
  const again = useStore(store, (s) => ordersAgain(s, run))
  const allowed = editable && holds({ principal }, 'run')
  const [choice, choose] = useState<Recipe>()
  const initial = useMemo(() => {
    const model = firstFrameModel(backend, settings.model, doc, frame.card, frame.source.asset)
    if (model) return shotRecipe(doc, shot, { ...act.newRecipe(store, '', { model, output: 'video' }), count: 1 }, backend)
  }, [store, doc, shot, backend, settings, frame.card, frame.source.asset])
  const recipe = choice ?? card?.recipe ?? initial
  const on = recipe && placeOf(backend, recipe.model)
  const plan = recipe && frame.inUse ? videoPlan(doc, frame, recipe, card, backend) : undefined
  const blocked = recipe && (placeStop({ backend, envs, plugins, principal }, recipe) ?? unsupported(backend, recipe))
  const way = engineWay(plugins.plugins, blocked)
  const choices = recipe && choicesOf(backend, recipe)
  const model = choices?.model
  const missing = !model ? '未找到支持首帧的视频模型' : model.lacking?.length ? `缺少：${model.lacking.join('、')}` : undefined
  const input = plan && cardInputIssue(backend, plan.sent, plan.sockets)
  const prompt = recipe && takes(backend, recipe).prompt && !plan?.sent.prompt.trim()
  const issue = !online
    ? '未连接，恢复后请重新确认'
    : backend.starting
      ? '正在启动引擎'
      : (missing ?? blocked?.reason ?? input ?? (prompt ? '请先填写画面描述' : on ? null : '未选择运行位置'))
  const quote = useQuote(store, plan, !allowed || !frame.inUse || !!issue || !!wait, offered(run))
  const opener = useRef<HTMLButtonElement>(null)
  const fields = useRef<HTMLFieldSetElement>(null)
  const active = useRef(false)
  const dismiss = () => {
    choose(undefined)
    close()
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
  }
  useEscapeBack(`shot-video:${shot}`, dismiss, expanded && !wait)
  useLayoutEffect(() => {
    if (!expanded) return
    active.current = true
    fields.current?.querySelector('button')?.focus({ preventScroll: true })
    return () => {
      active.current = false
    }
  }, [expanded])
  const look = primary ? 'story-btn primary' : 'story-btn'
  if (!editable)
    return (
      <Unavailable look="story-btn" reason="viewer" why="不能生成视频">
        生成视频
      </Unavailable>
    )
  if (wait)
    return (
      <div className="shot-video-wait" role="status">
        {lost && allowed ? (
          <WaitAgain lost={lost} look="story-btn" />
        ) : ordered ? (
          '正在等待视频任务状态'
        ) : (
          '请先在队列中核对视频任务，平台可能仍在计费'
        )}
        {ordered && !lost && (
          <button
            type="button"
            className="story-btn sm"
            disabled={!online || starting}
            onClick={() => void refreshVideo(store, shot, wait).catch(act.failed)}
          >
            刷新任务状态
          </button>
        )}
        <button type="button" className="story-btn sm" onClick={() => actions.onLocateCanvas(wait)}>
          查看视频卡片
        </button>
      </div>
    )
  const failed = run?.state === 'failed'
  const locked = starting || waiting
  if (!expanded)
    return (
      <>
        {failed && <RunStatus store={store} run={run} status={statusOf(run, 'fresh')} className="shot-video-failure" />}
        <span className="shot-make-go">
          <button
            type="button"
            ref={opener}
            className={look}
            disabled={locked}
            aria-expanded={false}
            aria-busy={locked}
            onClick={() => open()}
          >
            <icon.Film />
            {waiting ? '正在打开…' : failed ? '重试视频' : '生成视频'}
            {!locked && quote.words && <span className="shot-make-price">{quote.words}</span>}
          </button>
        </span>
      </>
    )
  const edit: act.RecipeEdit = {
    set: (patch) => plan && choose(act.patchDraft(store, plan.draft, patch).recipe),
    roles: () => plan?.sockets ?? ['first'],
  }
  const listed = recipe && listedModel(backend, recipe.model)
  const draft = plan && { recipe: plan.sent, sockets: plan.sockets }
  const reason = issue ?? quote.reason
  const confirm = () => {
    if (!plan || !on || !allowed || locked || !quote.cost || !quote.videoKey || reason) return
    void orderVideo(store, shot, plan, quote.cost.said, {
      on,
      key: quote.videoKey,
      save: actions.saveForVideo,
      active: () => active.current,
      refresh: quote.refresh,
    }).catch(act.failed)
  }
  return (
    <section className="shot-video" aria-label="视频参数">
      <fieldset className="shot-video-choices" ref={fields} disabled={locked || !allowed}>
        <span className="shot-video-first">
          <icon.Film />
          当前画面作首帧
        </span>
        {recipe && draft && (
          <>
            <ModelChip store={store} recipe={recipe} edit={edit} draft={draft} />
            {choices?.placed && <PlaceChip store={store} recipe={recipe} draft={draft} />}
            {choices?.sized && <ShapeChip model={model} recipe={recipe} edit={edit} />}
            {model && choices?.tiered && <TierChip model={model} recipe={recipe} set={edit.set} />}
            {takes(backend, recipe).size && (
              <Chip label={`${recipe.width} × ${recipe.height}`} title="视频尺寸">
                {(close) => <SizeItems model={model} recipe={recipe} set={edit.set} close={close} />}
              </Chip>
            )}
            {choices?.sized && !!model?.limits?.fps?.length && (
              <Chip label={`${recipe.fps} 帧/秒`} title="帧率">
                {(close) => <FpsItems model={model} recipe={recipe} set={edit.set} close={close} />}
              </Chip>
            )}
            {listed && !!listed.model.fields?.length && (
              <Chip label="模型参数" menuClass="wide">
                {() => (
                  <div className="inspector-fields">
                    <PluginFieldRows
                      group={{
                        name: listed.model.name,
                        plugin: listed.plugin,
                        fields: listed.model.fields!.map(({ id, title, field }) => ({ id, field: { ...field, title } })),
                        values: currentValues(recipe)?.[listed.plugin] ?? {},
                      }}
                      set={(id, value) => {
                        const field = listed.model.fields!.find((f) => f.id === id)!
                        edit.set(fieldPatch(recipe, listed.plugin, recipe.model, field, value))
                      }}
                    />
                  </div>
                )}
              </Chip>
            )}
          </>
        )}
      </fieldset>
      <div className="shot-video-actions">
        <button type="button" className="story-btn sm quiet" autoFocus={!recipe || !allowed} onClick={dismiss}>
          取消
        </button>
        <button
          type="button"
          className="story-btn sm"
          disabled={locked}
          onClick={() => open({ recipe, on, cast: plan?.of.cast, castOut: plan?.of.castOut })}
        >
          去画布细调
        </button>
        {again && <span className="shot-video-warning">{ORDERS_AGAIN}</span>}
        {reason && (
          <span role="status" className="shot-video-warning">
            {reason}
          </span>
        )}
        {online &&
          !backend.starting &&
          (missing || input || quote.reason || blocked?.fix === 'key' || blocked?.fix === 'engine' || (recipe && !choices?.placed)) && (
            <button type="button" className="story-btn sm" onClick={() => jump(store, way.at)}>
              {way.label}
            </button>
          )}
        {quote.cost?.seconds !== undefined && <span className="shot-make-price">{aboutSeconds(quote.cost.seconds)}</span>}
        {!allowed ? (
          <Unavailable look="story-btn" reason="viewer" why="没有生成权限">
            确认生成
          </Unavailable>
        ) : (
          !reason && (
            <span className="shot-make-go">
              <button
                type="button"
                className={look}
                disabled={locked || !quote.cost}
                aria-busy={locked || !quote.cost}
                onKeyDown={(event) => {
                  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
                }}
                onClick={(event) => {
                  if (event.detail > 1) return
                  confirm()
                }}
              >
                {locked ? '正在提交…' : !quote.cost ? '正在核价…' : failed ? '确认重试' : '确认生成'}
                {quote.words && <span className="shot-make-price">{quote.words}</span>}
              </button>
            </span>
          )
        )}
      </div>
    </section>
  )
}
