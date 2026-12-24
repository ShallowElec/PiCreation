/**
 * 共享给成员, on a server: who the open project is shared with, each able to change it (可编辑) or only to look (仅查看),
 * and the server's other people it can be shared with, 仅查看 unless chosen otherwise. Only the project's owner manages
 * it; anyone else is told whose it is, as the gateway refuses them.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import type { ProjectRole, ProjectSharing } from '@picreation/kernel/shared/gateway'
import type { Worded } from '@picreation/kernel/shared/reason'
import { KernelError } from '@picreation/kernel/shared/rpc'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { gateway, pageProject } from '../../gateway'
import { Close, IconButton, Plus } from '../../icons'
import { hueOf } from '../Header'
import { Foot, Group, Row } from './primitives'

const ROLES: { value: ProjectRole; label: string }[] = [
  { value: 'edit', label: '可编辑' },
  { value: 'view', label: '仅查看' },
]

/** A person by the first letter of their name, on the colour they have among who is there. */
const Dot = ({ id, name }: { id: string; name: string }) => (
  <span className="member-dot" style={{ '--hue': hueOf(id) } as CSSProperties} aria-hidden="true">
    {[...name][0]}
  </span>
)

export function Sharing() {
  /** Who it is shared with; or, to anyone but its owner, why they cannot manage it; or why it could not be read. */
  const [sharing, setSharing] = useState<ProjectSharing | { forbidden: string } | { failed: Worded } | null>(null)
  // Who is added with what: only to look unless the owner picks 可编辑, as giving less is the safer slip.
  const [role, setRole] = useState<ProjectRole>('view')
  // The person whose removal is being asked about: their open pages close at once.
  const [removing, setRemoving] = useState<string | null>(null)
  const project = pageProject()
  const read = useCallback(
    () =>
      void gateway['projects.members'](project).then(setSharing, (error: unknown) =>
        setSharing(
          error instanceof KernelError && error.code === 'forbidden' ? { forbidden: error.message } : { failed: act.wordsOf(error) },
        ),
      ),
    [project],
  )
  useEffect(read, [read])
  if (sharing === null) return <p className="settings-text">正在读取共享…</p>
  if ('forbidden' in sharing)
    return (
      <Group>
        <Row label="他人共享的项目" note={sharing.forbidden} />
      </Group>
    )
  if ('failed' in sharing)
    return (
      <Foot text={`无法读取共享：${sharing.failed.message}`} detail={sharing.failed.detail} bad>
        <button className="link" onClick={read}>
          重试
        </button>
      </Foot>
    )
  const share = (account: string, role: ProjectRole) => void gateway['projects.share'](project, account, role).then(read, act.failed)
  const unshare = (account: string) => {
    setRemoving(null)
    void gateway['projects.unshare'](project, account).then(read, act.failed)
  }
  return (
    <>
      {/* The section is 共享给成员 already; its first group lists who has the project. */}
      <Group title="已共享">
        {sharing.members.length === 0 ? (
          <Row
            label="尚未共享"
            note={
              sharing.people.length
                ? '从下面添加成员后，他们会在自己的项目列表里看到这个项目。'
                : '服务器上还没有其他成员。所有者在「成员」中邀请后，就能共享给他们。'
            }
          />
        ) : (
          <ul className="library">
            {sharing.members.map((m) => (
              <li key={m.id} className="library-item">
                <Dot id={m.id} name={m.name} />
                <div className="library-text">
                  <span className="library-name">{m.name}</span>
                </div>
                {removing === m.id ? (
                  <span className="links">
                    <span className="quiet-inline">{m.name} 打开着的页面会立即关闭。</span>
                    <button className="link bad" onClick={() => unshare(m.id)}>
                      不再共享
                    </button>
                    <button className="link quiet-link" onClick={() => setRemoving(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <>
                    <Choice value={m.role} options={ROLES} onChange={(role) => share(m.id, role as ProjectRole)} />
                    <IconButton label={`不再共享给 ${m.name}`} small onClick={() => setRemoving(m.id)}>
                      <Close />
                    </IconButton>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Group>
      {sharing.people.length > 0 && (
        <Group title="添加成员">
          <Row label="添加为">
            <Choice value={role} options={ROLES} onChange={(v) => setRole(v as ProjectRole)} />
          </Row>
          <ul className="library">
            {sharing.people.map((p) => (
              <li key={p.id} className="library-item">
                <Dot id={p.id} name={p.name} />
                <div className="library-text">
                  <span className="library-name">{p.name}</span>
                </div>
                <IconButton label={`共享给 ${p.name}`} small onClick={() => share(p.id, role)}>
                  <Plus />
                </IconButton>
              </li>
            ))}
          </ul>
        </Group>
      )}
      <Foot text="服务器的所有者能看到服务器上的所有文件。">{null}</Foot>
    </>
  )
}
