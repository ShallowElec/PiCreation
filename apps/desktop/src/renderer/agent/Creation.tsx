/** The film stays in the header as the person edits. Only a press opens the plan, changes pages or asks for another turn. */
import { builtinAgent, type AgentState } from '@picreation/kernel/shared/agent'
import type { ComputeTarget, CreationProgress, CreationSnapshot } from '@picreation/kernel/shared/creation'
import { directMemory } from '@picreation/kernel/shared/learning'
import { useState } from 'react'
import { askAgent } from '../actions'
import { CREATION_STATUS, creationStatus, deliveryOf } from '../activity/words'
import { visibleAsks } from '../ask/asks'
import { client } from '../bridge'
import { MenuButton } from '../home/MenuButton'
import * as icon from '../icons'
import { goTo } from '../pages'
import { jump, placeAt, PLACE_NAMES } from '../places/places'
import { drafterOf, holds, useProjectSpent, useStore, type Store } from '../store'
import { Stat, Status, StatusDot } from '../ui/labels'
import { Meter } from '../ui/meters'
import { useDelivery } from './CutReceipt'
import { Progress } from './Progress'
import { costsText, turnCosts, turnText } from './receiptText'
import { hasSheet, openQuestion } from './results'
import './creation.css'

const COMPUTE: Record<ComputeTarget, string> = {
  local: '仅本机',
  remote: '仅远程机器',
  owned: '本机或自有远程机器，不用云端平台',
  cloud: '云端平台',
}
const PAGES = { script: '剧本', board: '分镜', canvas: '画布', cut: '剪辑', engines: PLACE_NAMES.engines }

/** No agent reply, failure message or other untrusted text goes into the new prompt. The kernel keeps the brief. */
const CONTINUE = '继续上次的创作，保留我的修改，不要重复提交。'

export function CreationEntry({ store }: { store: Store }) {
  const agent = useStore(store, (s) => (hasSheet(s) && holds(s, 'edit') ? s.agent : null))
  const documentId = useStore(store, (s) => s.documentId)
  if (!agent?.creation) return null
  const { creation } = agent
  const current = agent.running.findLast((t) => t.client === client)
  if (current && current.turn !== creation.turn) return null
  return <Turn key={`${documentId}:${creation.turn}`} store={store} agent={agent} progress={creation} />
}

function DeliveryStep({
  delivery,
  label,
  done,
  close,
}: {
  delivery: ReturnType<typeof useDelivery>
  label: string
  done: boolean
  close(): void
}) {
  const action = delivery ? '查看成片' : '成片记录不可用'
  const tip = done ? '查看已验收的成片，不切换剪辑版本' : '查看待复核的成片，不切换剪辑版本'
  return (
    <button
      type="button"
      aria-label={`${label}：${action}`}
      aria-description={done ? '已达成' : '成片待复核'}
      aria-haspopup={delivery ? 'dialog' : undefined}
      data-tip={delivery ? tip : action}
      disabled={!delivery}
      onClick={() => {
        close()
        delivery?.open()
      }}
    >
      {done ? <icon.Check /> : <StatusDot tone="neutral" />}
      {label}
      <span>{action}</span>
      <icon.ArrowForward />
    </button>
  )
}

