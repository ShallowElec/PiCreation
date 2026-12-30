import { MESH_ID } from '@picreation/kernel/shared/mediaId'
import type { SceneSpec } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState } from 'react'
import { Preview } from './Preview'
import { jointNames } from './sceneMedia'
import type { Placement } from './sceneViewModel'
import type { openView } from './sceneViewStage'
import './sceneViewport.css'

type Props = {
  spec: SceneSpec
  media: StudioMedia[]
  index?: number
  joint?: number
  select?(index: number): void
  selectJoint?(joint: number | undefined): void
  change?(next: SceneSpec): void
  onFit?(bounds: Placement['fit'][]): void
}
const modes = [
  ['translate', '移动'],
  ['rotate', '旋转'],
  ['scale', '等比缩放'],
  ['inspect', '隐藏辅助线'],
] as const
type Mode = (typeof modes)[number][0]
export type ViewInput = Props & { mode: Mode; time: number }
const errors = {
  webgl: '无法启用 WebGL 2，请检查图形加速设置。',
  asset: '模型或材质无法读取，请检查项目素材。',
  lost: '三维预览已中断，请重新加载。',
  render: '无法绘制三维预览，请重试或检查显卡设置。',
  module: '预览组件载入失败，请检查连接。',
}
export type ViewStatus = { state: 'loading' | keyof typeof errors } | { state: 'ready'; duration: number }

export function SceneViewport(props: Props) {
  const [attempt, retry] = useState(0)
  const ids = props.spec.objects.map((_, i) => props.media[i]?.mesh ?? '')
  const key = ids.join(',')
  const fit = useRef(props.onFit)
  useLayoutEffect(() => {
    fit.current = props.onFit
  })
  useLayoutEffect(() => {
    fit.current?.([])
  }, [key, attempt])
  if (!ids.length || ids.some((id) => !MESH_ID.test(id))) {
    return (
      <div className="scene-view-area">
        <span role="status">请选择带三维模型的成品</span>
      </div>
    )
  }
  return <Viewer {...props} key={attempt} source={key} retry={() => retry((n) => n + 1)} />
}

function Viewer({ retry, source, ...props }: Props & { source: string; retry(): void }) {
  const { spec, media, index = 0, change, selectJoint } = props
  const joint = spec.objects[index]?.rig ? props.joint : undefined
  const [mode, setMode] = useState<Mode>('translate')
  const [cursor, seek] = useState<{ source: string; time: number }>()
  const time = cursor?.source === source ? cursor.time : spec.frame / spec.fps
  const [status, report] = useState<ViewStatus>({ state: 'loading' })
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<ReturnType<typeof openView> | null>(null)
  const latest = useRef<ViewInput>(null)
  useLayoutEffect(() => {
    latest.current = { ...props, joint, mode, time }
    view.current?.show(latest.current)
  })
  useLayoutEffect(() => {
    const el = canvas.current!
    if (typeof WebGL2RenderingContext === 'undefined') {
      report({ state: 'webgl' })
      return
    }
    let active = true
    void import('./sceneViewStage').then(
      ({ openView }) => {
        if (!active) return
        try {
          const context = el.getContext('webgl2', { antialias: true, alpha: false })
          if (!context) return report({ state: 'webgl' })
          view.current = openView(el, context, report)
          view.current.show(latest.current!)
        } catch {
          report({ state: 'render' })
        }
      },
      () => {
        if (active) report({ state: 'module' })
      },
    )
    return () => {
      active = false
      view.current?.dispose()
      view.current = null
    }
  }, [])
  const needsFit = status.state === 'webgl' && !!props.onFit
  useLayoutEffect(() => {
    if (!needsFit || typeof window.fetch !== 'function') return
    const request = new AbortController()
    void import('./sceneViewModel')
      .then(({ modelFits }) => modelFits(source.split(','), request.signal))
      .then(
        (fits) => {
          if (!request.signal.aborted) latest.current?.onFit?.(fits)
        },
        () => {
          if (!request.signal.aborted) report({ state: 'asset' })
        },
      )
    return () => request.abort()
  }, [source, needsFit])
  const { state } = status
  const ready = state === 'ready'
  const loading = state === 'loading'
  const duration = state === 'ready' ? status.duration : 0
  const error = !ready && !loading ? errors[state] : undefined
  const preview = media[index] ?? media[0]!
  const description = '拖动环绕，右键或按住 Shift 拖动平移。点按画面后滚轮缩放，也可使用方向键和加减键。'
  return (
    <div className="scene-view" aria-busy={loading}>
      <div className="scene-view-area">
        <canvas
          ref={canvas}
          aria-label="三维预览"
          aria-description={description}
          aria-hidden={!ready}
          tabIndex={ready ? 0 : -1}
          style={{
            width: `min(100cqw, ${(100 * spec.width) / spec.height}cqh)`,
            height: `min(100cqh, ${(100 * spec.height) / spec.width}cqw)`,
          }}
        />
        {loading && <span role="status">正在载入三维预览…</span>}
        {error && <Preview media={preview} label="原素材 · 非实时预览" />}
      </div>
      <div className="scene-view-bar">
        {error ? (
          <>
            <span role="alert">{error}</span>
            <button type="button" className="btn" onClick={retry}>
              重新加载预览
            </button>
          </>
        ) : (
          <>
            {change &&
              modes.map(([key, label]) => (
                <button
                  type="button"
                  className="btn"
                  key={key}
                  disabled={!ready}
                  aria-pressed={key === mode && joint === undefined}
                  onClick={() => {
                    selectJoint?.(undefined)
                    setMode(key === 'inspect' && mode === key && joint === undefined ? 'translate' : key)
                  }}
                >
                  {label}
                </button>
              ))}
            <button type="button" className="btn" disabled={!ready} onClick={() => view.current?.focus()}>
              {change ? '聚焦所选' : '复位视角'}
            </button>
            {!change && duration > 0 ? (
              <label>
                <input
                  aria-label="模型动画时间"
                  type="range"
                  min={0}
                  max={duration}
                  step="any"
                  value={Math.min(time, duration)}
                  onChange={(e) => seek({ source, time: e.currentTarget.valueAsNumber })}
                />
                {Math.min(time, duration).toFixed(2)} 秒
              </label>
            ) : (
              <small data-tip={description}>{joint === undefined ? '拖动环绕 · 点按后滚轮缩放' : `移动关节 · ${jointNames[joint]}`}</small>
            )}
          </>
        )}
      </div>
    </div>
  )
}
