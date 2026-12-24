import { useEffect, useState } from 'react'
import type { FeedbackView } from '@picreation/kernel/shared/calls/feedback'
import * as act from '../actions'
import { feedback } from '../feedback'
import { onFirstGeneration } from '../activity'
import { holds, useStore, type Store } from '../store'
import { Status } from '../ui/labels'
import { Group, Row } from './settings/primitives'

const GITHUB = 'https://github.com/ShallowElec/PiCreation/issues/new/choose'

type ReportType = 'bug' | 'idea' | 'other'

const status = {
  open: '已收到',
  triaged: '已分类',
  in_progress: '处理中',
  resolved: '已解决',
  ignored: '不再处理',
} as const

function useFeedback(active = true): [FeedbackView | null, (command: Parameters<typeof feedback>[0]) => Promise<FeedbackView>, boolean] {
  const [view, setView] = useState<FeedbackView | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    if (active)
      void feedback({ action: 'info' }).then(
        (next) => {
          setView(next)
          setUnavailable(false)
        },
        () => setUnavailable(true),
      )
  }, [active])
  const call = async (command: Parameters<typeof feedback>[0]) => {
    const next = await feedback(command)
    setView(next)
    setUnavailable(false)
    return next
  }
  return [view, call, unavailable]
}

/** The app-wide first choice. It waits for the existing welcome screen to end and requires readable feedback preferences. */
export function FeedbackPrompt({ store }: { store: Store }) {
  const firstRun = useStore(store, (s) => s.firstRun)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const [view, call] = useFeedback(mayOwn)
  const [dismissed, setDismissed] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [kernel, setKernel] = useState(true)
  const [crash, setCrash] = useState(true)
  useEffect(() => {
    if (view?.enabled !== null) return
    if (view.kernel !== undefined) setKernel(view.kernel ?? true)
    if (view.crash !== undefined) setCrash(view.crash ?? true)
  }, [view])
  if (!mayOwn || firstRun || !view?.configured) return null
  if (!dismissed && view.recovery) return <RecoveryPrompt call={call} />
  if (dismissed || view.enabled !== null)
    return view.activity && (view.activity.funnel === null || view.activity.usage === null) ? <ActivityPrompt /> : null
  const save = (enabled: boolean) => {
    // Declining must leave the workbench usable even if the preferences cannot be saved.
    if (!enabled) setDismissed(true)
    void call({
      action: 'consent',
      enabled,
      ...(view.kernel !== undefined ? { kernel: enabled ? kernel : false } : {}),
      ...(view.crash !== undefined ? { crash: enabled ? crash : false } : {}),
    }).catch(act.failed)
  }
  return (
    <div className="feedback-prompt" role="dialog" aria-modal="true" aria-label="帮助改进 PiCreation">
      <section>
        <h2>帮助改进 PiCreation</h2>
        <p>感谢你愿意分享问题。开启后，PiCreation 会把已确认的故障摘要发送到 shitfind.com，帮助我们修复问题。</p>
        <p>不会上传提示词、图片、项目内容、文件路径、API 密钥、登录令牌或原始日志。你可随时在设置中关闭并撤回待发送内容。</p>
        <label>
          <input
            aria-label="自动发送故障诊断"
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.currentTarget.checked)}
          />
          自动发送故障诊断
        </label>
        <div className="feedback-choices" hidden={!enabled}>
          {view.kernel !== undefined && (
            <label>
              <input type="checkbox" checked={kernel} onChange={(event) => setKernel(event.currentTarget.checked)} />
              分享模型导入与下载、引擎安装与运行、生成、保存、导出和插件异常停用的故障摘要
            </label>
          )}
          {view.crash !== undefined && (
            <label>
              <input type="checkbox" checked={crash} onChange={(event) => setCrash(event.currentTarget.checked)} />
              下次正常打开时询问是否分享崩溃恢复报告
            </label>
          )}
        </div>
        <footer>
          <button type="button" className="pill" onClick={() => save(false)}>
            不分享
          </button>
          <button type="button" className="pill primary" onClick={() => save(enabled)}>
            确认选择
          </button>
        </footer>
      </section>
    </div>
  )
}

