/**
 * The first run, drawn as a constellation in the middle of the empty canvas: one star per thing a first picture needs
 * (a graphics card the engines run on, an engine, a model, then the picture itself). The star being worked on glows,
 * a finished one lights up and the line runs on to the next; the action for the current star sits underneath.
 * Downloads go on in the background, so the canvas stays usable. Once a backend has made the first picture the stars
 * fade into the sky. Backends that keep no library of their own (the demo one) need none of this.
 */
import { useEffect, useState } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { LibraryItem } from '@picreation/plugin-api'
import { readImage, runnableModels } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { duration } from '../motion'
import { sparkle } from '../sparkle'
import { useStore, type Store } from '../store'
import { SettingsText } from './settings/sections'

type State = 'done' | 'current' | 'waiting' | 'blocked'

interface Step {
  name: string
  state: State
  /** What it stands at, in a few words. */
  status: string
}

const percent = (item: LibraryItem) => `${Math.round((item.progress?.fraction ?? 0) * 100)}%`

/** Whether a backend has made a picture in `doc`: a picture brought in was made elsewhere, and is no first picture. */
export const madeHere = (doc: ProjectDocument): boolean =>
  Object.values(doc.nodes).some((n) => readImage(n)?.results.some((r) => r.made) ?? false)

/** Where the four steps stand, from the backend's library, the runtimes and the document. */
function useSteps(
  store: Store,
): { steps: Step[]; engine?: LibraryItem; model?: LibraryItem; downloading: boolean; problem?: string } | null {
  const backend = useStore(store, (s) => s.backend)
  const components = useStore(store, (s) => s.components)
  const doc = useStore(store, (s) => s.doc)
  const library = backend.library
  if (!library) return null
  const made = madeHere(doc)
  const engines = library.items.filter((i) => i.kind === 'engine')
  const activeEngine = engines.find((i) => i.active)
  const engine = activeEngine ?? engines.find((i) => i.state === 'downloading') ?? engines.find((i) => i.recommended)
  const models = library.items.filter((i) => i.kind === 'model')
  const model = models.find((i) => i.state === 'downloading') ?? models.find((i) => i.recommended) ?? models[0]
  // CUDA that cannot run here (no NVIDIA driver, or one too old) is the one thing the user must fix outside the app.
  const cuda = components.filter((c) => c.id.startsWith('cuda-'))
  const gpuProblem = cuda.length > 0 && cuda.every((c) => c.state === 'unavailable') ? cuda[0]?.problem : undefined

  const gpu: Step = gpuProblem
    ? { name: '显卡', state: 'blocked', status: gpuProblem }
    : { name: '显卡', state: 'done', status: engine?.note?.split('，')[0] ?? '已就绪' }
  const engineStep: Step = activeEngine
    ? { name: '引擎', state: 'done', status: '已安装' }
    : engine?.state === 'downloading'
      ? { name: '引擎', state: 'current', status: `下载中 ${percent(engine)}` }
      : { name: '引擎', state: gpu.state === 'done' ? 'current' : 'waiting', status: '未安装' }
  // A model counts once it can run: one whose engine is missing, or whose platform has no key, is not yet of use.
  const usable = runnableModels(backend).length
  const modelStep: Step = usable
    ? { name: '模型', state: 'done', status: `${usable} 个可用` }
    : model?.state === 'downloading'
      ? { name: '模型', state: 'current', status: `下载中 ${percent(model)}` }
      : {
          name: '模型',
          state: engineStep.state === 'done' || engineStep.status.startsWith('下载中') ? 'current' : 'waiting',
          status: '未安装',
        }
  const first: Step = made
    ? { name: '第一张图', state: 'done', status: '已生成' }
    : { name: '第一张图', state: backend.ready ? 'current' : 'waiting', status: backend.ready ? '可以开始' : '等待上一步' }
  const downloading = library.items.some((i) => i.state === 'downloading')
  return {
    steps: [gpu, engineStep, modelStep, first],
    ...(engine ? { engine } : {}),
    ...(model ? { model } : {}),
    downloading,
    ...(library.problem ? { problem: library.problem } : {}),
  }
}

