/**
 * 「AI 工具」 beside the cut: everything that makes, mends or makes in bulk, with 小派 or on this computer. A runner that
 * was used stays mounted, so its job, its preview and what was typed in its tools outlast a look at another tool, or at
 * another panel in this one's place, and the panel being closed.
 */
import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { SidePanel } from '../chrome/SidePanel'
import { useStore } from '../store'
import { chooseTool, lastIn, partOf, parts, runs, type AiTool, type Part, type Runner, type ToolOf } from './toolParts'
import { Creation } from './Creation'
import { Finishing } from './Finishing'
import { Production } from './Production'
import './aiTools.css'

type Own = 'tool' | 'foot' | 'onTool'
type Props = Omit<ComponentProps<typeof Creation>, Own> &
  Omit<ComponentProps<typeof Finishing>, Own> &
  Omit<ComponentProps<typeof Production>, Own> & {
    /** While not, it is closed, or another panel has its place. */
    shown: boolean
    onClose(): void
  }

export function AiTools({ analysis, onStarted, onImportCaptions, finding, shown, onClose, ...view }: Props) {
  const { store } = view
  const used = useStore(store, (s) => s.aiTools)
  const tool = used[0]!
  const part = partOf(tool)
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  const top = useRef<HTMLDivElement>(null)
  const [seen, see] = useState<Partial<Record<Runner, true>>>({})
  const onTool = useCallback((next: AiTool) => chooseTool(store, next), [store])
  useLayoutEffect(() => {
    top.current?.scrollIntoView({ block: 'start' })
  }, [tool])
  const at = <R extends Runner>(runner: R): { tool: ToolOf<R> | undefined; foot: HTMLElement | null; onTool(tool: AiTool): void } => ({
    tool: shown && runs(runner, tool) ? tool : undefined,
    foot,
    onTool,
  })
  const create = at('create')
  const finish = at('finish')
  const studio = at('studio')
  const now = runs('create', tool) ? 'create' : runs('finish', tool) ? 'finish' : 'studio'
  if (!seen[now]) see({ ...seen, [now]: true })
  return (
    <SidePanel label="AI 工具" name="AI 工具" hidden={!shown} close={onClose} foot={<div className="ai-feet" ref={setFoot} />}>
      <div className="ai-tools" ref={top}>
        <div className="ai-parts" role="group" aria-label="AI 工具分类">
          {(Object.keys(parts) as Part[]).map((name) => (
            <button type="button" key={name} aria-pressed={name === part} onClick={() => onTool(lastIn(name, used))}>
              {name}
            </button>
          ))}
        </div>
        <div className="ai-list" role="group" aria-label={part}>
          {parts[part].map((name) => (
            <button type="button" key={name} aria-pressed={name === tool} onClick={() => onTool(name)}>
              {name}
            </button>
          ))}
        </div>
        {seen.create && (
          <div hidden={!create.tool}>
            <Creation
              {...view}
              {...create}
              {...(analysis && { analysis })}
              {...(onStarted && { onStarted })}
              {...(onImportCaptions && { onImportCaptions })}
            />
          </div>
        )}
        {seen.finish && (
          <div hidden={!finish.tool}>
            <Finishing {...view} {...finish} {...(finding && { finding })} />
          </div>
        )}
        {seen.studio && (
          <div hidden={!studio.tool}>
            <Production {...view} {...studio} />
          </div>
        )}
      </div>
    </SidePanel>
  )
}
