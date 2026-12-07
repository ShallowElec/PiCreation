/**
 * The clusters along the canvas's top edge. At the left, the project: the way out to every project, its name, which a
 * click renames in place, and its menu; while a picture is open in its focus view, the way back to the canvas in its
 * place. At the right, the people and the money: who has the project open while someone else does, what the project has
 * spent against the budget, and the remote machines being paid for by the time, which are never hidden.
 */
import type { Cost } from '@picreation/plugin-api'
import { useCallback, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import { money, projectCost, sumCosts } from '@picreation/kernel/shared/image'
import type { Presence } from '@picreation/kernel/shared/auth'
import * as act from '../actions'
import { VIEW_ONLY } from '../canvas/library/ProjectBar'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { Stat, Unavailable, type Tone } from '../ui/labels'
import { Meter } from '../ui/meters'
import { BillingPills } from './BillingPill'
import { ServerStatus } from './ServerStatus'
import { Flyout } from './Flyout'
import { Reveal } from './Reveal'
import { Item, RenameField } from './ViewMenu'

/** The way out of a picture's focus view, in words where the project's cluster stands (design §6.1): not Esc alone. */
export function FocusBack({ onClick }: { onClick(): void }) {
  return (
    <div className="project-cluster cluster">
      <button className="focus-back" onClick={onClick}>
        <icon.Back />
        回到画布
        <kbd>Esc</kbd>
      </button>
    </div>
  )
}

export function ProjectCluster({
  store,
  back,
}: {
  store: Store
  back: { label: string; onClick(e: MouseEvent<HTMLButtonElement>): void } | null
}) {
  const project = useStore(store, (s) => s.project)
  // Renaming, exporting and cleaning a project are its owner's, as in the library; on a server, renaming one another
  // person shared is theirs alone, and cleaning it up is for whoever may change it.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const theirs = project.owner && `这是${project.owner}共享给你的项目`
  const [renaming, setRenaming] = useState(false)
  const [menu, setMenu] = useState(false)
  const close = useCallback(() => setMenu(false), [])
  const listed = { dir: project.dir, name: project.name, open: true }
  const rename = (name: string) => {
    setRenaming(false)
    if (name && name !== project.name) void act.projects.rename(store, listed, name).catch(act.failed)
  }
  return (
    <div className="project-cluster cluster">
      {back && (
        <icon.IconButton small label={back.label} onClick={back.onClick}>
          <icon.Back />
        </icon.IconButton>
      )}
      {renaming ? (
        <RenameField name={project.name} label="项目名称" done={rename} />
      ) : mayOwn && !theirs ? (
        <button className="project-name" aria-label={`重命名「${project.name}」`} onClick={() => setRenaming(true)}>
          {project.name}
        </button>
      ) : (
        <span className="project-name">{project.name}</span>
      )}
      {mayOwn && !renaming && (
        <button className="icon-button small" aria-label="项目菜单" data-tip="项目菜单" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <icon.ChevronDown />
        </button>
      )}
      {menu && (
        <Flyout close={close}>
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
          <Item onClick={() => void act.projects.export(listed).catch(act.failed)}>导出为文件</Item>
          {/* The count of what it moves away is the library's; its toast says what went and offers 撤销. */}
          {mayEdit ? (
            <Item onClick={() => void act.projects.clean(() => undefined).catch(act.failed)}>清理未使用的文件</Item>
          ) : (
            <Unavailable look="item" reason="owner" tip={VIEW_ONLY}>
              清理未使用的文件
            </Unavailable>
          )}
          <Reveal path={project.dir} link="item" />
        </Flyout>
      )}
    </div>
  )
}

export function PeopleCluster({ store, people }: { store: Store; people: string | null }) {
  const clients = useStore(store, (s) => s.clients)
  const doc = useStore(store, (s) => s.doc)
  const llm = useStore(store, (s) => s.llmSpent)
  const budget = useStore(store, (s) => s.preferences.budget)
  const spent = useMemo(() => sumCosts([...projectCost(doc), ...llm]), [doc, llm])
  const spend = spendLook(spent, budget)
  // Empty, the cluster draws nothing (`.cluster:empty`).
  return (
    <div className="people-cluster cluster">
      {people && <PresenceDots people={clients} label={people} />}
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
