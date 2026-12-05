/**
 * 共享给成员, on a server: who the open project is shared with, each able to change it (可编辑) or only to look (只看),
 * and the server's other people it can be shared with. Only the project's owner manages it; anyone else is told whose
 * it is, as the gateway refuses them.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import type { ProjectRole, ProjectSharing } from '@picreation/kernel/shared/gateway'
import { KernelError } from '@picreation/kernel/shared/rpc'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { gateway, pageProject } from '../../gateway'
import { Close, IconButton, Plus } from '../../icons'
import { hueOf } from '../TopClusters'
import { Foot, Group, Row } from './primitives'

const ROLES: { value: ProjectRole; label: string }[] = [
  { value: 'edit', label: '可编辑' },
  { value: 'view', label: '只看' },
]

/** A person by the first letter of their name, on the colour they have among who is there. */
const Dot = ({ id, name }: { id: string; name: string }) => (
  <span className="member-dot" style={{ '--hue': hueOf(id) } as CSSProperties} aria-hidden="true">
    {[...name][0]}
  </span>
)

export function Sharing() {
  /** Who it is shared with; or, to anyone but its owner, why they cannot manage it. */
  const [sharing, setSharing] = useState<ProjectSharing | string | null>(null)
  const project = pageProject()
  const read = useCallback(
    () =>
      void gateway['projects.members'](project).then(setSharing, (error: unknown) => {
        if (error instanceof KernelError && error.code === 'forbidden') return setSharing(error.message)
        act.failed(error)
      }),
    [project],
  )
  useEffect(read, [read])
  if (sharing === null) return null
  if (typeof sharing === 'string')
    return (
      <Group title="共享给成员">
        <Row label="这个项目是别人共享给你的" note={sharing} />
      </Group>
    )
  const share = (account: string, role: ProjectRole) => void gateway['projects.share'](project, account, role).then(read, act.failed)
  const unshare = (account: string) => void gateway['projects.unshare'](project, account).then(read, act.failed)
  return (
    <>
      <Group title="共享给成员">
        {sharing.members.length === 0 ? (
          <Row label="尚未共享" note="从下面添加成员后，他们会在自己的项目列表里看到这个项目。" />
        ) : (
          <ul className="library">
            {sharing.members.map((m) => (
              <li key={m.id} className="library-item">
                <Dot id={m.id} name={m.name} />
                <div className="library-text">
                  <span className="library-name">{m.name}</span>
                </div>
                <Choice value={m.role} options={ROLES} onChange={(role) => share(m.id, role as ProjectRole)} />
                <IconButton label={`不再共享给${m.name}`} small onClick={() => unshare(m.id)}>
                  <Close />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </Group>
      {sharing.people.length > 0 && (
        <Group title="添加成员">
          <ul className="library">
            {sharing.people.map((p) => (
              <li key={p.id} className="library-item">
                <Dot id={p.id} name={p.name} />
                <div className="library-text">
                  <span className="library-name">{p.name}</span>
                </div>
                <IconButton label={`共享给${p.name}，可编辑`} small onClick={() => share(p.id, 'edit')}>
                  <Plus />
                </IconButton>
              </li>
            ))}
          </ul>
        </Group>
      )}
      <Foot text="移除后，对方打开着的页面会立即关闭；服务器的所有者能看到服务器上的所有文件。">{null}</Foot>
    </>
  )
}
