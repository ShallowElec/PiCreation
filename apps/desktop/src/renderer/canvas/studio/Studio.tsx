import { equal } from '@picreation/core'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import type { Recipe } from '@picreation/kernel/shared/image'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { stepsOf } from '@picreation/kernel/shared/steps'
import {
  studioDefault,
  studioMedia,
  studioOutput,
  studioSize,
  studioSummary,
  studioTitle,
  type Studio,
  type StudioMedia,
} from '@picreation/kernel/shared/studio'
import type { StudioKind, StudioSpec } from '@picreation/plugin-api'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { wordsOf } from '../../../shared/failure'
import { api, randomId } from '../../bridge'
import { heldBy, OFFERED } from '../../chrome/settings/Models'
import companion from '../../home/companion.png'
import { ArrowBack, Close, Layers, Pencil, Redo, Spark, Undo } from '../../icons'
import { isTyping } from '../../keys'
import { ownsKeys } from '../../modal'
import { jump, placeAt } from '../../places/places'
import { holds, useStore, type Store } from '../../store'
import { engineAt } from '../ModelPicker'
import { aboutSeconds } from '../RecipeBar'
import { planStudio, saveStudio, startStudio, studioChoices, updateProblem, type Choice, type Draft, type Start } from './actions'
import { DirectorEditor } from './DirectorEditor'
import { MediaPicker, mediaUrl, StudioDialog } from './fields'
import { LayerEditor } from './LayerEditor'
import { MarksEditor } from './MarksEditor'
import { MoveEditor } from './MoveEditor'
import { PortraitEditor } from './PortraitEditor'
import { ReferenceEditor } from './ReferenceEditor'
import { RelightEditor } from './RelightEditor'
import { TrackEditor } from './TrackEditor'
import './studio.css'

const title = '创作工具箱'

export function StudioButton({ store, id, result }: { store: Store; id: string; result?: number }) {
  return (
    <button
      type="button"
      className="layout-trigger studio-trigger"
      aria-haspopup="dialog"
      aria-label={title}
      data-tip={title}
      onClick={() => store.set({ studio: { id, ...(result !== undefined && { result }) } })}
    >
      <Spark />
      创作
    </button>
  )
}

/** Keep the dialog above the canvas, not on a card that may unmount as the camera or selection changes. */
export function StudioShell({ store }: { store: Store }) {
  const request = useStore(store, (s) => s.studio)
  const [session, open] = useState<{ start: Start; reuse: boolean }>()
  const live = useStore(store, (s) => session?.start.visit.here() && holds(s, 'edit'))
  useLayoutEffect(() => {
    if (request) {
      const start = startStudio(store, request)
      store.set({ studio: null })
      if (start) open({ start, reuse: !!request.reuse })
    } else if (session && !live) open(undefined)
  }, [store, request, session, live])
  return session && live ? <Toolbox {...session} close={() => open(undefined)} /> : null
}

function Preview({ media, label }: { media: StudioMedia; label: string }) {
  const [failed, setFailed] = useState<string>()
  const { asset, kind, width, height, duration, poster } = media
  const src = mediaUrl(asset)
  const onError = () => setFailed(asset)
  return (
    <figure className="studio-preview">
      {failed === asset ? (
        <p role="alert">素材无法预览，请重新选择</p>
      ) : kind === 'image' ? (
        <img src={src} alt={label} draggable={false} onError={onError} />
      ) : kind === 'video' ? (
        <video
          aria-label={label}
          src={src}
          controls
          playsInline
          preload="metadata"
          poster={poster ? mediaUrl(poster) : undefined}
          onError={onError}
        />
      ) : (
        <audio controls aria-label={label} src={src} preload="metadata" onError={onError} />
      )}
      <figcaption>
        {label} · {kind === 'audio' ? '声音' : `${width} × ${height}`}
        {duration ? ` · ${+duration.toFixed(2)} 秒` : ''}
      </figcaption>
    </figure>
  )
}

