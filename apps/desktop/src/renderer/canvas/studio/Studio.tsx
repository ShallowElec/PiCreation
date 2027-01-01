import { equal } from '@picreation/core'
import { cardTitle, readImage, type Recipe } from '@picreation/kernel/shared/image'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { stepsOf } from '@picreation/kernel/shared/steps'
import {
  studioAccepts,
  studioDefault,
  studioMedia,
  studioNativeSize,
  studioNeedsPrompt,
  studioOutput,
  studioSummary,
  studioTitle,
  type Studio,
  type StudioMedia,
} from '@picreation/kernel/shared/studio'
import type { StudioKind, StudioSpec } from '@picreation/plugin-api'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { wordsOf } from '../../../shared/failure'
import { api, randomId } from '../../bridge'
import companion from '../../home/companion.png'
import { ArrowBack, Close, Layers, Pencil, Redo, Spark, Undo } from '../../icons'
import { isTyping } from '../../keys'
import { ownsKeys } from '../../modal'
import { jump, placeAt } from '../../places/places'
import { holds, useStore, type Store } from '../../store'
import { engineAt } from '../ModelPicker'
import { aboutSeconds } from '../RecipeBar'
import {
  is3d,
  planStudio,
  saveStudio,
  sourceProblem,
  startStudio,
  studioChoices,
  updateProblem,
  type Choice,
  type Draft,
  type StudioStart,
} from './actions'
import { AlignEditor } from './AlignEditor'
import { CleanEditor } from './CleanEditor'
import { ColorizeEditor } from './ColorizeEditor'
import { ConceptEditor } from './ConceptEditor'
import { DirectorEditor } from './DirectorEditor'
import { MediaPicker, resolvedMedia, StudioDialog, StudioExport, type EditorProps } from './fields'
import { FusionEditor } from './FusionEditor'
import { GradeEditor } from './GradeEditor'
import { InkEditor } from './InkEditor'
import { KeyerEditor } from './KeyerEditor'
import { LayerEditor } from './LayerEditor'
import { sourceExpected, type Edit } from './lettering'
import { LipEditor } from './LipEditor'
import { MangaEditor } from './MangaEditor'
import { MarksEditor } from './MarksEditor'
import { MatteEditor } from './MatteEditor'
import { Model3dEditor } from './Model3dEditor'
import { MoveEditor } from './MoveEditor'
import { OcrEditor } from './OcrEditor'
import { PinsEditor } from './PinsEditor'
import { PortraitEditor } from './PortraitEditor'
import { Preview } from './Preview'
import { ReferenceEditor } from './ReferenceEditor'
import { RelightEditor } from './RelightEditor'
import { RemakeEditor } from './RemakeEditor'
import { RetargetEditor } from './RetargetEditor'
import { RetypeEditor } from './RetypeEditor'
import { Scene3dEditor } from './Scene3dEditor'
import { SeparateEditor } from './SeparateEditor'
import { SpatialEditor } from './SpatialEditor'
import { resultsTitle, StudioResults } from './StudioResults'
import { StudioAsks, StudioInstall, StudioSetup } from './StudioSetup'
import { TrackEditor } from './TrackEditor'
import { TryonEditor } from './TryonEditor'
import { TweenEditor } from './TweenEditor'
import { VectorEditor } from './VectorEditor'
import { VideoEditEditor } from './VideoEditEditor'
import { VoiceEditor } from './VoiceEditor'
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
  const [session, open] = useState<{ start: StudioStart; reuse: boolean; requestId: string }>()
  const live = useStore(store, (s) => session?.start.visit.here() && holds(s, 'edit'))
  useLayoutEffect(() => {
    if (request) {
      const start = startStudio(store, request)
      store.set({ studio: null })
      if (start) open({ start, reuse: request.id !== null && !!request.reuse, requestId: randomId() })
    } else if (session && !live) open(undefined)
  }, [store, request, session, live])
  return session && live ? <Toolbox key={session.requestId} {...session} close={() => open(undefined)} /> : null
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
  ocr: '识别图中文字，逐行核对原稿',
  retype: '在框选位置替换文字并复检',
  concept: '按英文描述提取主体和蒙版',
  videoEdit: '用蒙版重绘、修复或重建声音',
  remake: '将关键帧的修改延续到全片',
  separate: '按描述、时间和画面提取声音',
  colorize: '从彩色样稿为多张线稿配色',
  fusion: '分别指定参考图中的角色和用途',
  retarget: '让照片中的人物跟随视频动作',
  spatial: '用不同视角的照片重建空间',
  model3d: '单张图片生成带材质的 GLB 模型',
  scene3d: '调整材质、绑定动作、布光与运镜',
  lip: '按配音调整选中人物的口型',
  voice: '只需台词和声音描述，无需素材',
  align: '逐词校对时间，生成字幕或剪辑',
  ink: '批量提取白底黑线的线稿',
  tween: '在两张线稿之间补入过渡帧',
  vector: '转为可编辑的路径，导出 SVG',
  manga: '识别分格、人物和对白，转为分镜',
  grade: '匹配参考图色调，复用调色表',
  tryon: '为照片中的人物换装',
  pins: '追踪多个位置，跟随贴图或换屏',
  matte: '用首帧蒙版逐帧分离人物',
  clean: '按蒙版移除视频中的物体',
  keyer: '去除绿幕和溢色，保留透明通道',
}

