/**
 * 队列, the server's owner's: every person's job on the server's GPU, running or waiting its turn, as the worker shows
 * its admin (whose, what kind, which model, never what it draws), each of which the owner can cancel; and pausing the
 * whole queue, which lets the job running finish and starts no other; and restarting the engine of a cancelled job that
 * has not stopped. The worker tells no page of its queue, so it is
 * read again every few seconds while shown.
 */
import { useCallback, useEffect, useState } from 'react'
import { OWNER, type JobList, type QueuedJob } from '@picreation/kernel/shared/calls/worker'
import type { Worded } from '@picreation/kernel/shared/reason'
import * as act from '../../actions'
import { RESTART, RESTART_TIP } from '../../canvas/CardControls'
import { UNANSWERED } from '../../canvas/RecipeBar'
import { Close, IconButton } from '../../icons'
import { modelTitle } from '../../labels'
import { useStore, type Store } from '../../store'
import { Chip, CountBadge, Status } from '../../ui/labels'
import { Foot, Group, Row } from '../settings/primitives'
import { onWorker, pointedRow } from './worker'

const EVERY_MS = 5000

const KINDS = { image: '图片', video: '视频', audio: '音频' } as const

export function Queue({ store }: { store: Store }) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const me = useStore(store, (s) => s.principal.account)
  const requested = useStore(store, (s) => s.place.row)
  const [list, setList] = useState<JobList | { failed: Worded } | null>(null)
  // The job whose cancelling is being asked about: someone else's, running, whose work so far is lost with it.
  const [asking, setAsking] = useState<string | null>(null)
  const read = useCallback(
    () =>
      onWorker('jobsList').then(
        (read) => setList(read),
        (error: unknown) => setList({ failed: act.wordsOf(error) }),
      ),
    [],
  )
  useEffect(() => {
    void read()
    const timer = setInterval(() => void read(), EVERY_MS)
    return () => clearInterval(timer)
  }, [read])
  if (list === null) return <p className="settings-text">正在读取队列…</p>
  if ('failed' in list)
    return (
      <Foot text={`无法读取队列：${list.failed.message}`} detail={list.failed.detail} bad>
        <button className="link" onClick={() => void read()}>
          重试
        </button>
      </Foot>
    )
  const theirs = (job: QueuedJob) => job.account.id !== OWNER.id && job.account.id !== me
  const after = (done: Promise<unknown>) => void done.then(read, act.failed)
  const queue = list.queue ?? []
  return (
    <>
      <Group>
        <Row
          label="队列"
          note="暂停后，正在生成的任务会做完，排队的任务暂不开始。"
          detail={<Status tone={list.paused ? 'warn' : 'ok'}>{list.paused ? '已暂停' : '运行中'}</Status>}
        >
          <button className="link" onClick={() => after(onWorker(list.paused ? 'queueResume' : 'queuePause'))}>
            {list.paused ? '继续' : '暂停'}
          </button>
        </Row>
      </Group>
      <Group title="任务">
        {queue.length ? (
          <ul className="library">
            {queue.map((job) => (
              <li key={job.id} className="library-item" {...(job.id === requested && pointedRow)}>
                <div className="library-text">
                  <span className="library-name">
                    {job.account.name}
                    <Chip>{KINDS[job.kind]}</Chip>
                    {job.unanswered ? (
                      <Status tone="warn">{UNANSWERED}</Status>
                    ) : job.state === 'running' ? (
                      <Status tone="accent">生成中</Status>
                    ) : (
                      <>
                        <Status tone="neutral">排队中</Status>
                        {job.position !== undefined && <CountBadge count={job.position} />}
                      </>
                    )}
                  </span>
                  <small>{modelTitle(backend, library, { model: job.model, refs: [] })}</small>
                </div>
                {job.unanswered ? (
                  <button className="link" data-tip={RESTART_TIP} onClick={() => after(onWorker('jobsRestartEngine'))}>
                    {RESTART}
                  </button>
                ) : asking === job.id ? (
                  <span className="links">
                    <span className="quiet-inline">{job.account.name} 的任务正在生成，取消后已生成的部分作废。</span>
                    <button
                      className="link bad"
                      onClick={() => {
                        setAsking(null)
                        after(onWorker('jobsCancel', job.id))
                      }}
                    >
                      取消任务
                    </button>
                    <button className="link quiet-link" onClick={() => setAsking(null)}>
                      保留
                    </button>
                  </span>
                ) : (
                  <IconButton
                    label="取消任务"
                    small
                    onClick={() => (job.state === 'running' && theirs(job) ? setAsking(job.id) : after(onWorker('jobsCancel', job.id)))}
                  >
                    <Close />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-text">没有正在生成或排队的任务。</p>
        )}
      </Group>
    </>
  )
}