const descriptions: Record<StudioKind, string> = {
  annotate: '标出位置，分区写下修改要求',
  direct: '在相邻关键帧间编排动作',
  reference: '分配角色、镜头和对白',
  layerd: '分离图文，补全遮挡的背景',
  layered: '将画面拆成可独立调整的图层',
  track: '跟踪目标，生成效果、蒙版和轨迹',
  relight: '调整光源方向或匹配背景',
  portrait: '调整表情，或用视频驱动',
  move: '让画面中的主体沿轨迹运动',
}

function accepts(choice: Choice, media: StudioMedia) {
  const { kind, audio, video } = choice.tool
  if (kind === 'reference') return media.kind === 'image' || (media.kind === 'video' ? video : audio)
  return kind === 'track' ? media.kind === 'video' : media.kind === 'image'
}

type Editing = { kind: 'edit'; initial: Draft; base: Recipe; update: boolean }
type Page = { kind: 'choose' | 'mask' | 'layers' } | { kind: 'split'; source: StudioMedia } | Editing

function savedEditor(base: Recipe, choices: Choice[], update: boolean): Editing {
  const studio = base.creation!.studio!
  const choice = choices.find((c) => c.model.id === base.model && c.tool.kind === studio.spec.kind)
  return {
    kind: 'edit',
    base,
    update,
    initial: { studio, prompt: base.prompt, key: choice?.key ?? '', transparent: !!base.creation?.transparent },
  }
}

