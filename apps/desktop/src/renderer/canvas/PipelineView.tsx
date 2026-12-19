/**
 * The 流程 detail section: what a picture would run as now, from its inputs to what it makes, as the kernel would send
 * it to the backend (`pipeline`). Nothing in it can be changed; the request itself, or the backend's own form of it
 * such as a ComfyUI workflow, can be read in full and copied, or opened in the engine's own editor.
 */
import { useContext, useEffect, useState, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { BackendSummary, PipelineInfo } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { currentInputs, outputName, placeOf, readImage, takes } from '@picreation/kernel/shared/image'
import { pageElsewhere, placeBlocker } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { loopback } from '../chrome/LanShare'
import { Engine, IconButton } from '../icons'
import { modelTitle, tierName } from '../labels'
import { placeAt } from '../places/places'
import { useEditSteps } from '../registry'
import { serverShell, shell } from '../shell'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { blockedTip, Chip, OnServer, Stat, Unavailable } from '../ui/labels'
import { RoleTag } from './EdgeChip'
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
}: {
  info: PipelineInfo
  doc: ProjectDocument
  steps: StepKinds
  title: string
  taken: ReturnType<typeof takes>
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
              <RoleTag role={input.role} />
              <span>{readImage(doc.nodes[input.node])?.name || '未命名'}</span>
            </span>
            {input.role === 'init' && r.init && (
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
          {taken.sampler && (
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
 * Why `page`, the address of backend `b`'s engine's page, cannot be opened from this page, as a state and why; null
 * when it can. One on a loopback address is only on the kernel's machine (仅本机), and so out of reach of a page on a
 * server, of an engine on a remote machine, and of a browser on another device. The gateway does not pass it on: it would hand
 * people an engine that runs any code. The desktop app opens no plain http address but its own machine's
 * (`opensExternally`).
 */
function pageBlocked(b: BackendSummary, page: string, server: boolean): { state: 'localOnly' | 'unsupported'; why: string } | null {
  const { protocol, hostname } = URL.canParse(page) ? new URL(page) : { protocol: '', hostname: '' }
  if (protocol === 'http:' || protocol === 'https:') {
    if (loopback(hostname)) {
      const here = shell !== undefined || (serverShell === undefined && loopback())
      const onServer = b.machine === SERVER_MACHINE || (b.machine === undefined && server)
      const at = onServer ? '服务器上' : b.machine !== undefined ? '远程机器上' : here ? undefined : '另一台电脑上'
      return at === undefined ? null : { state: 'localOnly', why: pageElsewhere(b.engine?.name ?? b.name, at) }
    }
    if (protocol === 'https:' || (!shell && !serverShell)) return null
  }
  return { state: 'unsupported', why: '只能打开本机或 https 地址' }
}

/**
 * 在 {engine} 中打开, for a picture whose model runs on a backend with `edit`: puts what it would run as into the engine's
 * own editor, such as a workflow into ComfyUI's list, and opens the engine's page in a browser. Greyed where that page
 * cannot be opened from here (`pageBlocked`), which starting the engine does not change, and while the engine is not
 * installed or not running (`placeBlocker`), beside the way to install or start it.
 */
function OpenInEngine({ store, id, model }: { store: Store; id: string; model: string }) {
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const server = useContext(OnServer)
  const at = placeOf(info, model)
  const b = info.backends.find((x) => x.id === at)
  if (!b?.edits) return null
  const engine = b.engine?.name ?? b.name
  const label = `在 ${engine} 中打开`
  const blocked = b.engine?.page === undefined ? null : pageBlocked(b, b.engine.page, server)
  if (blocked)
    return (
      <Unavailable look="icon-button small" label={label} reason={blocked.state} why={blocked.why}>
        <Engine />
      </Unavailable>
    )
  const standing = b.ready ? null : placeBlocker(info, envs, model, b.id)
  // What the 引擎与平台 fixes: a backend that is not ready is never one holding a model back for its server's owner.
  if (standing && (standing.state === 'uninstalled' || standing.state === 'stopped' || standing.state === 'key'))
    return (
      <span className="need-ways">
        <Unavailable look="icon-button small" label={label} reason={standing.refused ? 'invalidKey' : standing.state} why={standing.why}>
          <Engine />
        </Unavailable>
        <button className="link" onClick={() => store.set({ place: placeAt('engine', b.plugin) })}>
          去引擎与平台
        </button>
      </span>
    )
  const open = () =>
    void api.engineEdit(id).then(({ url }) => {
      const refused = pageBlocked(b, url, server)
      if (refused) return void toast(blockedTip(refused.state, refused.why))
      window.open(url, '_blank', 'noopener')
      toast(`已在 ${engine} 中打开`)
    }, act.failed)
  return (
    <IconButton label={label} small onClick={open}>
      <Engine />
    </IconButton>
  )
}

/** Picture `id`'s pipeline, asked of the kernel again whenever what it depends on changes. */
export function PipelineView({ store, id }: { store: Store; id: string }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const steps = useEditSteps(store)
  const p = readImage(doc.nodes[id])
  const recipe = p?.recipe
  const key = recipe ? JSON.stringify([recipe, currentInputs(doc, id), p.steps, placesKey(backend, [recipe.model])]) : ''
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

  // An imported picture was not made here: there is nothing for the kernel to work a pipeline out from.
  if (!recipe) return <p className="quiet">导入的图片没有生成参数，也就没有流程。</p>
  if (!shown) return <p className="quiet">正在读取流程…</p>
  if ('error' in shown) return <p className="flow-problem">无法读取流程：{shown.error}</p>
  const { info } = shown
  // A backend's own form of the request is what a user can take elsewhere, such as a workflow to load in ComfyUI.
  const data = info.description ? { title: info.description.title, body: info.description.body } : { title: '请求', body: info.request }
  const json = JSON.stringify(data.body, null, 2)
  const copy = () => void navigator.clipboard.writeText(json).then(() => toast(`已复制${data.title}`), act.failed)
  return (
    <>
      {info.blocker && <p className="flow-problem">无法生成：{info.blocker}</p>}
      <Stages
        info={info}
        doc={doc}
        steps={steps}
        title={modelTitle(backend, library, { model: info.request.model, refs: recipe.refs })}
        // The request is in the backend's own ids, which the catalog's are not; the recipe is in the catalog's.
        taken={takes(backend, recipe)}
      />
      <div className="flow-raw">
        <button className="show-all" role="switch" aria-checked={raw} onClick={() => setRaw(!raw)}>
          原始数据
        </button>
        <button className="show-all" aria-description={`复制${data.title}的 JSON`} data-tip={`复制${data.title}的 JSON`} onClick={copy}>
          复制
        </button>
        <OpenInEngine store={store} id={id} model={recipe.model} />
      </div>
      {raw && (
        <pre className="flow-json" aria-label={data.title}>
          {json}
        </pre>
      )}
    </>
  )
}
