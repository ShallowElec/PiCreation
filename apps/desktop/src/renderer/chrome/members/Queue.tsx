/**
 * 队列, the server's owner's: every person's job on the server's GPU, running or waiting its turn, as the worker shows
 * its admin (whose, what kind, which model, never what it draws), each of which the owner can cancel; and pausing the
 * whole queue, which lets the job running finish and starts no other. The worker tells no page of its queue, so it is
 * read again every few seconds while shown.
 */
import { useCallback, useEffect, useState } from 'react'
import type { JobList } from '@picreation/kernel/shared/calls/worker'
import * as act from '../../actions'
import { reason } from '../../actions/commands'
import { Close, IconButton } from '../../icons'
import { Chip, CountBadge, Status } from '../../ui/labels'
import { Foot, Group, Row } from '../settings/primitives'
import { onWorker } from './worker'

const EVERY_MS = 5000

const KINDS = { image: '图片', video: '视频', audio: '音频' } as const

export function Queue() {
  const [list, setList] = useState<JobList | string | null>(null)
  const read = useCallback(
    () =>
      onWorker('jobsList').then(
        (read) => setList(read),
        (error: unknown) => setList(reason(error)),
      ),
    [],
  )
  useEffect(() => {
    void read()
    const timer = setInterval(() => void read(), EVERY_MS)
    return () => clearInterval(timer)
  }, [read])
  if (list === null) return null
  if (typeof list === 'string')
    return (
      <Foot text={list} bad>
        {null}
      </Foot>
    )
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
              <li key={job.id} className="library-item">
                <div className="library-text">
                  <span className="library-name">
                    {job.account.name}
                    <Chip>{KINDS[job.kind]}</Chip>
                    {job.state === 'running' ? (
                      <Status tone="accent">生成中</Status>
                    ) : (
                      <>
                        <Status tone="neutral">排队中</Status>
                        {job.position !== undefined && <CountBadge count={job.position} />}
                      </>
                    )}
                  </span>
                  <small className="ui-mono">{job.model}</small>
                </div>
                <IconButton label="取消任务" small onClick={() => after(onWorker('jobsCancel', job.id))}>
                  <Close />
                </IconButton>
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