const promptHints: Partial<Record<StudioKind, string>> = {
  videoEdit: '描述修改后的画面或要重建的声音',
  remake: '描述修改后的主体与动作',
  separate: '描述要提取的声音，例如 a dog barking',
  fusion: '描述角色、场景和构图，参考图用途将一并提交',
  retarget: '补充人物、场景或动作细节',
}

type Editing = { kind: 'edit'; initial: Draft; base: Recipe; update: boolean }
type Page = { kind: 'choose' | 'mask' | 'layers' | 'results' } | { kind: 'split'; source: StudioMedia } | Editing

function savedEditor(base: Recipe, choices: Choice[], update: boolean, studio = base.creation!.studio!): Editing {
  const choice = choices.find((c) => (c.model.id === base.model || c.model.offer === base.model) && c.tool.kind === studio.spec.kind)
  return {
    kind: 'edit',
    base,
    update,
    initial: { studio, prompt: base.prompt, key: choice?.key ?? '', transparent: !!base.creation?.transparent },
  }
}

function newEditor(base: Recipe, choice: Choice, studio: Studio, prompt = ''): Editing {
  return { kind: 'edit', initial: { studio, prompt, transparent: false, key: choice.key }, base, update: false }
}

function ToolList({ list, inspecting, begin }: { list: Choice[]; inspecting: boolean; begin(choice: Choice): void }) {
  const [filter, search] = useState('')
  const searchable = list.length > 6
  const query = searchable ? filter.trim().toLowerCase() : ''
  const matching = new Map<StudioKind, Choice>()
  for (const choice of list) {
    const { kind } = choice.tool
    if (matching.has(kind)) continue
    if (
      query &&
      !`${studioTitle[kind]} ${kind} ${descriptions[kind]} ${choice.engine.name} ${choice.model.name}`.toLowerCase().includes(query)
    )
      continue
    matching.set(kind, choice)
  }
  const tile = (choice: Choice) => {
    const { kind } = choice.tool
    return (
      <button
        type="button"
        key={kind}
        data-studio-tool={kind}
        aria-label={studioTitle[kind]}
        disabled={inspecting}
        onClick={() => begin(choice)}
      >
        <strong>{studioTitle[kind]}</strong>
        <span>{descriptions[kind]}</span>
        <small className={choice.blocked ? 'studio-warn' : ''}>
          {choice.blocked ? '需配置 · ' : choice.choose ? '需选择运行位置 · ' : ''}
          {choice.model.name}
        </small>
      </button>
    )
  }
  const scene = matching.get('scene3d')
  const model = matching.get('model3d')
  return (
    <>
      {searchable && (
        <div className="studio-find">
          <h3>创作工具 · {matching.size}</h3>
          <input
            type="search"
            aria-label="搜索创作工具"
            placeholder="搜索工具或模型"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        </div>
      )}
      {query && !matching.size && <p role="status">没有匹配的工具，请更换关键词或素材。</p>}
      {(scene || model) && (
        <div className="studio-tools studio-tools-3d" role="group" aria-label="3D 创作">
          {scene && tile(scene)}
          {model && tile(model)}
        </div>
      )}
      <div className="studio-tools">{[...matching.values()].map((choice) => !is3d(choice.tool.kind) && tile(choice))}</div>
    </>
  )
}