function Toolbox({ start, reuse, close }: { start: Start; reuse: boolean; close: () => void }) {
  const { id, picture, index, result, visit } = start
  const { store } = visit
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const admin = useStore(store, (s) => holds(s, 'admin'))
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const options = useMemo(() => studioChoices(info, envs), [info, envs])
  const old = result?.made?.recipe
  const [page, show] = useState<Page>(() =>
    reuse && (old ?? start.base).creation?.studio ? savedEditor(old ?? start.base, options, false) : { kind: 'choose' },
  )
  const [original, replace] = useState(start.source)
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState<{ leave(): void }>()
  const [error, tell] = useState('')
  const [key] = useState(randomId)
  const [inspecting, inspect] = useState(false)
  const request = useRef(0)
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const online = useStore(store, (s) => s.online && start.cuts === store.cuts)
  const source = page.kind === 'split' ? page.source : original
  const choose = page.kind === 'choose'
  const list = options.filter(
    (c) => source && accepts(c, source) && (page.kind !== 'split' || c.tool.kind === 'layerd' || c.tool.kind === 'layered'),
  )
  const available =
    admin && source
      ? info.backends.flatMap((engine) =>
          !engine.local || engine.machine || engine.cloud || engine.billed
            ? []
            : (engine.library?.items ?? []).flatMap((item) =>
                item.kind === 'model' &&
                item.state !== 'installed' &&
                item.state !== 'update' &&
                item.capabilities?.some((c) => c === 'studio-video' || c === 'studio-image')
                  ? [{ engine, item }]
                  : [],
              ),
        )
      : []
  const change = (next: Page) => {
    request.current++
    inspect(false)
    tell('')
    setDirty(false)
    show(next)
  }
  const guard = (leave: () => void) => {
    if (busy) return
    if (dirty) setDiscard({ leave })
    else leave()
  }
  const setup = (choice?: Choice, library = false) =>
    guard(() => {
      close()
      jump(store, library ? OFFERED : engineAt(plugins, choice?.engine.plugin).at)
    })
  const ask = () => {
    const which = result ? (index === picture.current ? '当前显示的素材' : `第 ${index + 1} 个结果`) : '已保存的创作配方'
    const text = `请用本机创作工具处理画布上「${picture.name}」的${which}，保留原卡片，另存为新卡。我的要求是：`
    close()
    store.set({ showNode: id, openAgent: true, agentDrafts: [{ name: title, text }, ...store.state.agentDrafts] })
  }
  const begin = async (choice: Choice) => {
    if (!source) return
    const token = ++request.current
    inspect(true)
    tell('')
    try {
      const first = source.kind === 'video' && (!source.fps || !source.duration) ? await api.studioMediaInfo(source.asset) : source
      if (!visit.here() || !active.current || token !== request.current) return
      const studio = studioDefault(choice.tool.kind, first)
      change({ kind: 'edit', initial: { studio, prompt: '', transparent: false, key: choice.key }, base: start.base, update: false })
    } catch (e) {
      if (token === request.current) tell(wordsOf(e, '无法读取原素材').message)
    } finally {
      if (token === request.current) inspect(false)
    }
  }
  const pending = useRef(false)
  const save = async (action: Parameters<typeof saveStudio>[1]) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    tell('')
    try {
      await saveStudio(start, action, key)
      if (visit.here()) close()
    } catch (e) {
      tell(wordsOf(e, '保存失败，请重试').message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const heading = choose
    ? title
    : page.kind === 'edit'
      ? studioTitle[page.initial.studio.spec.kind]
      : page.kind === 'split'
        ? '继续拆层'
        : page.kind === 'layers'
          ? '编辑图层'
          : '追踪蒙版'
  const tracking = result?.tracking
  return (
    <StudioDialog label={title} close={() => guard(close)}>
      <header className="studio-header">
        {!choose && (
          <button
            type="button"
            className="btn"
            aria-label="返回工具列表"
            disabled={busy}
            onClick={() => guard(() => change({ kind: 'choose' }))}
          >
            <ArrowBack />
          </button>
        )}
        <strong>{heading}</strong>
        <span className="studio-name">
          {picture.name}
          {result && picture.results.length > 1 ? ` · 结果 ${index + 1}` : ''}
        </span>
        {choose && source?.asset === start.source?.asset && (
          <button type="button" className="btn studio-agent" onClick={ask}>
            <img src={companion} alt="" draggable={false} />
            交给小派
          </button>
        )}
        <button type="button" className="btn" disabled={busy} onClick={() => guard(close)} aria-label="关闭创作工具箱">
          <Close />
        </button>
      </header>
      {page.kind === 'edit' ? (
        <ToolEditor
          start={start}
          page={page}
          options={options}
          dirty={setDirty}
          busy={busy}
          online={online}
          error={error}
          save={(action) => void save(action)}
          setup={admin ? setup : undefined}
        />
      ) : (
        <div className="studio-body" key={page.kind}>
          {page.kind === 'layers' && result?.layers && (
            <LayerEditor
              store={store}
              id={id}
              resultIndex={index}
              source={studioMedia(result)}
              layers={result.layers}
              onBusy={setBusy}
              onDirty={setDirty}
              onApplied={close}
              onSplit={(media) => guard(() => change({ kind: 'split', source: media }))}
            />
          )}
          {page.kind === 'mask' && tracking && (
            <div className="studio-mask">
              <Preview media={tracking.mask} label="黑白蒙版" />
              <p>{tracking.points.length} 个追踪点，可在「运动提示」或「轨迹生成」中复用。</p>
              <button type="button" className="btn primary" disabled={busy || !online} onClick={() => void save({ mask: tracking.mask })}>
                {busy ? '正在保存…' : '蒙版另存为新卡'}
              </button>
            </div>
          )}
          {(choose || page.kind === 'split') && (
            <div className="studio-chooser">
              <div className="studio-origin">
                {source && <Preview media={source} label={choose ? '创作素材' : '选中的图层'} />}
                {choose && (
                  <MediaPicker
                    store={store}
                    label={source ? '更换创作素材' : '选择创作素材'}
                    kinds={['image', 'video', 'audio']}
                    onPick={(m) => {
                      request.current++
                      inspect(false)
                      tell('')
                      replace(m)
                    }}
                  />
                )}
              </div>
              <div className="studio-list">
                {choose && (
                  <div className="studio-shortcuts">
                    {picture.recipe?.creation?.studio && (
                      <button
                        type="button"
                        className="btn"
                        aria-label="编辑当前配方"
                        onClick={() => change(savedEditor(start.base, options, true))}
                      >
                        <Pencil />
                        编辑当前配方 · {studioTitle[picture.recipe.creation.studio.spec.kind]}
                      </button>
                    )}
                    {old?.creation?.studio && (
                      <button type="button" className="btn" onClick={() => change(savedEditor(old, options, false))}>
                        复用结果配方
                      </button>
                    )}
                    {result?.layers && (
                      <button type="button" className="btn" aria-label="编辑图层" onClick={() => change({ kind: 'layers' })}>
                        <Layers />
                        编辑图层 · {result.layers.length} 层
                      </button>
                    )}
                    {tracking && (
                      <button type="button" className="btn" onClick={() => change({ kind: 'mask' })}>
                        查看追踪蒙版
                      </button>
                    )}
                  </div>
                )}
                {source && (
                  <>
                    <h3>用这份素材新建</h3>
                    <div className="studio-tools">
                      {[...new Set(list.map((c) => c.tool.kind))].map((kind) => {
                        const choice = list.find((c) => c.tool.kind === kind)!
                        return (
                          <button
                            type="button"
                            key={kind}
                            data-studio-tool={kind}
                            aria-label={studioTitle[kind]}
                            disabled={inspecting}
                            onClick={() => void begin(choice)}
                          >
                            <strong>{studioTitle[kind]}</strong>
                            <span>{descriptions[kind]}</span>
                            <small className={choice.blocked ? 'studio-warn' : ''}>
                              {choice.blocked ? '需配置 · ' : choice.choose ? '需选择位置 · ' : ''}
                              {choice.model.name}
                            </small>
                          </button>
                        )
                      })}
                    </div>
                    {inspecting && <p role="status">正在读取视频信息…</p>}
                    {!list.length && <p role="status">{info.starting ? '正在检查本地引擎…' : '没有可用于此素材的本地模型。'}</p>}
                    {!!available.length && (
                      <details className="studio-plan" open={!list.length}>
                        <summary>可安装的本地创作模型</summary>
                        {available.map(({ engine, item }) => (
                          <p key={engine.id + ':' + item.id}>
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                close()
                                jump(store, {
                                  ...(heldBy(engine, info.models, item) ? placeAt('models') : OFFERED),
                                  setting: itemOffered(engine.id, item.id),
                                })
                              }}
                            >
                              {item.name}
                            </button>
                            {' · '}
                            {engine.library?.unsupported ||
                              item.problem ||
                              (item.state === 'downloading' ? '下载中' : item.note || engine.name)}
                          </p>
                        ))}
                      </details>
                    )}
                    <div className="studio-install">
                      {admin ? (
                        <>
                          <button type="button" className="link" onClick={() => setup()}>
                            引擎与平台
                          </button>
                          <button type="button" className="link" onClick={() => setup(undefined, true)}>
                            前往模型库
                          </button>
                        </>
                      ) : (
                        <span>需要更多工具时，请联系所有者安装本地模型。</span>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
          {(error || !online) && <p role="alert">{error || '连接已更改，请重新打开创作工具箱'}</p>}
        </div>
      )}
      {discard && (
        <StudioDialog picker label="放弃未保存的修改？" close={() => setDiscard(undefined)}>
          <div className="studio-discard">
            <strong>放弃未保存的修改？</strong>
            <button type="button" className="btn" autoFocus onClick={() => setDiscard(undefined)}>
              继续编辑
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setDiscard(undefined)
                discard.leave()
              }}
            >
              放弃修改
            </button>
          </div>
        </StudioDialog>
      )}
    </StudioDialog>
  )
}

function useHistory(initial: Draft) {
  const [history, put] = useState({ entries: [initial], index: 0 })
  const field = useRef<Element | null>(null)
  const change = (patch: Partial<Draft>) => {
    const active = document.activeElement
    const writing = active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') ? active : null
    const merge = !!writing && field.current === writing
    field.current = writing
    put(({ entries, index }) => {
      const old = entries[index]!
      const next = { ...old, ...patch }
      if (equal(next, old)) return { entries, index }
      const prefix = entries.slice(Math.max(0, index - 62), merge && index > 0 ? index : index + 1)
      return { entries: [...prefix, next], index: prefix.length }
    })
  }
  const reset = () => {
    field.current = null
  }
  const move = (by: number) => {
    reset()
    put((h) => ({ ...h, index: Math.max(0, Math.min(h.entries.length - 1, h.index + by)) }))
  }
  const keys = (e: KeyboardEvent) => {
    if (
      !ownsKeys('studio') ||
      e.defaultPrevented ||
      e.nativeEvent.isComposing ||
      isTyping(e.target) ||
      e.altKey ||
      !(e.metaKey || e.ctrlKey)
    )
      return
    const k = e.key.toLowerCase()
    if (k === 'z' || k === 'y') {
      e.preventDefault()
      move(k === 'y' || e.shiftKey ? 1 : -1)
    }
  }
  return {
    draft: history.entries[history.index]!,
    change,
    reset,
    move,
    keys,
    undo: history.index > 0,
    redo: history.index < history.entries.length - 1,
  }
}

function usePreflight(recipe: Recipe | undefined) {
  const [retry, again] = useState(0)
  const [last, setLast] = useState<{ recipe: Recipe; retry: number; result: JobCheck }>()
  useEffect(() => {
    if (!recipe) return
    let live = true
    const receive = (result: JobCheck) => {
      if (live) setLast({ recipe, retry, result })
    }
    const timer = setTimeout(() => {
      void api
        .checkNew(recipe, [])
        .then(receive, (error: unknown) => receive({ ok: false, reason: wordsOf(error, '未能完成本机预检').message }))
    }, 300)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [recipe, retry])
  const result = recipe && last?.recipe === recipe && last.retry === retry ? last.result : undefined
  const reason =
    result &&
    (!result.ok ? result.reason || '模型拒绝了当前参数' : result.cost?.amount || result.rate?.amount ? '此模型可能收费，未运行' : undefined)
  return { result, reason, again: () => again((n) => n + 1) }
}

function ToolEditor({
  start,
  page,
  options,
  dirty,
  busy,
  online,
  error,
  save,
  setup,
}: {
  start: Start
  page: Editing
  options: Choice[]
  dirty: (dirty: boolean) => void
  busy: boolean
  online: boolean
  error: string
  save: (action: Parameters<typeof saveStudio>[1]) => void
  setup: ((choice: Choice | undefined, library?: boolean) => void) | undefined
}) {
  const { store } = start.visit
  const { draft, change, reset, keys, move, undo, redo } = useHistory(page.initial)
  const { studio, prompt } = draft
  const { spec, media } = studio
  const info = useStore(store, (s) => s.backend)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const conflict = useStore(store, (s) => (page.update ? updateProblem(s, start) : undefined))
  const changed = !equal(draft, page.initial)
  const focus = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    focus.current?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => dirty(changed), [dirty, changed])
  const choices = options.filter((c) => c.tool.kind === spec.kind)
  const choice = choices.find((c) => c.key === draft.key)
  const built = useMemo(() => planStudio(page.base, draft, choice, info), [page.base, draft, choice, info])
  const { recipe, problem, plan } = built
  const blocker = !online
    ? '连接已更改，请重新打开创作工具箱'
    : !choice
      ? '请选择支持此工具的本地模型'
      : choice.blocked || (choice.choose ? '请先将这个模型的运行位置设为本机' : undefined)
  const { result, reason, again } = usePreflight(blocker || !mayRun ? undefined : recipe)
  const [placing, setPlacing] = useState(false)
  const withSteps = page.update && stepsOf(start.picture).some((step) => step.on)
  const adjusted = page.update && !changed && recipe && !equal(page.base, recipe)
  const canSave = !!recipe && !!choice && !busy && !placing && !blocker
  const canUpdate = canSave && page.update && !conflict && changed && !equal(page.base, recipe)
  const canRun = canSave && mayRun && !conflict && !withSteps && !adjusted && result?.ok && !reason
  const apply = (update: boolean, generate: boolean) => {
    if (!recipe || !choice || !canSave || (generate && !canRun) || (update && !generate && !canUpdate)) return
    save({ recipe, choice, update, generate })
  }
  const [failed, setFailed] = useState('')
  const place = async () => {
    if (!choice || placing) return
    setPlacing(true)
    setFailed('')
    try {
      await api.runOn(choice.model.id, choice.engine.id)
    } catch (e) {
      setFailed(wordsOf(e, '未能选择本机引擎').message)
    } finally {
      setPlacing(false)
    }
  }
  const required = spec.kind === 'move' || spec.kind === 'reference'
  const prompted = required || spec.kind === 'direct' || spec.kind === 'annotate' || spec.kind === 'relight' || spec.kind === 'layered'
  const message =
    error ||
    failed ||
    blocker ||
    problem ||
    reason ||
    conflict ||
    (adjusted ? '当前配方需要重新适配，请另存为新卡' : withSteps ? '此卡包含编辑步骤，请先更新配方，再从卡片运行' : undefined)
  const size = studioSize(studio)
  const pending = canSave && mayRun && !result
  const set = (spec: StudioSpec, items = media, text = prompt) => change({ studio: { spec, media: items }, prompt: text })
  return (
    <div
      className="studio-edit"
      ref={focus}
      tabIndex={-1}
      onKeyDown={busy ? undefined : keys}
      onBlurCapture={reset}
      onPointerDownCapture={reset}
    >
      <div className="studio-bar">
        <label>
          本地模型
          <select
            aria-label="本地模型"
            value={choice?.key ?? ''}
            disabled={busy || placing}
            onChange={(e) => change({ key: e.target.value })}
          >
            {!choice && (
              <option value="" disabled>
                {choices.length ? '选择模型' : '未安装匹配模型'}
              </option>
            )}
            {choices.map((c) => (
              <option key={c.key} value={c.key}>
                {c.model.name} · {c.engine.name}
                {c.blocked ? '（需配置）' : ''}
              </option>
            ))}
          </select>
        </label>
        {choice?.choose && !choice.blocked && (
          <button type="button" className="btn" onClick={() => void place()} disabled={placing || !online || busy}>
            设为本机运行
          </button>
        )}
        <span>{page.update ? '修改当前卡' : '新建配方卡'}</span>
        <button type="button" className="btn" disabled={!undo || busy} aria-label="撤销修改" data-tip="撤销" onClick={() => move(-1)}>
          <Undo />
        </button>
        <button type="button" className="btn" disabled={!redo || busy} aria-label="重做修改" data-tip="重做" onClick={() => move(1)}>
          <Redo />
        </button>
      </div>
      <div className="studio-body" inert={busy || placing}>
        {choice ? (
          <Editor store={store} choice={choice} studio={studio} prompt={prompt} setPrompt={(text) => change({ prompt: text })} set={set} />
        ) : (
          <Preview media={media[0]!} label="原素材" />
        )}
        {prompted && (
          <label className="studio-prompt">
            全局提示词{required ? '' : '（选填）'}
            <textarea
              value={prompt}
              rows={2}
              aria-label="全局提示词"
              required={required}
              onChange={(e) => change({ prompt: e.target.value })}
            />
          </label>
        )}
        {spec.kind === 'annotate' && choice?.model.creative?.transparent && (
          <label className="studio-alpha">
            <input type="checkbox" checked={draft.transparent} onChange={(e) => change({ transparent: e.target.checked })} />
            透明背景
          </label>
        )}
        {plan && (
          <details className="studio-plan">
            <summary>查看提交内容 · {studioSummary(studio)}</summary>
            <ol>
              {media.map((m, i) => (
                <li key={i}>
                  {sourceRole(studio, i)} · {m.kind === 'audio' ? '声音' : `${m.width} × ${m.height}`}
                  {m.duration ? ` · ${+m.duration.toFixed(2)} 秒` : ''}
                </li>
              ))}
            </ol>
            {plan.prompt && <p>{plan.prompt}</p>}
            {plan.inactive.length > 0 && <p>本次不使用{plan.inactive.join('、')}，保留原设置。</p>}
          </details>
        )}
      </div>
      <footer className="studio-footer">
        <div className="studio-feedback">
          <strong>
            {studioOutput(studio) === 'image' ? '图片' : '视频'} · {size.width} × {size.height}
            {size.duration && spec.kind !== 'direct' && spec.kind !== 'reference' ? ` · ${+size.duration.toFixed(2)} 秒` : ''}
          </strong>
          <div role="status" aria-live="polite" className={message ? 'studio-warn' : ''}>
            {busy
              ? '正在保存…'
              : message ||
                (pending
                  ? '正在预检本地模型…'
                  : !mayRun
                    ? '你可以保存配方，但没有运行权限'
                    : `本机可运行${result?.seconds ? ' · ' + aboutSeconds(result.seconds) : ''}`)}
          </div>
          {reason && (
            <button type="button" className="link" onClick={again}>
              重试预检
            </button>
          )}
          {(blocker || reason) && online && setup && (
            <>
              <button type="button" className="link" onClick={() => setup(choice)}>
                引擎与平台
              </button>
              <button type="button" className="link" onClick={() => setup(choice, true)}>
                模型库
              </button>
            </>
          )}
        </div>
        <div className="studio-commit">
          <button type="button" className="btn" disabled={!canSave} onClick={() => apply(false, false)}>
            另存为新卡
          </button>
          {page.update && (
            <button type="button" className="btn" disabled={!canUpdate} onClick={() => apply(true, false)}>
              更新配方
            </button>
          )}
          <button type="button" className="btn primary" disabled={!canRun} onClick={() => apply(page.update, true)}>
            保存并运行
          </button>
        </div>
      </footer>
    </div>
  )
}

function sourceRole({ spec }: Studio, i: number) {
  switch (spec.kind) {
    case 'annotate':
      return i ? `图 ${i + 1}（参考图）` : '图 1（原图）'
    case 'direct':
      return i > spec.segments.length ? '参考音频' : `关键帧 ${i + 1}`
    case 'reference':
      return spec.subjects.find((s) => s.index === i)?.role
    case 'portrait':
      return i ? '驱动视频' : '人物照片'
    case 'relight':
      return i ? '背景' : '前景'
    case 'track':
      return '原视频'
    case 'move':
    case 'layerd':
    case 'layered':
      return '原图'
  }
}

function Editor({
  store,
  choice,
  studio,
  prompt,
  setPrompt,
  set,
}: {
  store: Store
  choice: Choice
  studio: Studio
  prompt: string
  setPrompt: (text: string) => void
  set: (spec: StudioSpec, media?: StudioMedia[], prompt?: string) => void
}) {
  const { spec, media } = studio
  const props = { store, tool: choice.tool, media, prompt, setPrompt, set }
  switch (spec.kind) {
    case 'annotate':
      return <MarksEditor {...props} spec={spec} />
    case 'direct':
      return <DirectorEditor {...props} spec={spec} />
    case 'reference':
      return <ReferenceEditor {...props} spec={spec} />
    case 'portrait':
      return <PortraitEditor {...props} spec={spec} />
    case 'relight':
      return <RelightEditor {...props} spec={spec} />
    case 'track':
      return <TrackEditor {...props} spec={spec} />
    case 'move':
      return <MoveEditor {...props} spec={spec} />
    case 'layerd':
    case 'layered':
      return (
        <div className="studio-split">
          <Preview media={media[0]!} label="拆层原图" />
          <section>
            <label>
              目标图层数
              <select aria-label="目标图层数" value={spec.layers} onChange={(e) => set({ ...spec, layers: Number(e.target.value) })}>
                {Array.from({ length: spec.kind === 'layerd' ? 11 : 7 }, (_, i) => (
                  <option key={i} value={i + 2}>
                    {i + 2} 层
                  </option>
                ))}
              </select>
            </label>
            {spec.kind === 'layered' && (
              <label>
                拆层分辨率
                <select
                  aria-label="拆层分辨率"
                  value={spec.resolution}
                  onChange={(e) => set({ ...spec, resolution: e.target.value === '640' ? 640 : 1024 })}
                >
                  <option value="640">640</option>
                  <option value="1024">1024</option>
                </select>
              </label>
            )}
            <p className="quiet">
              {spec.kind === 'layerd' ? '按画面内容分离图层，实际层数可能少于目标。' : '模型会生成各层被遮挡的内容，可能与原图有差异。'}
            </p>
            <MediaPicker store={store} label="更换拆层原图" kinds={['image']} onPick={(m) => set(spec, [m])} />
          </section>
        </div>
      )
  }
}
