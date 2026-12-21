/**
 * The clusters along the canvas's top edge. At the left, the project: the way out to every project, its name, which a
 * click renames in place, 仅查看 on a page that may not edit it, and its menu; while the library shows, 所有项目 beside the
 * way back, the menu still the open project's; while a picture is open in its focus view, the way back to the canvas in
 * its place. At the right, the people and the money: who has the project open while someone else does and what the
 * project has spent against the budget, both left out above the projects, and the remote machines being paid for by
 * the time, which are never hidden.
 */
import type { Cost } from '@picreation/plugin-api'
import { useCallback, useState, type CSSProperties, type MouseEvent } from 'react'
import { money } from '@picreation/kernel/shared/image'
import type { Presence } from '@picreation/kernel/shared/auth'
import * as act from '../actions'
import { VIEW_ONLY } from '../canvas/library/ProjectBar'
import { CollaborationButton } from '../collaboration/Collaboration'
import { ProjectTools } from '../film/ProjectTools'
import * as icon from '../icons'
import { openPlace } from '../places/places'
import { useKeyOf } from '../registry'
import { holds, useProjectSpent, useStore, type Store, type Workspace } from '../store'
import { BLOCKED, blockedTip, Chip, Stat, StatusDot, Unavailable, type Tone } from '../ui/labels'
import { Meter } from '../ui/meters'
import { BillingPills } from './BillingPill'
import { openSharing } from './ExportCard'
import { ServerStatus } from './ServerStatus'
import { Flyout } from './Flyout'
import { Reveal } from './Reveal'
import { Item, RenameField } from './ViewMenu'

const WORKSPACE_TABS: readonly [Workspace, string][] = [
  ['canvas', '画布'],
  ['script', '剧本'],
  ['board', '分镜'],
  ['edit', '剪辑'],
]

/** Top-level project view switcher shared by the canvas floating bar and the script/storyboard topbar. */
export function WorkspaceTabs({
  store,
  active,
  onSelect,
  floating = false,
  disabled = false,
}: {
  active: Workspace
  store?: Store
  onSelect(next: Workspace): void
  floating?: boolean
  disabled?: boolean
}) {
  return (
    <nav className={floating ? 'workspace-tabs cluster' : 'workspace-tabs'} aria-label="视图">
      {WORKSPACE_TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          className={active === id ? 'workspace-tab active' : 'workspace-tab'}
          aria-current={active === id ? 'page' : undefined}
          disabled={disabled}
          onClick={() => onSelect(id)}
        >
          {label}
        </button>
      ))}
      {floating && store && <ProjectTools store={store} />}
    </nav>
  )
}

/**
 * The way out of a picture's focus view or its edit view, in words where the project's cluster stands (design §6.1):
 * not Esc alone. `to` names where it goes.
 */
export function FocusBack({ to = '画布', onClick }: { to?: string; onClick(): void }) {
  return (
    <div className="project-cluster cluster">
      <button className="focus-back" onClick={onClick}>
        <icon.Back />
        回到{to}
        <kbd>Esc</kbd>
      </button>
    </div>
  )
}

