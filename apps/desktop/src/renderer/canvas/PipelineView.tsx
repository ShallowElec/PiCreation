/**
 * The 流程 detail section: what a picture would run as now, from its inputs to what it makes, as the kernel would send
 * it to the backend (`pipeline`), or, while it shows an older result made from other settings than it runs now, what
 * made that result. Nothing in it can be changed; the request itself, or the backend's own form of it such as a ComfyUI
 * workflow, can be read in full and copied. The card's menu opens what the picture runs now in the engine's own editor
 * (cardActions.tsx).
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { PipelineInfo } from '@picreation/kernel/shared/api'
import {
  currentInputs,
  inputName as nodeName,
  inputSlot,
  modelInputs,
  olderMade,
  outputName,
  readImage,
  roleName,
  runRecipe,
  settingsFor,
  takes,
  type Role,
} from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { stepsOf } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { api } from '../bridge'
import { cardsSaved } from '../film/project'
import { modelTitle, tierName } from '../labels'
import { useEditSteps } from '../registry'
import { Said } from '../said'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { Chip, Stat } from '../ui/labels'
import { DiffChips } from './DiffChips'
import { hueOf } from './EdgeChip'
import type { StepKinds } from './EditLayer'
import { placesKey } from './hooks/useCheck'

type Model = PipelineInfo['models'][number]

/** A file's name and, when the library knows its bytes, the short hash other tools show, with the full one on hover. */
function Hashed({ name, model }: { name: string; model: Model | undefined }) {
  return (
    <>
      {name}
      {model?.autov2 && (
        <span className="flow-hash" data-tip={`SHA-256 ${model.sha256}`}>
          {model.autov2}
        </span>
      )}
    </>
  )
}

function Stage({ name, children }: { name: string; children: ReactNode }) {
  return (
    <li className="flow-stage">
      <span className="flow-name">{name}</span>
      <div className="flow-lines">{children}</div>
    </li>
  )
}

const fixed = (n: number) => n.toFixed(2)

/**
 * The stages of `info` from the inputs down to the output; `steps` names its edit steps, `title` its model where no
 * backend offers it, `taken` the settings its model takes, as the inspector shows them. Each value is a field of its own.
 */
function Stages({
  info,
  doc,
  steps,
  title,
  taken,
  inputName,
  showsStrength,
}: {
  info: PipelineInfo
  doc: ProjectDocument
  steps: StepKinds
  title: string
  taken: ReturnType<typeof takes>
  inputName(role: Role): string
  showsStrength: boolean
}) {
  const r = info.request
  const model = (kind: Model['kind'], id: string) => info.models.find((m) => m.kind === kind && m.id === id)
  const main = model('model', r.model)
  const vae = r.vae ? model('vae', r.vae) : undefined
  const engine = info.backend?.engine
  return (
    <ol className="flow">
      <Stage name="输入">
        <Stat label="提示词">{r.prompt || '无'}</Stat>
        {r.negative && <Stat label="反向提示词">{r.negative}</Stat>}
        {info.inputs.map((input) => (
          <span key={`${input.role} ${input.node}`} className="flow-input">
            <span className="flow-row">
              <span className="role-tag" style={hueOf(input.role)}>
                <span className="role-dot" />
                {inputName(input.role)}
              </span>
              <span>{nodeName(doc, input.node)}</span>
            </span>
            {input.role === 'init' && showsStrength && r.init && (
              <span className="flow-stats">
                <Stat label="重绘幅度" mono>
                  {fixed(r.init.strength)}
                </Stat>
              </span>
            )}
            {input.role === 'control' && r.control && (
              <span className="flow-stats">
                <Stat label="ControlNet">{model('control', r.control.adapter)?.name ?? r.control.adapter}</Stat>
                <Stat label="构图权重" mono>
                  {fixed(r.control.strength)}
                </Stat>
                <Stat label="介入时机" mono>
                  {fixed(r.control.start)}
                </Stat>
                <Stat label="终止时机" mono>
                  {fixed(r.control.end)}
                </Stat>
              </span>
            )}
          </span>
        ))}
      </Stage>
      <Stage name="模型">
        <span className="flow-row">
          <Hashed name={main?.name ?? title} model={main} />
          {r.tier && <Chip>{tierName(r.tier)}</Chip>}
        </span>
        {taken.vae && (
          <span className="flow-stats">
            <Stat label="VAE">{r.vae ? <Hashed name={vae?.name ?? r.vae} model={vae} /> : '模型自带'}</Stat>
          </span>
        )}
        {info.backend ? (
          <span className="flow-stats">
            <Stat label="运行于">{info.backend.name}</Stat>
            <Stat label="插件" mono>
              {info.backend.plugin} {info.backend.version}
            </Stat>
            {engine && (
              <Stat label="引擎" mono>
                {engine.name} {engine.version}
              </Stat>
            )}
          </span>
        ) : (
          <span className="quiet">没有可运行此模型的引擎或平台</span>
        )}
      </Stage>
      <Stage name="LoRA">
        {r.loras.length === 0 && <span>无</span>}
        {r.loras.map((l) => (
          <span key={l.id} className="flow-row">
            <Hashed name={model('lora', l.id)?.name ?? l.id} model={model('lora', l.id)} />
            <Stat label="权重" mono>
              {fixed(l.strength)}
            </Stat>
          </span>
        ))}
      </Stage>
      <Stage name="采样">
        <span className="flow-stats">
          {taken.sampler && <Stat label="采样器">{r.sampler}</Stat>}
          {taken.sampler && <Stat label="调度器">{r.scheduler}</Stat>}
          {taken.steps && (
            <Stat label="步数" mono>
              {r.steps}
            </Stat>
          )}
          {taken.cfg && (
            <Stat label="CFG" mono>
              {r.cfg}
            </Stat>
          )}
          {taken.sampler && (
            <Stat label="偏移" mono>
              {r.shift}
            </Stat>
          )}
          <Stat label="种子" mono>
            {r.seed ?? '随机'}
          </Stat>
        </span>
      </Stage>
      <Stage name="尺寸">
        <span className="flow-stats">
          <Stat label="宽×高" mono>
            {r.width}×{r.height}
          </Stat>
          {r.duration !== undefined && (
            <Stat label="时长" mono>
              {r.duration} 秒
            </Stat>
          )}
          {r.fps !== undefined && (
            <Stat label="帧率" mono>
              {r.fps} 帧/秒
            </Stat>
          )}
        </span>
      </Stage>
      <Stage name="编辑步骤">
        {info.steps.length === 0 && <span>无</span>}
        {info.steps.map((s) => (
          <span key={s.id}>{steps.get(s.kind)?.data.name ?? s.kind}</span>
        ))}
      </Stage>
      <Stage name="输出">
        <span>{outputName[r.kind]}</span>
      </Stage>
    </ol>
  )
}

