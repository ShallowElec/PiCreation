import { useEffect, useRef, useState } from 'react'
import { worded } from '@picreation/kernel/shared/reason'
import type { Region } from '@picreation/kernel/shared/regions'
import { failed } from '../actions'
import { api, randomId } from '../bridge'
import { providerInUse } from '../chrome/settings/Agent'
import { Spark } from '../icons'
import { useStore, type Store } from '../store'
import './layoutAssistant.css'

type Plan = { prompt: string; regions: Region[] }
type Mode = 'words' | 'picture'

/** A trace is only a local guide. Even with one in view, planning from words never sends its picture. */
export function LayoutAssistant({
  store,
  width,
  height,
  prompt,
  asset,
  onPlan,
}: {
  store: Store
  width: number
  height: number
  prompt: string
  asset: string | undefined
  onPlan(plan: Plan, fromPicture: boolean): void
}) {
  const prefs = useStore(store, (s) => s.preferences.agent)
  const agent = useStore(store, (s) => s.agent)
  const provider = providerInUse(agent?.providers ?? [], prefs)
  const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
  const [mode, setMode] = useState<Mode>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [plan, setPlan] = useState<Plan>()
  const pending = useRef<string | undefined>(undefined)
  const picture = mode === 'picture'
  const missing = !provider?.loggedIn || provider.refused || !model
  const issue = missing
    ? '请先在「设置 › Agent」中登录并选择模型'
    : picture && !asset
      ? '请先选择描图底板'
      : !picture && !prompt.trim()
        ? '先写一句整体描述'
        : !picture && prompt.trim().length > 4000
          ? '小派规划一次最多接收 4000 个字符，请缩短整体描述'
          : ''

  useEffect(
    () => () => {
      const id = pending.current
      pending.current = undefined
      if (id) void api.agentLayoutAbort(id).catch(failed)
    },
    [],
  )

  const cancel = () => {
    const id = pending.current
    pending.current = undefined
    if (id) void api.agentLayoutAbort(id).catch(failed)
    setBusy(false)
    setProblem('')
    setMode(undefined)
    setPlan(undefined)
  }
  const send = async () => {
    if (pending.current || !provider || !model || issue) return
    const id = randomId()
    pending.current = id
    setBusy(true)
    setProblem('')
    try {
      const result = await api.agentLayout({
        id,
        provider: provider.id,
        model,
        width,
        height,
        prompt: picture ? '' : prompt.trim(),
        ...(picture && asset ? { asset } : {}),
      })
      // A reply can race a stop, or arrive after the person has been drawing in the meantime.
      if (pending.current === id) setPlan(result)
    } catch (error) {
      if (pending.current === id) setProblem(worded(error).message)
    } finally {
      if (pending.current === id) {
        pending.current = undefined
        setBusy(false)
      }
    }
  }

  return (
    <div className="layout-assistant">
      {!mode ? (
        <>
          <button type="button" className="ui-chip ui-accent" onClick={() => setMode('words')}>
            <Spark /> 小派规划
          </button>
          {asset && (
            <button type="button" className="ui-chip ui-accent" onClick={() => setMode('picture')}>
              看图拆框
            </button>
          )}
        </>
      ) : (
        <>
          {plan ? (
            <button
              type="button"
              className="ui-chip ui-accent"
              onClick={() => {
                onPlan(plan, picture)
                cancel()
              }}
            >
              预览草案 · {plan.regions.length} 个区域
            </button>
          ) : busy ? (
            <span role="status">{picture ? '小派正在看图…' : '小派正在规划布局…'}</span>
          ) : (
            <>
              <p role="status">
                {issue ||
                  `将${picture ? '这张底板的缩略图' : '整体描述和画面尺寸'}发给 ${provider?.name} · ${model}。${provider?.billing === 'metered' ? '可能产生费用。' : ''}`}
              </p>
              {problem && <p role="alert">{problem}</p>}
              {!issue && (
                <button type="button" className="ui-chip ui-accent" onClick={() => void send()}>
                  {picture ? '发送图片拆框' : '发送描述规划'}
                </button>
              )}
            </>
          )}
          <button type="button" className="link" onClick={cancel}>
            {busy ? '停止' : plan ? '舍弃草案' : '返回'}
          </button>
        </>
      )}
    </div>
  )
}