function ActivityPrompt() {
  const [question, setQuestion] = useState<{ choices: NonNullable<FeedbackView['activity']>; done: () => void }>()
  const [usage, setUsage] = useState(false)
  const [funnel, setFunnel] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const waiting = Promise.withResolvers<void>()
    let active = true
    const stop = onFirstGeneration(async () => {
      const view = await feedback({ action: 'info' }).catch(act.failed)
      if (!view) return
      const { activity } = view
      if (!active || !activity || (activity.usage !== null && activity.funnel !== null)) return
      setQuestion({ choices: activity, done: waiting.resolve })
      await waiting.promise
    })
    return () => {
      active = false
      stop()
      waiting.resolve()
    }
  }, [])
  if (!question) return null
  const finish = () => {
    setQuestion(undefined)
    question.done()
  }
  const save = (allow: boolean) => {
    setBusy(true)
    const choices = {
      ...(question.choices.usage === null && { usage: allow && usage }),
      ...(question.choices.funnel === null && { funnel: allow && funnel }),
    }
    void feedback({ action: 'activity', choices }).catch(act.failed).finally(finish)
  }
  return (
    <div className="feedback-prompt" role="dialog" aria-modal="true" aria-label="分享匿名统计">
      <section>
        <h2>愿意分享匿名统计吗？</h2>
        <p>感谢你帮助改进 PiCreation。你可以分别选择，也可以跳过并继续生成。</p>
        <p>
          只向 {question.choices.origin} 发送步骤编号或使用次数及版本号，汇总后交给
          Shitfind。不会上传凭证、设备标识、提示词、图片或项目内容。可在帮助与反馈中随时关闭。
        </p>
        {question.choices.usage === null && (
          <label>
            <input type="checkbox" checked={usage} onChange={(event) => setUsage(event.currentTarget.checked)} />
            分享启动次数和图片生成、导出结果计数
          </label>
        )}
        {question.choices.funnel === null && (
          <label>
            <input type="checkbox" checked={funnel} onChange={(event) => setFunnel(event.currentTarget.checked)} />
            参与首次出图统计（开始生成 → 生成成功 → 导出成功）
          </label>
        )}
        <footer>
          <button type="button" className="pill" disabled={busy} onClick={() => save(false)}>
            不再询问
          </button>
          <button type="button" className="pill" disabled={busy} onClick={finish}>
            本次跳过
          </button>
          <button type="button" className="pill primary" disabled={busy} onClick={() => save(true)}>
            确认并生成
          </button>
        </footer>
      </section>
    </div>
  )
}

function RecoveryPrompt({ call }: { call: ReturnType<typeof useFeedback>[1] }) {
  const [preview, setPreview] = useState<FeedbackView['preview']>()
  const [opening, setOpening] = useState(false)
  const open = () => {
    setOpening(true)
    void call({ action: 'previewCrash' })
      .then((next) => setPreview(next.preview))
      .catch(act.failed)
      .finally(() => setOpening(false))
  }
  const discard = () => void call({ action: 'discardCrash' }).catch(act.failed)
  const send = () => preview && void call({ action: 'send', draft: preview.draft }).catch(act.failed)
  return (
    <div className="feedback-prompt" role="dialog" aria-modal="true" aria-label="上次异常停止">
      <section>
        <h2>上次异常停止</h2>
        <p>发现一份本机恢复报告。它不会自动发送，请先预览后确认，或直接丢弃。</p>
        {!preview ? (
          <footer>
            <button type="button" className="pill" onClick={discard}>
              丢弃恢复报告
            </button>
            <button type="button" className="pill primary" disabled={opening} onClick={open}>
              预览恢复报告
            </button>
          </footer>
        ) : (
          <>
            <textarea aria-label="崩溃恢复报告预览" readOnly value={preview.json} />
            <footer>
              <button type="button" className="pill" onClick={discard}>
                丢弃恢复报告
              </button>
              <button type="button" className="pill primary" onClick={send}>
                确认发送
              </button>
            </footer>
          </>
        )}
      </section>
    </div>
  )
}