export function ProjectCluster({
  store,
  back,
  onHome,
}: {
  store: Store
  back: { label: string; onClick(e: MouseEvent<HTMLButtonElement>): void } | null
  onHome?: (() => void) | null
}) {
  const project = useStore(store, (s) => s.project)
  // Renaming, exporting and cleaning a project are its owner's, as in the library; on a server, renaming one another
  // person shared is theirs alone, and cleaning it up is for whoever may change it.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const theirs = project.owner && `由 ${project.owner} 共享`
  const library = useStore(store, (s) => s.library)
  const server = useStore(store, (s) => s.server)
  const onServer = server !== undefined
  const [renaming, setRenaming] = useState(false)
  const [menu, setMenu] = useState(false)
  const close = useCallback(() => setMenu(false), [])
  const listed = { dir: project.dir, name: project.name, open: true }
  const keyOf = useKeyOf(store)
  const rename = (name: string) => {
    setRenaming(false)
    if (name && name !== project.name) void act.projects.rename(store, listed, name).catch(act.failed)
  }
  return (
    <div className="project-cluster cluster">
      {!library && onHome ? (
        <>
          <button type="button" className="project-home" onClick={onHome}>
            <icon.Back />
            项目
          </button>
          <span className="project-sep" aria-hidden="true">
            /
          </span>
        </>
      ) : (
        back && (
          <icon.IconButton small label={back.label} onClick={back.onClick}>
            <icon.Back />
          </icon.IconButton>
        )
      )}
      {library && <h2 className="library-title">所有项目</h2>}
      {renaming ? (
        <RenameField name={project.name} label="项目名称" done={rename} />
      ) : mayOwn && !theirs ? (
        <button className="project-name" aria-label={`重命名「${project.name}」`} onClick={() => setRenaming(true)}>
          {project.name}
        </button>
      ) : (
        <span className="project-name">{project.name}</span>
      )}
      <SaveDot store={store} />
      {/* Work, machines and money are the server's in a window on one, which looks as one at home would otherwise. */}
      {server && (
        <span className="server-chip" data-tip={`这个窗口连着「${server.name}」`}>
          <Chip icon={<icon.Machine />}>
            {server.name}
            <span className="quiet-inline">{SERVER_ROLE[server.role]}</span>
          </Chip>
        </span>
      )}
      {/* A page that may only look says so where the project is named, as nothing on the canvas changes for it. */}
      {!mayEdit && (
        <span className="view-only" data-tip={blockedTip('viewer', '不能修改或生成')}>
          <Chip icon={<icon.Eye />}>{BLOCKED.viewer}</Chip>
        </span>
      )}
      {mayOwn && !theirs && !renaming && <CollaborationButton />}
      {mayOwn && !renaming && (
        <button className="icon-button small" aria-label="项目菜单" data-tip="项目菜单" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <icon.ChevronDown />
        </button>
      )}
      {!library && onHome && back && (
        <icon.IconButton small label={back.label} onClick={back.onClick}>
          <icon.Grid />
        </icon.IconButton>
      )}
      {menu && (
        <Flyout close={close}>
          <Item
            onClick={() => {
              close()
              void act.projects.create().catch(act.failed)
            }}
          >
            新建项目
          </Item>
          {theirs ? (
            <Unavailable look="item" reason="owner" why={theirs}>
              重命名
            </Unavailable>
          ) : (
            <Item
              onClick={() => {
                close()
                setRenaming(true)
              }}
            >
              重命名
            </Item>
          )}
          {/* Sharing the open project with the server's people, which only its owner does. */}
          {onServer &&
            (theirs ? (
              <Unavailable look="item" reason="owner" why={theirs}>
                共享给成员
              </Unavailable>
            ) : (
              <Item
                onClick={(e) => {
                  openSharing(e.currentTarget.closest('.project-cluster'))
                  close()
                }}
              >
                共享给成员
              </Item>
            ))}
          <Item onClick={() => void act.projects.export(listed).catch(act.failed)}>导出项目</Item>
          {/* The count of what it moves away is the library's; its toast says what went and offers 撤销. */}
          {mayEdit ? (
            <Item onClick={() => void act.projects.clean(() => undefined).catch(act.failed)}>清理未使用的文件</Item>
          ) : (
            <Unavailable look="item" reason="viewer" why={VIEW_ONLY}>
              清理未使用的文件
            </Unavailable>
          )}
          <Reveal path={project.dir} link="item" />
          <hr />
          <Item
            hint={keyOf('settings')}
            onClick={() => {
              close()
              openPlace(store, 'settings')
            }}
          >
            设置
          </Item>
        </Flyout>
      )}
    </div>
  )
}