function Toolbox({ start: opened, reuse, close, requestId }: { start: StudioStart; reuse: boolean; close: () => void; requestId: string }) {
  const [start, selectStart] = useState(opened)
  const { id, picture, index, result, visit } = start
  const { store } = visit
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const admin = useStore(store, (s) => holds(s, 'admin'))
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const options = useMemo(() => studioChoices(info, envs), [info, envs])
  const old = result?.made?.recipe
  const voice = options.find((c) => c.tool.kind === 'voice')
  const align = options.find((c) => c.tool.kind === 'align' && c.tool.audio)
  const [page, show] = useState<Page>(() => {
    if (id === null && voice) return newEditor(start.base, voice, studioDefault('voice'))
    if (reuse && (old ?? start.base).creation?.studio) return savedEditor(old ?? start.base, options, false)
    return { kind: 'choose' }
  })
  const [original, replace] = useState(start.source)
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState<{ leave(): void }>()
  const [error, tell] = useState('')
  const [inspecting, inspect] = useState(false)
  const request = useRef(0)
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const connected = useStore(store, (s) => s.online && start.cuts === store.cuts)
  const source = page.kind === 'split' ? page.source : original
  const three = !!result?.mesh || !!source?.mesh || (page.kind === 'edit' && is3d(page.initial.studio.spec.kind))
  const node = useStore(store, (s) => (three && id !== null ? s.doc.nodes[id] : undefined))
  const stale = useMemo(() => (three ? sourceProblem(start, readImage(node)) : undefined), [three, start, node])
  const online = connected && !stale
  const choose = page.kind === 'choose'
  const list = options.filter(
    (c) => studioAccepts(c.tool, source) && (page.kind !== 'split' || c.tool.kind === 'layerd' || c.tool.kind === 'layered'),
  )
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
      jump(store, library ? placeAt('models') : engineAt(plugins, choice?.engine.plugin).at)
    })
  const ask = () => {
    const which = source?.mesh
      ? `第 ${index + 1} 个结果附带的 3D 模型`
      : result
        ? index === picture?.current
          ? '当前显示的素材'
          : `第 ${index + 1} 个结果`
        : '已保存的创作参数'
    const text =
      picture && (result || picture.recipe?.creation?.studio)
        ? `请用本机创作工具处理画布上「${cardTitle(store.state.doc, picture)}」的${which}，保留原卡片，另存为新卡。我的要求是：`
        : '请用本机声音设计工具新建配音卡。我的台词和声音要求是：'
    close()
    store.set({ ...(id !== null && { showNode: id }), openAgent: true, agentDrafts: [{ name: title, text }, ...store.state.agentDrafts] })
  }
  const create = (choice: Choice, studio: Studio, prompt?: string) => change(newEditor(start.base, choice, studio, prompt))
  const begin = async (choice: Choice, input = source, transfer?: { mask?: StudioMedia; edits?: Edit[] }) => {
    if (choice.tool.kind === 'voice') return create(choice, studioDefault('voice'))
    if (!input || !studioAccepts(choice.tool, input)) return
    const token = ++request.current
    inspect(true)
    tell('')
    try {
      const first = await resolvedMedia(input)
      const mask = transfer?.mask && (await resolvedMedia(transfer.mask))
      if (
        !visit.here() ||
        !active.current ||
        token !== request.current ||
        !store.state.online ||
        start.cuts !== store.cuts ||
        !holds(store.state, 'edit')
      )
        return
      if (is3d(choice.tool.kind) && id !== null) {
        const problem = sourceProblem(start, readImage(store.state.doc.nodes[id]))
        if (problem) return tell(problem)
      }
      const studio = studioDefault(choice.tool.kind, first, choice.tool.reconstruction)
      if (studio.spec.kind === 'ocr') {
        const expected = sourceExpected(result, first)
        if (expected) studio.spec.expected = expected
      }
      if (studio.spec.kind === 'retype' && transfer?.edits) studio.spec.edits = transfer.edits
      if (mask) {
        studio.media.push(mask)
        if (studio.spec.kind === 'separate') studio.spec.visual = 'video'
        if (studio.spec.kind === 'keyer') studio.spec.hint = 'video'
      }
      create(choice, studio)
    } catch (e) {
      if (token === request.current) tell(wordsOf(e, '无法读取原素材').message)
    } finally {
      if (token === request.current) inspect(false)
    }
  }
  const chooseMedia = (media: StudioMedia) => {
    replace(media)
    change({ kind: 'choose' })
  }
  const retype = options.find((c) => c.tool.kind === 'retype')
  const ocr = options.find((c) => c.tool.kind === 'ocr')
  const pending = useRef(false)
  const save = async (action: Parameters<typeof saveStudio>[1], keepOpen = false) => {
    if (pending.current || !active.current) {
      if (keepOpen) throw new Error('创作工具箱已关闭或正在保存')
      return
    }
    pending.current = true
    setBusy(true)
    tell('')
    try {
      await saveStudio(start, action, keepOpen ? randomId() : requestId, () => active.current)
      if (!keepOpen && active.current && visit.here()) close()
    } catch (e) {
      if (keepOpen) throw e
      tell(wordsOf(e, '保存失败，请重试').message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const resultTitle = result && resultsTitle(result)
  const heading = choose
    ? title
    : page.kind === 'edit'
      ? studioTitle[page.initial.studio.spec.kind]
      : page.kind === 'split'
        ? '继续拆层'
        : page.kind === 'layers'
          ? '编辑图层'
          : page.kind === 'results'
            ? resultTitle
            : '追踪蒙版'
  const tracking = result?.tracking
  const previous = old?.creation?.studio
  const tracked = previous?.spec.kind === 'track' ? previous.media[0] : undefined
  const maskTools = (clip: StudioMedia, mask: StudioMedia) =>
    (['matte', 'clean', 'keyer', 'videoEdit', 'separate'] as const).map((kind) => {
      const choice = options.find((c) => c.tool.kind === kind && studioAccepts(c.tool, clip))
      return (
        choice &&
        kind !== previous?.spec.kind && (
          <button
            type="button"
            className="btn"
            key={kind}
            disabled={inspecting || busy}
            data-studio-handoff={kind}
            onClick={() => void begin(choice, clip, { mask })}
          >
            用原片和蒙版 · {studioTitle[kind]}
          </button>
        )
      )
    })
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
          {picture && cardTitle(store.state.doc, picture)}
          {result && picture && picture.results.length > 1 ? ` · 结果 ${index + 1}` : ''}
        </span>
        {choose && source?.asset === start.source?.asset && source?.mesh === start.source?.mesh && (
          <button type="button" className="btn studio-agent" disabled={!online} onClick={ask}>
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
          key={page.initial.studio.spec.kind}
          start={start}
          page={page}
          options={options}
          dirty={setDirty}
          busy={busy}
          online={online}
          error={stale || error}
          save={(action) => void save(action)}
          setup={admin ? setup : undefined}
          ocr={ocr ? (media) => guard(() => void begin(ocr, media)) : undefined}
          retype={retype ? (media, edits) => guard(() => void begin(retype, media, { edits })) : undefined}
          createCard={(media, name) => save({ media, name }, true)}
          close={close}
          {...(voice && {
            voice: (prompt, language, description = '') =>
              guard(() => create(voice, { media: [], spec: { kind: 'voice', language, description } }, prompt)),
          })}
          {...(align && {
            align: (media, transcript, language) =>
              guard(() => create(align, { media: [media], spec: { kind: 'align', language, transcript } })),
          })}
        />
      ) : (
        <div className="studio-body" key={page.kind}>
          {page.kind === 'layers' && id !== null && result?.layers && (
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
          {page.kind === 'results' && id !== null && result && (
            <StudioResults
              start={start}
              result={result}
              busy={busy || inspecting}
              online={online}
              options={options}
              begin={(choice, input) => void begin(choice, input)}
              create={create}
              edit={(studio) => change(savedEditor(result.made!.recipe, options, false, studio))}
              maskTools={maskTools}
              selectVoice={(index) => {
                const result = picture.results[index]!
                const source = studioMedia(result)
                selectStart({ ...start, index, result, source })
                replace(source)
                tell('')
              }}
              chooseMedia={chooseMedia}
              save={(media, name, lineart = false) => void save({ media, name, lineart })}
              retype={retype ? (edits) => void begin(retype, studioMedia(result), { edits }) : undefined}
            />
          )}
          {page.kind === 'mask' && tracking && (
            <div className="studio-mask">
              <Preview media={tracking.mask} label="黑白蒙版" />
              <p>{tracking.points.length} 个追踪点，可在「运动提示」或「轨迹生成」中复用。</p>
              <div className="studio-shortcuts">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !online}
                  onClick={() => void save({ media: tracking.mask, name: '追踪蒙版' })}
                >
                  {busy ? '正在保存…' : '蒙版另存为新卡'}
                </button>
                {tracked && maskTools(tracked, tracking.mask)}
              </div>
            </div>
          )}
          {(choose || page.kind === 'split') && (
            <div className="studio-chooser">
              <div className="studio-origin">
                {source && <Preview key={source.asset} media={source} label={choose ? '创作素材' : '选中的图层'} />}
                {choose && result?.made?.note && <small className="studio-warn">结果说明：{result.made.note}</small>}
                {choose && (
                  <MediaPicker
                    store={store}
                    label={source ? '更换创作素材' : '选择创作素材'}
                    kinds={['image', 'video', 'audio']}
                    onPick={chooseMedia}
                  />
                )}
              </div>
              <div className="studio-list">
                {choose && (
                  <div className="studio-shortcuts">
                    {resultTitle && (
                      <button
                        type="button"
                        className="btn"
                        data-studio-results=""
                        disabled={!!result?.mesh && !online}
                        onClick={() => change({ kind: 'results' })}
                      >
                        {resultTitle}
                      </button>
                    )}
                    {picture?.recipe?.creation?.studio && (
                      <button
                        type="button"
                        className="btn"
                        aria-label="编辑当前参数"
                        disabled={is3d(picture.recipe.creation.studio.spec.kind) && !online}
                        onClick={() => change(savedEditor(start.base, options, true))}
                      >
                        <Pencil />
                        编辑当前参数 · {studioTitle[picture.recipe.creation.studio.spec.kind]}
                      </button>
                    )}
                    {old?.creation?.studio && (
                      <button
                        type="button"
                        className="btn"
                        disabled={is3d(old.creation.studio.spec.kind) && !online}
                        onClick={() => change(savedEditor(old, options, false))}
                      >
                        复用结果参数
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
                <ToolList
                  key={source?.mesh ?? source?.asset}
                  list={list}
                  inspecting={inspecting || !online}
                  begin={(choice) => void begin(choice)}
                />
                {!list.length && (
                  <p role="status">
                    {info.starting
                      ? '正在检查本地引擎…'
                      : source
                        ? '没有可用于此素材的本地模型。'
                        : '安装声音设计模型，或选择素材使用其他工具。'}
                  </p>
                )}
                <StudioSetup
                  store={store}
                  online={online}
                  info={info}
                  media={source}
                  choices={list}
                  split={!choose}
                  open={
                    admin
                      ? (where) => {
                          close()
                          jump(store, where)
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          )}
          {inspecting && <p role="status">正在读取素材信息…</p>}
          {(error || !online) && <p role="alert">{stale || error || '连接已更改，请重新打开创作工具箱'}</p>}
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
      <StudioAsks store={store} />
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
      if (!next.review) delete next.review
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
  ocr,
  retype,
  createCard,
  voice,
  align,
  close,
}: Pick<EditorProps<StudioKind>, 'voice' | 'align'> & {
  start: StudioStart
  close(): void
  page: Editing
  options: Choice[]
  dirty: (dirty: boolean) => void
  busy: boolean
  online: boolean
  error: string
  save: (action: Parameters<typeof saveStudio>[1]) => void
  setup: ((choice: Choice | undefined, library?: boolean) => void) | undefined
  ocr: ((media: StudioMedia) => void) | undefined
  retype: ((media: StudioMedia, edits: Edit[]) => void) | undefined
  createCard: (media: StudioMedia, name: string) => Promise<void>
}) {
  const { store } = start.visit
  const { draft, change, reset, keys, move, undo, redo } = useHistory(page.initial)
  const { studio, prompt } = draft
  const { spec, media } = studio
  const info = useStore(store, (s) => s.backend)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const conflict = useStore(store, (s) => (page.update && start.id !== null ? updateProblem(s, start) : undefined))
  const changed = !equal(draft, page.initial)
  const focus = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const input = focus.current?.querySelector<HTMLInputElement>('[aria-label="新文字 1"]')
    if (input) {
      input.focus()
      input.select()
    } else focus.current?.focus({ preventScroll: true })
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
  const withSteps = page.update && start.picture && stepsOf(start.picture).some((step) => step.on)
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
  const required = studioNeedsPrompt(spec.kind)
  const prompted =
    (required && spec.kind !== 'voice') ||
    spec.kind === 'retarget' ||
    spec.kind === 'direct' ||
    spec.kind === 'annotate' ||
    spec.kind === 'relight' ||
    spec.kind === 'layered'
  const message =
    error ||
    failed ||
    blocker ||
    problem ||
    reason ||
    conflict ||
    (adjusted ? '当前参数需要重新适配，请另存为新卡' : withSteps ? '此卡包含编辑步骤，请先更新参数，再从卡片运行' : undefined)
  const first = media[0]
  const prior = start.result?.made?.recipe.creation?.studio
  const matches = first
    ? (start.result?.asset === first.asset && start.result.mesh === first.mesh) ||
      (prior?.media[0]?.asset === first.asset && prior.media[0].mesh === first.mesh)
    : prior?.spec.kind === 'voice'
  const related = matches ? start.result : undefined
  const output = studioOutput(studio)
  const size = studioNativeSize(studio)
  const pending = canSave && mayRun && !result
  const selectModel = (key: string) => {
    if (spec.kind === 'model3d') {
      const { reconstruction } = choices.find((c) => c.key === key)!.tool
      // The two PBR tools share controls. TripoSR has a different crop, mesh and texture contract.
      if (!!reconstruction !== (spec.resolution === 1024)) return change({ key, studio: studioDefault(spec.kind, first, reconstruction) })
    }
    change({ key })
  }
  const set = (spec: StudioSpec, items = media, text = prompt) =>
    change({ studio: { spec, media: items }, prompt: text, ...(draft.review && !equal(items, media) && { review: undefined }) })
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
          <select aria-label="本地模型" value={choice?.key ?? ''} disabled={busy || placing} onChange={(e) => selectModel(e.target.value)}>
            {!choice && (
              <option value="" disabled>
                {choices.length ? '选择模型' : '未安装匹配模型'}
              </option>
            )}
            {choices.map((c) => (
              <option key={c.key} value={c.key}>
                {c.model.name}
                {c.engine.name !== c.model.name && ` · ${c.engine.name}`}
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
        <span>{page.update ? '修改当前卡' : '新建卡片'}</span>
        <button type="button" className="btn" disabled={!undo || busy} aria-label="撤销修改" data-tip="撤销" onClick={() => move(-1)}>
          <Undo />
        </button>
        <button type="button" className="btn" disabled={!redo || busy} aria-label="重做修改" data-tip="重做" onClick={() => move(1)}>
          <Redo />
        </button>
      </div>
      <div className="studio-body" inert={busy || placing || (is3d(spec.kind) && !online)}>
        {choice && <StudioInstall choice={choice} store={store} online={online} />}
        {choice ? (
          <Editor
            store={store}
            choice={choice}
            studio={studio}
            prompt={prompt}
            setPrompt={(text) => change({ prompt: text })}
            set={set}
            {...(related && { result: related })}
            {...(start.id !== null && { start })}
            {...((spec.kind === 'align' || spec.kind === 'manga') && {
              close,
              review: draft.review,
              setReview: (review) => change({ review }),
            })}
            {...(spec.kind === 'align' && voice && { voice })}
            {...(spec.kind === 'voice' && align && { align })}
            {...(spec.kind === 'ocr' &&
              first &&
              retype && {
                retype: (edits) => retype(related && prior?.spec.kind === 'ocr' ? studioMedia(related) : first, edits),
              })}
            {...(spec.kind === 'retype' && first && ocr && { ocr: () => ocr(first) })}
            {...(spec.kind === 'remake' && { createCard })}
          />
        ) : (
          first && <Preview media={first} label="原素材" />
        )}
        {draft.review?.pages && <StudioExport data={draft.review} format="json" />}
        {prompted && (
          <label className="studio-prompt">
            全局提示词{required ? '' : '（选填）'}
            <textarea
              value={prompt}
              rows={2}
              aria-label="全局提示词"
              placeholder={promptHints[spec.kind]}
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
                  {sourceRole(studio, i)} ·{' '}
                  {spec.kind === 'scene3d' && i < spec.objects.length ? (
                    'GLB'
                  ) : (
                    <>
                      {m.kind === 'audio' ? '声音' : `${m.width} × ${m.height}`}
                      {m.duration ? ` · ${+m.duration.toFixed(2)} 秒` : ''}
                    </>
                  )}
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
            {output === 'audio' ? '声音' : `${output === 'image' ? '图片' : '视频'} · ${size.width} × ${size.height}`}
            {size.duration && spec.kind !== 'direct' && spec.kind !== 'reference' ? ` · ${+size.duration.toFixed(2)} 秒` : ''}
            {is3d(spec.kind) && ' + GLB'}
          </strong>
          <div role="status" aria-live="polite" className={message ? 'studio-warn' : ''}>
            {busy
              ? '正在保存…'
              : message ||
                (pending
                  ? '正在预检本地模型…'
                  : !mayRun
                    ? '你可以保存参数，但没有运行权限'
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
              更新参数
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

function sourceRole({ spec, media }: Studio, i: number) {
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
    case 'videoEdit':
      return i ? '重绘蒙版' : '原视频'
    case 'remake':
      return i ? `修改图 · 第 ${spec.frames[i - 1]} 帧` : '原视频'
    case 'separate':
      return i ? '声音引导蒙版' : media[0]?.kind === 'audio' ? '原声' : '原视频'
    case 'colorize':
      return i === 0 ? '上色参考' : i === 1 ? '对应线稿' : `目标线稿 ${i - 1}`
    case 'fusion':
      return `图 ${i + 1}（${spec.roles[i]}）`
    case 'retarget':
      return i ? '动作视频' : '人物全身图'
    case 'spatial':
      return `视角 ${i + 1}`
    case 'model3d':
      return '建模原图'
    case 'scene3d': {
      if (i < spec.objects.length) return `模型 ${i + 1} · ${spec.objects[i]!.name}`
      const owner = spec.objects.find((o) => o.material.texture === i)
      return owner ? `贴图 · ${owner.name}` : '动作视频'
    }
    case 'lip':
      return i ? '配音' : '原视频'
    case 'ink':
      return `原画 ${i + 1}`
    case 'tween':
      return i ? '结束线稿' : '起始线稿'
    case 'grade':
      return i ? '色调参考' : '原素材'
    case 'tryon':
      return i ? '服装图' : '人物照'
    case 'pins':
      return i ? '贴图' : '原视频'
    case 'matte':
      return i === 2 ? '背景图' : i ? '首帧蒙版' : '原视频'
    case 'clean':
      return i ? '消除蒙版' : '原视频'
    case 'keyer':
      return i ? '提示蒙版' : '绿幕原片'
    case 'manga': {
      const pageCount = media.length - spec.names.length
      return i < pageCount ? `漫画第 ${i + 1} 页` : `角色参考 · ${spec.names[i - pageCount]}`
    }
    case 'align':
      return media[0]?.kind === 'audio' ? '录音' : '原视频'
    case 'voice':
      return undefined
    case 'vector':
    case 'ocr':
    case 'retype':
    case 'concept':
    case 'move':
    case 'layerd':
    case 'layered':
      return '原图'
  }
}

function Editor({
  choice,
  studio,
  ...shared
}: Omit<EditorProps<StudioKind>, 'tool' | 'spec' | 'media'> & { choice: Choice; studio: Studio }) {
  const { spec, media } = studio
  const { store, set } = shared
  const props = { ...shared, tool: choice.tool, media }
  switch (spec.kind) {
    case 'voice':
      return <VoiceEditor {...props} spec={spec} />
    case 'align':
      return <AlignEditor {...props} spec={spec} />
    case 'ink':
      return <InkEditor {...props} spec={spec} />
    case 'pins':
      return <PinsEditor {...props} spec={spec} />
    case 'tween':
      return <TweenEditor {...props} spec={spec} />
    case 'manga':
      return <MangaEditor {...props} spec={spec} />
    case 'grade':
      return <GradeEditor {...props} spec={spec} />
    case 'vector':
      return <VectorEditor {...props} spec={spec} />
    case 'matte':
      return <MatteEditor {...props} spec={spec} />
    case 'keyer':
      return <KeyerEditor {...props} spec={spec} />
    case 'clean':
      return <CleanEditor {...props} spec={spec} />
    case 'tryon':
      return <TryonEditor {...props} spec={spec} />
    case 'ocr':
      return <OcrEditor {...props} spec={spec} />
    case 'retype':
      return <RetypeEditor {...props} spec={spec} />
    case 'concept':
      return <ConceptEditor {...props} spec={spec} />
    case 'videoEdit':
      return <VideoEditEditor {...props} spec={spec} />
    case 'remake':
      return <RemakeEditor {...props} spec={spec} />
    case 'separate':
      return <SeparateEditor {...props} spec={spec} />
    case 'colorize':
      return <ColorizeEditor {...props} spec={spec} />
    case 'fusion':
      return <FusionEditor {...props} spec={spec} />
    case 'retarget':
      return <RetargetEditor {...props} spec={spec} />
    case 'spatial':
      return <SpatialEditor {...props} spec={spec} />
    case 'model3d':
      return <Model3dEditor {...props} spec={spec} />
    case 'scene3d':
      return <Scene3dEditor {...props} spec={spec} />
    case 'lip':
      return <LipEditor {...props} spec={spec} />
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