/** The settings surface for consent, a reviewed manual report, recovery reports and private replies. */
export function FeedbackSettings({ store }: { store: Store }) {
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const [view, call, unavailable] = useFeedback(mayOwn)
  if (!mayOwn)
    return (
      <Group title="帮助与反馈" note="此页面没有管理反馈诊断的权限。">
        <Row label="GitHub 问题反馈" note="可公开提交复现步骤、截图或功能建议。">
          <a className="link" href={GITHUB} target="_blank" rel="noreferrer">
            打开 GitHub
          </a>
        </Row>
      </Group>
    )
  if (view === null) {
    if (!unavailable) return null
    return (
      <Group title="帮助与反馈" note="当前连接尚不支持应用内反馈，应用没有收集或发送诊断。">
        <Row label="GitHub 问题反馈" note="可公开提交复现步骤、截图或功能建议。">
          <a className="link" href={GITHUB} target="_blank" rel="noreferrer">
            打开 GitHub
          </a>
        </Row>
      </Group>
    )
  }
  if (!view.configured)
    return (
      <Group title="帮助与反馈" note="无法读取反馈设置，应用不会收集或发送诊断。请重启 PiCreation 后重试。">
        <Row label="问题反馈" note="可通过 GitHub 提交问题和截图。">
          <a className="link" href={GITHUB} target="_blank" rel="noreferrer">
            在 GitHub 提交
          </a>
        </Row>
      </Group>
    )
  const note = '确认后，反馈将发送到 shitfind.com。故障摘要只含固定分类，不会上传敏感数据、项目内容或原始日志。'
  return (
    <Group title="帮助与反馈" note={view.activity ? note + '匿名统计由 ' + view.activity.origin + ' 汇总后发送给 Shitfind。' : note}>
      <FeedbackConsent view={view} call={call} />
      {view.activity &&
        (['usage', 'funnel'] as const).map((key) => {
          const label = key === 'usage' ? '分享匿名使用次数' : '参与首次出图统计'
          return (
            <Row
              key={key}
              label={label}
              note={
                key === 'usage'
                  ? '仅发送正式版版本号和启动、图片生成或导出结果。不上传凭证或用户标识。'
                  : '只统计开始生成、生成成功和导出成功的次数，不上传图片。'
              }
            >
              <input
                aria-label={label}
                type="checkbox"
                checked={view.activity?.[key] === true}
                onChange={(event) => void call({ action: 'activity', choices: { [key]: event.currentTarget.checked } }).catch(act.failed)}
              />
            </Row>
          )
        })}
      <ManualFeedback view={view} call={call} />
      <Recovery view={view} call={call} />
      <Receipts view={view} call={call} />
      <Row label="GitHub 问题反馈" note="也可公开提交复现步骤、截图或功能建议。">
        <a className="link" href={GITHUB} target="_blank" rel="noreferrer">
          打开 GitHub
        </a>
      </Row>
    </Group>
  )
}

function FeedbackConsent({ view, call }: { view: FeedbackView; call: ReturnType<typeof useFeedback>[1] }) {
  const enabled = view.enabled === true
  const update = (patch: { enabled?: boolean; kernel?: boolean; crash?: boolean }) =>
    void call({
      action: 'consent',
      enabled: patch.enabled ?? enabled,
      ...(view.kernel === undefined ? {} : { kernel: patch.enabled === false ? false : (patch.kernel ?? view.kernel ?? false) }),
      ...(view.crash === undefined ? {} : { crash: patch.enabled === false ? false : (patch.crash ?? view.crash ?? false) }),
    }).catch(act.failed)
  return (
    <>
      <Row label="分享故障诊断" note="只发送应用版本、使用端、固定错误类别、失败阶段及可用的耗时和重试次数。">
        <input
          aria-label="分享故障诊断"
          type="checkbox"
          checked={enabled}
          onChange={(event) => update({ enabled: event.currentTarget.checked })}
        />
      </Row>
      {view.kernel !== undefined && (
        <Row label="内核和运行时" note="分享模型导入与下载、引擎安装与运行、生成、保存、导出和插件异常停用的故障摘要。">
          <input
            aria-label="内核和运行时"
            type="checkbox"
            disabled={!enabled}
            checked={enabled && view.kernel === true}
            onChange={(event) => update({ kernel: event.currentTarget.checked })}
          />
        </Row>
      )}
      {view.crash !== undefined && (
        <Row label="崩溃恢复报告" note="下次正常打开时先预览，确认后才发送。">
          <input
            aria-label="崩溃恢复报告"
            type="checkbox"
            disabled={!enabled}
            checked={enabled && view.crash === true}
            onChange={(event) => update({ crash: event.currentTarget.checked })}
          />
        </Row>
      )}
    </>
  )
}

