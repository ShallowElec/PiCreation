/**
 * The 流程 detail section: what a picture would run as now, from its inputs to what it makes, as the kernel would send
 * it to the backend (`pipeline`). Nothing in it can be changed; the request itself, or the backend's own form of it
 * such as a ComfyUI workflow, can be read in full and copied.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { PipelineInfo } from '@picreation/kernel/shared/api'
import { currentInputs, inputEdges, outputName, readImage, roleName } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { tierName } from '../labels'
import { useEditSteps } from '../registry'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import type { StepKinds } from './EditLayer'
import { placesKey } from './hooks/useCheck'

/** The 流程 card's face: how much goes into the picture, in short. */
export function flowLines(doc: ProjectDocument, id: string): string[] {
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return []
  const steps = p.steps.filter((s) => s.on).length
  return [`${inputEdges(doc, id).length} 个输入 · ${p.recipe.loras.length} 个 LoRA · ${steps} 个编辑步骤`, '只读']
}

type Model = PipelineInfo['models'][number]

/** A file's name and, when the library knows its bytes, the short hash other tools show, with the full one on hover. */
function Hashed({ name, model }: { name: string; model: Model | undefined }) {
  return (
    <>
      {name}
      {model?.autov2 && (
        <span className="flow-hash" title={`SHA-256 ${model.sha256}`}>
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

/** The stages of `info` from the inputs down to the output; `steps` names its edit steps. */
function Stages({ info, doc, steps }: { info: PipelineInfo; doc: ProjectDocument; steps: StepKinds }) {
  const r = info.request
  const model = (kind: Model['kind'], id: string) => info.models.find((m) => m.kind === kind && m.id === id)
  const main = model('model', r.model)
  const vae = r.vae ? model('vae', r.vae) : undefined
  const engine = info.backend?.engine
  const inputs = info.inputs.map((input) => {
    const name = readImage(doc.nodes[input.node])?.name || '未命名'
    const how =
      input.role === 'init' && r.init
        ? ` · 强度 ${fixed(r.init.strength)}`
        : input.role === 'control' && r.control
          ? ` · ${model('control', r.control.adapter)?.name ?? r.control.adapter} · 强度 ${fixed(r.control.strength)} · 步数 ${fixed(r.control.start)}–${fixed(r.control.end)}`
          : ''
    return `${roleName[input.role]} · ${name}${how}`
  })
  return (
    <ol className="flow">
      <Stage name="输入">
        <span>描述：{r.prompt || '（空）'}</span>
        {r.negative && <span>不要出现：{r.negative}</span>}
        {inputs.map((line) => (
          <span key={line}>{line}</span>
        ))}
      </Stage>
      <Stage name="模型">
        <span>
          <Hashed name={main?.name ?? r.model} model={main} />
          {r.tier && ` · ${tierName(r.tier)}`}
        </span>
        <span>VAE：{r.vae ? <Hashed name={vae?.name ?? r.vae} model={vae} /> : '模型自带'}</span>
        <span className="quiet">
          {info.backend
            ? `${info.backend.name} · ${info.backend.plugin} ${info.backend.version}${engine ? ` · ${engine.name} ${engine.version}` : ''}`
            : '没有就绪的后端提供这个模型'}
        </span>
      </Stage>
      <Stage name="LoRA">
        {r.loras.length === 0 && <span>无</span>}
        {r.loras.map((l) => (
          <span key={l.id}>
            <Hashed name={model('lora', l.id)?.name ?? l.id} model={model('lora', l.id)} /> · {fixed(l.strength)}
          </span>
        ))}
      </Stage>
      <Stage name="采样">
        <span>
          {r.sampler} · {r.scheduler}
        </span>
        <span>
          {r.steps} 步 · CFG {r.cfg} · shift {r.shift}
        </span>
        <span>种子：{r.seed ?? '每次随机'}</span>
      </Stage>
      <Stage name="尺寸">
        <span>
          {r.width} × {r.height}
          {r.duration !== undefined && ` · ${r.duration} 秒`}
          {r.fps !== undefined && ` · ${r.fps} 帧/秒`}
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

/** Picture `id`'s pipeline, asked of the kernel again whenever what it depends on changes. */
export function PipelineView({ store, id }: { store: Store; id: string }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const steps = useEditSteps(store)
  const p = readImage(doc.nodes[id])
  const key = p?.recipe
    ? JSON.stringify([p.recipe, currentInputs(doc, id), p.steps, backend.id, backend.ready, placesKey(backend, [p.recipe.model])])
    : ''
  const [shown, setShown] = useState<{ info: PipelineInfo } | { error: string } | null>(null)
  const [raw, setRaw] = useState(false)
  // `key` changes with what the kernel works the pipeline out from, so the kernel is asked again then.
  useEffect(() => {
    if (!key) return
    let live = true
    api.pipeline(id).then(
      (info) => live && setShown({ info }),
      (error: unknown) => live && setShown({ error: error instanceof Error ? error.message : String(error) }),
    )
    return () => {
      live = false
    }
  }, [key, id])

  if (!shown) return <p className="quiet">正在读取流程…</p>
  if ('error' in shown) return <p className="flow-problem">没能读出流程：{shown.error}</p>
  const { info } = shown
  // A backend's own form of the request is what a user can take elsewhere, such as a workflow to load in ComfyUI.
  const data = info.description ? { title: info.description.title, body: info.description.body } : { title: '请求', body: info.request }
  const json = JSON.stringify(data.body, null, 2)
  const copy = () => void navigator.clipboard.writeText(json).then(() => toast(`已复制${data.title}`), act.failed)
  return (
    <>
      {info.blocker && <p className="flow-problem">现在还不能生成：{info.blocker}</p>}
      <Stages info={info} doc={doc} steps={steps} />
      <div className="flow-raw">
        <button className="show-all" role="switch" aria-checked={raw} onClick={() => setRaw(!raw)}>
          原始数据
        </button>
        <button className="show-all" title={`复制${data.title}的 JSON`} onClick={copy}>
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