function Turn({ store, agent, progress }: { store: Store; agent: AgentState; progress: CreationProgress }) {
  const { turn, title, state, steps, action, ready, shots } = progress
  const target = deliveryOf(progress)
  const file = useDelivery(store, target)
  const work = useStore(store, (s) => s.agents.find((a) => a.id === turn))
  const result = useStore(store, (s) => s.results.findLast(({ end }) => end.turn === turn))
  const project = useProjectSpent(store)
  const online = useStore(store, (s) => s.online && !s.paused)
  const question = useStore(store, (s) =>
    s.questions.find((q) =>
      work?.waiting
        ? q.id === work.waiting
        : state === 'waiting' && q.actor === builtinAgent(s.principal.account) && q.account === drafterOf(s),
    ),
  )
  const ask = useStore(store, (s) => work?.waiting && visibleAsks(s.asks, client).find((q) => q.id === work.waiting))
  const busy = agent.running.length > 0
  const background = result?.background || (!busy && state === 'running')
  const stopped = work?.stopped && state === 'running'
  const review = !stopped && (!!question || !!ask)
  const waiting = review || !!work?.waiting || state === 'waiting'
  const status = stopped
    ? CREATION_STATUS.interrupted
    : waiting
      ? CREATION_STATUS.waiting
      : background
        ? { word: '后台进行中', tone: 'info' as const }
        : creationStatus(progress, !!file)
  const inspecting =
    !waiting && !stopped && !background && state === 'running' && !work?.runs
      ? agent.running.find((t) => t.turn === turn && (t.inspections || t.status === action))
      : undefined
  const gap = !waiting && !background && (state === 'blocked' || state === 'interrupted' || state === 'partial')
  const current = stopped ? '已停止' : waiting ? '等待授权' : inspecting ? turnText(inspecting) : action
  const now = gap ? progress.reason || action : current
  const next = gap && progress.next ? `下一步：${progress.next}` : undefined
  const done = steps.reduce((count, step) => count + Number(step.done), 0)
  const spent = turnCosts(agent, turn)
  const cost = spent?.length ? costsText(spent, false) : ''
  const resume = !busy && !work?.waiting && gap
  const signedIn = agent.providers.some((p) => p.loggedIn !== null && !p.refused)
  // Keep the draft and the in-flight guard even if the flyout closes before the kernel answers.
  const [draft, setDraft] = useState<string>()
  const [sending, setSending] = useState(false)
  const memory = draft !== undefined && directMemory(draft) !== undefined
  const send = async () => {
    if (!resume || !draft?.trim() || sending || !online) return
    setSending(true)
    const result = await askAgent(store, draft.trim())
    if (result !== true) setSending(false)
    if (result === 'remembered') setDraft(undefined)
  }
  return (
    <MenuButton
      look="home-nav-btn creation-glance"
      label="创作进度"
      description={[title, status.word, now, next, shots ? `画面就绪 ${ready}/${shots}` : '暂无镜头'].filter(Boolean).join('，')}
      menuClass="flyout creation-menu"
      align="window"
      menu={(close) => (
        <section aria-label="创作进度" className="creation-plan">
          <header>
            <Status tone={status.tone}>{status.word}</Status>
            {progress.checksOnly && !busy && <span>本轮只做了检查</span>}
            <icon.CancelButton small label="收起创作进度" onClick={close} />
          </header>
          <h2>{title}</h2>
          <CreationFacts progress={progress} current={current} />
          {steps.length > 0 && (
            <>
              <Meter label="创作计划" progress value={done} max={steps.length} valueText={`${done}/${steps.length} 步`} />
              <ol>
                {steps.map(({ at, label, done, delivery }) => (
                  <li key={label}>
                    {delivery && delivery === target ? (
                      <DeliveryStep delivery={file} label={label} done={done} close={close} />
                    ) : (
                      <button
                        type="button"
                        aria-label={`${label}：前往${PAGES[at]}`}
                        aria-description={done ? '已达成' : '未达成'}
                        onClick={() => {
                          close()
                          if (at === 'engines') jump(store, { place: 'engines' })
                          else goTo(store, { workspace: at === 'cut' ? 'edit' : at })
                        }}
                      >
                        {done ? <icon.Check /> : <StatusDot tone="neutral" />}
                        {label}
                        <span>{label.startsWith(PAGES[at]) ? '查看' : `去${PAGES[at]}`}</span>
                        <icon.ArrowForward />
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </>
          )}
          <div className="creation-stats">
            <Stat label="本轮花费" mono>
              {cost || '暂无费用记录'}
            </Stat>
            <Stat label="本项目累计" mono>
              {project.length ? costsText(project, false) : '暂无费用记录'}
            </Stat>
          </div>
          {review ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                close()
                if (question) openQuestion(store, question.id)
                else if (ask) store.set({ askFirst: { id: ask.id } })
              }}
            >
              查看待确认事项
            </button>
          ) : resume ? (
            !signedIn ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  close()
                  jump(store, placeAt('agent'))
                }}
              >
                登录模型提供商后继续
              </button>
            ) : draft === undefined ? (
              <footer>
                <span>不会自动发送</span>
                <button type="button" className="btn primary" onClick={() => setDraft(CONTINUE)}>
                  编辑续作指令
                </button>
              </footer>
            ) : (
              <>
                <textarea
                  autoFocus
                  aria-label="继续创作的指令"
                  rows={4}
                  disabled={sending}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                />
                <footer>
                  <span>{!online ? '未连接' : memory ? '只保存个人记忆，不会开始续作' : '新一轮可能产生模型费用'}</span>
                  <button type="button" className="btn small" disabled={sending} onClick={() => setDraft(undefined)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={!online || sending || !draft.trim()}
                    onClick={() => void send()}
                  >
                    {sending ? '发送中…' : memory ? '保存个人记忆' : '发送并继续'}
                  </button>
                </footer>
              </>
            )
          ) : null}
        </section>
      )}
    >
      <span className="creation-stamp" aria-live="polite">
        <strong>
          <StatusDot tone={status.tone} />
          <span className="creation-word">{status.word}</span>
          <span className="creation-short">进度</span>
        </strong>
        {steps.length > 0 && (
          <span className="creation-steps">
            {done}/{steps.length} 步
          </span>
        )}
        <span className="creation-ready">{shots ? `${ready}/${shots} 镜` : '无镜头'}</span>
      </span>
      <span className="creation-now">
        {inspecting ? (
          <Progress turn={inspecting} surface="creation" />
        ) : (
          <>
            <strong>{next ? now : title}</strong>
            <span>{next ?? now}</span>
          </>
        )}
      </span>
      <span className="creation-count">
        <strong>{shots ? `画面 ${ready}/${shots}` : '暂无镜头'}</strong>
        {cost && <span>本轮 {cost}</span>}
      </span>
      <icon.ChevronDown />
    </MenuButton>
  )
}

/** Historical facts describe the project then, not new results or edits that arrived later. */
export function CreationFacts({ progress, historical, current }: { progress: CreationSnapshot; historical?: boolean; current?: string }) {
  const { ready, shots, captions, seconds, action, reads, reason, next, compute } = progress
  return (
    <div className="creation-facts">
      {historical && <strong>结束时：{creationStatus(progress).word}</strong>}
      <div className="creation-stats">
        <Stat label="画面就绪" mono>
          {shots ? `${ready}/${shots} 镜` : '暂无镜头'}
        </Stat>
        <Stat label="字幕" mono>
          {captions} 条
        </Stat>
        <Stat label="时间线" mono>
          {Number(seconds.toFixed(2))} 秒
        </Stat>
        {reads > 0 && (
          <Stat label="本轮只读" mono>
            {reads} 次
          </Stat>
        )}
      </div>
      {compute && <span>算力：{COMPUTE[compute]}</span>}
      <span>
        {historical ? '当时' : '当前'}：{current ?? action}
      </span>
      {reason && (
        <span className="creation-reason">
          {historical && '当时'}原因：{reason}
        </span>
      )}
      {next && (
        <strong>
          {historical && '当时的'}下一步：{next}
        </strong>
      )}
    </div>
  )
}
