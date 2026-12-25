/**
 * 请求, in the owner's 成员: the downloads members asked for, each with what it is, how large, where the server would
 * fetch it from (the engine, for a model of an engine's library), its format and who asked, and the workflows members
 * dropped, marked 工作流 with the engine that runs them, which wait to run until approved; declined or approved here.
 * A file that may run code when loaded is marked, and approving it asks again in the ask card, naming its format
 * (`ServerAdmin.approve`). The worker tells no page of its requests, so they are read again every few seconds while shown.
 */
import { useCallback, useEffect, useState } from 'react'
import { pickleFormat, type RequestedDownload } from '@picreation/kernel/shared/calls/worker'
import type { Worded } from '@picreation/kernel/shared/reason'
import * as act from '../../actions'
import { Alert } from '../../icons'
import { toast } from '../../toast'
import { Chip, CountBadge, Stat, Status } from '../../ui/labels'
import { bytes, Foot, Group } from '../settings/primitives'
import { onWorker, pointedRow } from './worker'

const EVERY_MS = 5000

/** The host a request's first source is on, which says where the server would fetch it from. */
const hostOf = (r: RequestedDownload) => (r.sources[0] === undefined ? undefined : URL.parse(r.sources[0])?.host)

const KNOWN: Record<string, string> = { gguf: 'GGUF', safetensors: 'SafeTensors' }

/** A file's format as people know it by its extension, which any other goes by in capitals; none without one. */
export function fileFormat(file: string): string | null {
  const ext = /\.([^./\\]+)$/.exec(file)?.[1]?.toLowerCase()
  return ext === undefined ? null : (KNOWN[ext] ?? ext.toUpperCase())
}

/** A file's format, marked when it unpickles (`pickleFormat`), as loading it may run code. */
function formatChip(file: string) {
  const pickle = pickleFormat(file)
  if (pickle)
    return (
      <Chip tone="warn" icon={<Alert />}>
        {pickle}
      </Chip>
    )
  const format = fileFormat(file)
  return format && <Chip>{format}</Chip>
}

export function Requests({ requested }: { requested: string | undefined }) {
  const [list, setList] = useState<RequestedDownload[] | { failed: Worded } | null>(null)
  const read = useCallback(
    () => onWorker('downloadsRequested').then(setList, (error: unknown) => setList({ failed: act.wordsOf(error) })),
    [],
  )
  useEffect(() => {
    void read()
    const timer = setInterval(() => void read(), EVERY_MS)
    return () => clearInterval(timer)
  }, [read])
  if (list === null || (Array.isArray(list) && list.length === 0)) return null
  if ('failed' in list)
    return (
      <Foot text={`无法读取请求：${list.failed.message}`} detail={list.failed.detail} bad>
        {null}
      </Foot>
    )
  // The row goes as it is answered, so a notice says which way.
  const after = (done: Promise<unknown>, said: string) =>
    void done.then(() => {
      toast(said)
      return read()
    }, act.failed)
  return (
    <Group
      title={
        <>
          请求
          <CountBadge count={list.length} />
        </>
      }
    >
      <ul className="library">
        {list.map((r) => {
          const host = hostOf(r)
          return (
            <li key={r.id} className="library-item" {...(r.id === requested && pointedRow)}>
              <div className="library-text">
                <span className="library-name">
                  {r.name}
                  {r.file !== undefined && formatChip(r.file)}
                  {r.workflow && <Chip>工作流</Chip>}
                  <Status tone="warn">等待批准</Status>
                </span>
                <span className="library-facts">
                  <Stat label="请求者">{r.account.name}</Stat>
                  {r.size !== undefined && (
                    <Stat label="大小" mono>
                      {bytes(r.size)}
                    </Stat>
                  )}
                  {/* An engine's model comes from where its plugin knows, which the owner installed; a workflow comes from no
                      one but runs on its engine. */}
                  {r.engine !== undefined ? (
                    <Stat label={r.workflow ? '引擎' : '来源'}>{r.engine}</Stat>
                  ) : (
                    host && (
                      <Stat label="来源" code>
                        {host}
                      </Stat>
                    )
                  )}
                </span>
              </div>
              <span className="links">
                <button className="link quiet-link" onClick={() => after(onWorker('downloadsDecline', r.id), `已拒绝「${r.name}」`)}>
                  拒绝
                </button>
                <button
                  className="link"
                  {...(r.pickle && { 'data-tip': '此格式可能含可执行代码，批准前会再确认' })}
                  onClick={() => after(onWorker('downloadsApprove', r.id), `已批准「${r.name}」`)}
                >
                  批准
                </button>
              </span>
            </li>
          )
        })}
      </ul>
    </Group>
  )
}