/**
 * Picture `id`'s pipeline, asked of the kernel again whenever what it depends on changes: that of the older result it
 * shows while that was made from other settings than it runs now (`olderMade`), marked where it differs from its recipe.
 */
export function PipelineView({ store, id }: { store: Store; id: string }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const steps = useEditSteps(store)
  const p = readImage(doc.nodes[id])
  const recipe = p?.recipe
  const older = olderMade(doc, id)
  const result = older ? p?.current : undefined
  // What it runs with: its own recipe with the words of a text that feeds it joined, which change on the text and the line.
  const made = older
    ? [older.recipe, older.inputs]
    : recipe && [runRecipe(doc, id, recipe), currentInputs(doc, id), settingsFor(doc, id, recipe)]
  const key = recipe ? JSON.stringify([made, result, stepsOf(p), placesKey(backend, [(older?.recipe ?? recipe).model])]) : ''
  const [shown, setShown] = useState<{ info: PipelineInfo } | { error: Worded } | null>(null)
  const [raw, setRaw] = useState(false)
  // `key` changes with what the kernel works the pipeline out from, so the kernel is asked again then.
  useEffect(() => {
    if (!key) return
    let live = true
    cardsSaved(store, [id])
      .then(() => api.pipeline(id, result))
      .then(
        (info) => live && setShown({ info }),
        (error: unknown) => live && setShown({ error: act.wordsOf(error) }),
      )
    return () => {
      live = false
    }
  }, [store, key, id, result])

  // An imported picture was not made here: there is nothing for the kernel to work a pipeline out from.
  if (!recipe) return <p className="quiet">导入的图片没有生成参数，也就没有提交内容。</p>
  if (!shown) return <p className="quiet">正在读取提交内容…</p>
  if ('error' in shown)
    return (
      <>
        <p className="flow-problem">无法读取提交内容：{shown.error.message}</p>
        <Said text={shown.error.detail} />
      </>
    )
  const { info } = shown
  // A backend's own form of the request is what a user can take elsewhere, such as a workflow to load in ComfyUI.
  const data = info.description ? { title: info.description.title, body: info.description.body } : { title: '原始请求', body: info.request }
  const json = JSON.stringify(data.body, null, 2)
  const copy = () => void navigator.clipboard.writeText(json).then(() => toast(`已复制${data.title}`), act.failed)
  const shownRecipe = older?.recipe ?? recipe
  const inputSpec = modelInputs(backend, shownRecipe.model, shownRecipe.output)
  const inputName = (role: Role) => {
    const input = inputSlot(backend, shownRecipe.model, inputSpec, role)
    return input?.name ?? roleName[role]
  }
  return (
    <>
      {info.blocker && <p className="flow-problem">无法生成：{info.blocker}</p>}
      {older && p.results[p.current] && (
        <p className="flow-older">
          <span className="quiet-inline">这张结果的提交内容</span>
          <DiffChips store={store} doc={doc} then={p.results[p.current]} of={{ id, recipe }} />
        </p>
      )}
      <Stages
        info={info}
        doc={doc}
        steps={steps}
        title={modelTitle(backend, library, { model: info.request.model, refs: shownRecipe.refs })}
        // The request is in the backend's own ids, which the catalog's are not; the recipe is in the catalog's.
        taken={takes(backend, shownRecipe)}
        inputName={inputName}
        showsStrength={inputSpec.strength}
      />
      <div className="flow-raw">
        <button className="show-all" role="switch" aria-checked={raw} onClick={() => setRaw(!raw)}>
          原始请求
        </button>
        <button className="show-all" aria-description={`复制${data.title}的 JSON`} data-tip={`复制${data.title}的 JSON`} onClick={copy}>
          复制
        </button>
      </div>
      {raw && (
        <pre className="flow-json" aria-label={data.title}>
          {json}
        </pre>
      )}
    </>
  )
}