/** The person's part on a server, as its 服务器 place names it. */
export const SERVER_ROLE = { owner: '所有者', member: '成员' } as const

/** Whether the project's changes are in its file, as a dot beside its name (design §4.2), saying why when they are not. */
function SaveDot({ store }: { store: Store }) {
  const saved = useStore(store, (s) => s.saved)
  const [tone, label]: [Tone, string] =
    saved.state === 'failed'
      ? ['danger', `保存失败：${saved.reason}`]
      : saved.state === 'saving'
        ? ['neutral', '正在保存']
        : ['ok', '已保存']
  return (
    <span className="save-dot" data-tip={label} aria-description={label}>
      <StatusDot tone={tone} label={label} />
    </span>
  )
}

export function PeopleCluster({ store, people }: { store: Store; people: string | null }) {
  const clients = useStore(store, (s) => s.clients)
  const budget = useStore(store, (s) => s.preferences.budget)
  const library = useStore(store, (s) => s.library)
  const spent = useProjectSpent(store)
  const spend = library ? null : spendLook(spent, budget)
  // Empty, the cluster draws nothing (`.cluster:empty`).
  return (
    <div className="people-cluster cluster">
      {people && !library && <PresenceDots people={clients} label={people} />}
      {spend && (
        <span className="spend" data-tip={spend.tip}>
          <Stat label="本项目" mono>
            {spend.text}
          </Stat>
          {spend.share !== null && <Meter segments={[{ value: spend.share, tone: spend.tone }]} />}
        </span>
      )}
      <BillingPills store={store} />
      <ServerStatus store={store} />
    </div>
  )
}

/**
 * Who has the project open, as the people's tip says it: each person once, with the devices their pages are on and how
 * many pictures those pages have selected, which is where they are at work.
 */
export function presenceLabel(people: readonly Presence[]): string {
  const each = people.map(({ name, devices, selected }) => {
    const about = [
      ...(devices.length ? [devices.map((device) => device.name).join('、')] : []),
      ...(selected.length ? [`选中了 ${selected.length} 张图`] : []),
    ]
    return about.length ? `${name}（${about.join('，')}）` : name
  })
  return `在线 ${people.length} 人：${each.join('、')}`
}

/** People shown as dots; the rest are counted. */
const SHOWN_PEOPLE = 4

/** A hue of each person's own, the same on every page, since an account has no colour of its own. */
export const hueOf = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0)

function PresenceDots({ people, label }: { people: readonly Presence[]; label: string }) {
  const more = people.length - SHOWN_PEOPLE
  return (
    <span className="presence" role="img" aria-label={label} data-tip={label}>
      {people.slice(0, SHOWN_PEOPLE).map((p) => (
        <span key={p.principalId} className="person" style={{ '--hue': hueOf(p.principalId) } as CSSProperties}>
          {[...p.name][0]}
        </span>
      ))}
      {more > 0 && <span className="person more">+{more}</span>}
    </span>
  )
}

/**
 * What the project spent, and against a budget its share of it, which warns from 80 % and is an error once reached;
 * null with nothing spent and no budget. Only the budget's currency counts towards it, as there are no exchange rates.
 */
function spendLook(spent: Cost[], budget: Cost | null): { text: string; tip: string; share: number | null; tone: Tone } | null {
  const text = spent.map(money).join(' + ')
  if (!budget) return spent.length ? { text, tip: '本项目已花费，没有设预算', share: null, tone: 'neutral' } : null
  const share = (spent.find((c) => c.currency === budget.currency)?.amount ?? 0) / budget.amount
  const tone = share >= 1 ? 'danger' : share >= 0.8 ? 'warn' : 'neutral'
  return {
    text: text || money({ amount: 0, currency: budget.currency }),
    tip: `预算 ${money(budget)}，已用 ${Math.round(share * 100)}%`,
    share,
    tone,
  }
}