const GAP = 190

export function Onboarding({ store, onFirstPicture, onDone }: { store: Store; onFirstPicture(): void; onDone(): void }) {
  const found = useSteps(store)
  const shared = useStore(store, (s) => s.models.found)
  const [gone, setGone] = useState(false)
  const [fading, setFading] = useState(false)
  const all = !!found && found.steps.every((s) => s.state === 'done')

  // Finished: the constellation fades into the sky, shedding a little light as it goes.
  useEffect(() => {
    if (!all || gone) return
    setFading(true)
    const centre = { x: innerWidth / 2, y: innerHeight / 2 }
    for (let i = 0; i < 4; i++) sparkle(centre.x + (i - 1.5) * GAP, centre.y - 20, { count: 6, spread: 14 })
    const timer = setTimeout(
      () => {
        setGone(true)
        onDone()
      },
      duration('glide', 1200),
    )
    return () => clearTimeout(timer)
  }, [all, gone, onDone])

  if (!found || gone) return null
  const { steps, engine, model, downloading, problem } = found
  const current = steps.find((s) => s.state === 'current' || s.state === 'blocked')
  const width = GAP * (steps.length - 1)

  return (
    <div className={`onboarding${fading ? ' fading' : ''}`} role="region" aria-label="开始使用">
      <svg className="constellation" width={width + 80} height={56} viewBox={`-40 -28 ${width + 80} 56`} aria-hidden="true">
        {steps.slice(1).map((s, i) => (
          <line key={s.name} className={steps[i]?.state === 'done' ? 'on' : ''} x1={i * GAP} y1={0} x2={(i + 1) * GAP} y2={0} />
        ))}
        {steps.map((s, i) => (
          <g key={s.name} className={`star ${s.state}`} transform={`translate(${i * GAP} 0)`}>
            <circle className="halo" r={22} />
            <path transform="scale(1.4)" d="M0 -9 C1 -2 2 -1 9 0 C2 1 1 2 0 9 C-1 2 -2 1 -9 0 C-2 -1 -1 -2 0 -9 Z" />
          </g>
        ))}
      </svg>
      <ol className="onboarding-steps" style={{ width: width + 160 }}>
        {steps.map((s) => (
          <li key={s.name} className={s.state}>
            <span className="onboarding-name">{s.name}</span>
            <span className="onboarding-status">{s.status}</span>
          </li>
        ))}
      </ol>
      {current && !fading && (
        <div className="onboarding-actions">
          {current.name === '显卡' && (
            <a className="pill" href="https://www.nvidia.com/drivers" target="_blank" rel="noreferrer">
              更新显卡驱动
            </a>
          )}
          {current.name === '引擎' && engine && engine.state !== 'downloading' && (
            <button className="pill primary" onClick={() => void act.library.download(engine.id)}>
              安装推荐引擎{engine.size ? ` · ${Math.round(engine.size / 1e6)} MB` : ''}
            </button>
          )}
          {/* No engine to offer, as when the list of releases could not be read: why, and where the engines are. */}
          {current.name === '引擎' && !engine && (
            <p className="onboarding-note">
              <SettingsText store={store} text={`${problem ?? '没有可安装的引擎'}，可在「设置 › 引擎」中查看`} />
            </p>
          )}
          {current.name === '模型' && model && model.state !== 'downloading' && (
            <button className="pill primary" onClick={() => void act.library.download(model.id)}>
              下载推荐模型 · {model.name}
            </button>
          )}
          {current.name === '模型' &&
            shared.map((f) => (
              <button key={f.path} className="pill" onClick={() => void act.models.import([f.path])}>
                共用 {f.tool} 模型文件夹
              </button>
            ))}
          {current.name === '模型' && (
            <button className="pill" onClick={() => void act.models.importPaths('folder')}>
              导入模型文件夹…
            </button>
          )}
          {current.name === '第一张图' && (
            <button className="pill primary" onClick={onFirstPicture}>
              生成第一张图
            </button>
          )}
        </div>
      )}
      {downloading && !fading && <p className="onboarding-note">下载在后台进行，期间可以继续使用画布。</p>}
    </div>
  )
}