function ManualFeedback({ view, call }: { view: FeedbackView; call: ReturnType<typeof useFeedback>[1] }) {
  const [type, setType] = useState<ReportType>('bug')
  const [message, setMessage] = useState('')
  const [logs, setLogs] = useState(false)
  const [system, setSystem] = useState(false)
  const [incident, setIncident] = useState(false)
  const [preview, setPreview] = useState<FeedbackView['preview']>()
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const changed = () => {
    setSent(false)
    setPreview(undefined)
  }
  const makePreview = () => {
    setBusy(true)
    void call({ action: 'preview', type, message, logs, system, incident })
      .then((next) => setPreview(next.preview))
      .catch(act.failed)
      .finally(() => setBusy(false))
  }
  const send = () => {
    if (!preview || busy) return
    setBusy(true)
    void call({ action: 'send', draft: preview.draft })
      .then(() => {
        setSent(true)
        setMessage('')
        setPreview(undefined)
        setLogs(false)
        setSystem(false)
        setIncident(false)
      })
      .catch(act.failed)
      .finally(() => setBusy(false))
  }
  const discard = () => preview && void call({ action: 'discard', draft: preview.draft }).then(() => setPreview(undefined), act.failed)
  return (
    <div className="feedback-manual">
      <Row label="发送反馈" note="请勿填写密钥、私人链接、文件路径或项目内容。发送前可查看完整内容。" />
      <div className="feedback-form">
        <label>
          类型
          <select
            aria-label="反馈类型"
            value={type}
            disabled={busy}
            onChange={(event) => {
              setType(event.currentTarget.value as ReportType)
              changed()
            }}
          >
            <option value="bug">问题</option>
            <option value="idea">建议</option>
            <option value="other">其他</option>
          </select>
        </label>
        <textarea
          aria-label="反馈内容"
          value={message}
          disabled={busy}
          onChange={(event) => {
            setMessage(event.currentTarget.value)
            changed()
          }}
          placeholder="描述你遇到的问题或建议，请勿粘贴密钥、提示词或项目内容"
        />
        <div className="feedback-choices">
          <label>
            <input
              type="checkbox"
              checked={logs}
              disabled={busy}
              onChange={(event) => {
                setLogs(event.currentTarget.checked)
                changed()
              }}
            />{' '}
            固定错误类别摘要
          </label>
          <label>
            <input
              type="checkbox"
              checked={system}
              disabled={busy}
              onChange={(event) => {
                setSystem(event.currentTarget.checked)
                changed()
              }}
            />{' '}
            {view.crash === undefined ? '运行环境' : '粗略硬件环境'}
          </label>
          <label>
            <input
              type="checkbox"
              checked={incident}
              disabled={busy}
              onChange={(event) => {
                setIncident(event.currentTarget.checked)
                changed()
              }}
            />{' '}
            最近失败的操作
          </label>
        </div>
        {sent && <p role="status">反馈已提交，感谢你的分享。可在下方查看处理状态和回复。</p>}
        {!preview ? (
          <button type="button" className="pill" disabled={!message.trim() || busy} onClick={makePreview}>
            预览将发送的内容
          </button>
        ) : (
          <div className="feedback-preview">
            <textarea aria-label="反馈预览" readOnly value={preview.json} />
            <div className="links">
              <button type="button" className="link" disabled={busy} onClick={discard}>
                放弃草稿
              </button>
              <button type="button" className="pill primary" disabled={busy} onClick={send}>
                确认发送
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Recovery({ view, call }: { view: FeedbackView; call: ReturnType<typeof useFeedback>[1] }) {
  const [preview, setPreview] = useState<FeedbackView['preview']>()
  if (!view.recovery) return null
  const open = () => void call({ action: 'previewCrash' }).then((next) => setPreview(next.preview), act.failed)
  const send = () => preview && void call({ action: 'send', draft: preview.draft }).then(() => setPreview(undefined), act.failed)
  const discard = () => void call({ action: 'discardCrash' }).then(() => setPreview(undefined), act.failed)
  return (
    <div className="feedback-manual">
      <Row label="上次异常停止" note="有一份本机恢复报告可供预览，不会自动发送。" />
      {!preview ? (
        <button type="button" className="pill" onClick={open}>
          预览恢复报告
        </button>
      ) : (
        <textarea aria-label="崩溃恢复报告预览" readOnly value={preview.json} />
      )}
      <div className="links">
        <button type="button" className="link" onClick={discard}>
          丢弃恢复报告
        </button>
        {preview && (
          <button type="button" className="pill primary" onClick={send}>
            确认发送
          </button>
        )}
      </div>
    </div>
  )
}

function Receipts({ view, call }: { view: FeedbackView; call: ReturnType<typeof useFeedback>[1] }) {
  if (!view.receipts.length) return null
  return (
    <div className="feedback-receipts">
      <Row label="反馈回复" note="仅在你手动刷新时查询处理状态和回复。" />
      {view.receipts.map((receipt) => (
        <div key={receipt.id} className="feedback-receipt">
          <span>
            {new Date(receipt.at).toLocaleString()} · {receipt.id.slice(-8)}
          </span>
          <Status tone="info">{status[receipt.status]}</Status>
          {receipt.reply && <p>{receipt.reply}</p>}
          <button type="button" className="link" onClick={() => void call({ action: 'refresh', id: receipt.id }).catch(act.failed)}>
            刷新状态
          </button>
        </div>
      ))}
    </div>
  )
}
