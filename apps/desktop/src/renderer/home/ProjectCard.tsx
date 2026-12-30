/**
 * One project on the project page: its picture, its name, what it holds and when it was last changed, and its menu. A
 * click anywhere on it but on a control of its own opens it.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { MenuItem } from '../canvas/controls'
import { openSharing } from '../chrome/ExportCard'
import { Reveal } from '../chrome/Reveal'
import { bytes, timeLeft } from '../chrome/settings/primitives'
import { VIEW_ONLY } from '../chrome/Header'
import { Item, RenameField } from '../chrome/ViewMenu'
import * as icon from '../icons'
import { dateTime } from '../labels'
import { holds, PAGES, useStore, type Store, type Workspace } from '../store'
import { Chip, OnServer, Stat, Status, Unavailable } from '../ui/labels'
import {
  addHomeGroup,
  changedText,
  coverThumbUrl,
  GROUP_NAME_LENGTH,
  homeGroups,
  homeProjectKey,
  setHomeGroup,
  toggleArchived,
  toggleFavorite,
  type HomeOrganization,
} from './home'
import { MenuButton } from './MenuButton'

/** A project's picture; without one, or while it cannot be read, the first words of its script, else a plain ground. */
function Cover({ project: p }: { project: ProjectSummary }) {
  const [broken, setBroken] = useState<string | null>(null)
  if (p.missing || p.problem)
    return (
      <span className="home-cover-plain bad">
        <icon.Alert />
      </span>
    )
  const [small, large] = [coverThumbUrl(p, 512), coverThumbUrl(p, 1024)]
  if (small && small !== broken)
    return (
      <img
        className="home-cover-img"
        loading="lazy"
        sizes="auto"
        srcSet={`${small} 512w, ${large} 1024w`}
        src={small}
        alt=""
        draggable={false}
        onError={() => setBroken(small)}
      />
    )
  if (p.words) return <span className="home-cover-words">{p.words}</span>
  return (
    <span className="home-cover-plain">
      <icon.Folder />
    </span>
  )
}

/** A number by its icon, which its tip and what is read out put in words. `kind` has the list keep each in its column. */
const Fact = ({ kind, mark, tip, children }: { kind: string; mark: ReactNode; tip: string; children: ReactNode }) => (
  <span className={`home-fact ${kind}`} role="img" aria-label={tip} data-tip={tip}>
    {mark}
    {children}
  </span>
)

/**
 * A project another person shared, as its card marks it: whose it is, and whether the person may change it or only look,
 * so two projects of one name tell apart at rest.
 */
function Shared({ project: { owner, role } }: { project: Pick<ProjectSummary, 'owner' | 'role'> }) {
  if (!owner) return null
  return (
    <>
      <Chip icon={<icon.People size={12} />} tip={`由 ${owner} 共享`}>
        {owner}
      </Chip>
      {role && <Chip>{role === 'edit' ? '可编辑' : '仅查看'}</Chip>}
    </>
  )
}

/** What a project holds: its episodes and shots, or without shots its pictures and videos. */
function Facts({ project: p }: { project: ProjectSummary }) {
  const pictures = p.pictures - p.videos
  return (
    <>
      {p.episodes !== undefined && (
        <Fact kind="episodes" mark={<icon.Layers />} tip={`${p.episodes} 集`}>
          {p.episodes} 集
        </Fact>
      )}
      {p.shots ? (
        <Fact
          kind="shots"
          mark={<icon.Shots />}
          tip={`${p.shots} 个镜头${p.duration === undefined ? '' : `，时长 ${timeLeft(p.duration)}`}`}
        >
          {p.shots}
        </Fact>
      ) : (
        <>
          {pictures > 0 && (
            <Fact kind="pictures" mark={<icon.Picture />} tip={`${pictures} 张图片`}>
              {pictures}
            </Fact>
          )}
          {p.videos > 0 && (
            <Fact kind="videos" mark={<icon.Film />} tip={`${p.videos} 段视频`}>
              {p.videos}
            </Fact>
          )}
        </>
      )}
    </>
  )
}

interface CardProps {
  store: Store
  project: ProjectSummary
  organization: HomeOrganization
  organize(change: (current: HomeOrganization) => HomeOrganization): void
  open(): void
  removeGroup(name: string): void
  /** Deletes the project, or takes it off the list when its folder is elsewhere or gone. */
  remove(): void
  /** Why it cannot go now: what the person is to do first. */
  held: string | undefined
  /** Lists the projects again. */
  refresh(): void
}

/** The person's groups, the project's own ticked: one picked takes it in, or lets it go when it is in there. */
function GroupRows({ project, organization, organize, removeGroup, back, close }: CardProps & { back(): void; close(): void }) {
  const [naming, setNaming] = useState(false)
  const key = homeProjectKey(project)
  return (
    <>
      <Item onClick={back}>
        <icon.ArrowBack />
        返回
      </Item>
      {homeGroups(organization).map((name) => {
        const within = !!organization.groups[name]?.includes(key)
        return (
          <div key={name} className="saved-view">
            <MenuItem
              picked={within}
              onPick={() => {
                close()
                organize((current) => setHomeGroup(current, key, within ? undefined : name))
              }}
            >
              {name}
            </MenuItem>
            <icon.IconButton small label={`删除分组「${name}」`} onClick={() => removeGroup(name)}>
              <icon.Trash />
            </icon.IconButton>
          </div>
        )
      })}
      {naming ? (
        <RenameField
          name=""
          label="分组名称"
          maxLength={GROUP_NAME_LENGTH}
          done={(name) => {
            setNaming(false)
            if (!name) return
            close()
            organize((current) => addHomeGroup(current, name, key))
          }}
        />
      ) : (
        <Item onClick={() => setNaming(true)}>新建分组…</Item>
      )}
    </>
  )
}

/** What can be done with a project, and at the foot what its card has no room for. */
function CardMenu({ card, rename, close, button }: { card: CardProps; rename(): void; close(): void; button: HTMLElement | null }) {
  const { store, project: p, organization, organize } = card
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const onServer = useContext(OnServer)
  const [grouping, setGrouping] = useState(false)
  const [unused, setUnused] = useState<{ count: number; bytes: number } | null>(null)
  const rows = useRef<HTMLDivElement>(null)
  const drawn = useRef(grouping)
  // The row that led from one list to the other left with its list, and the keys with it: they go on in the new one.
  useLayoutEffect(() => {
    if (drawn.current === grouping) return
    drawn.current = grouping
    rows.current?.querySelector('button')?.focus()
  }, [grouping])
  const cleans = p.open && mayEdit
  useEffect(() => {
    if (cleans) void api.unusedFiles().then(setUnused, act.failed)
  }, [cleans])
  const key = homeProjectKey(p)
  const theirs = p.owner && `由 ${p.owner} 共享`
  const group = homeGroups(organization).find((name) => organization.groups[name]?.includes(key))
  const pick = (go: () => void) => () => {
    close()
    go()
  }
  return (
    <div className="home-menu-rows" ref={rows}>
      {grouping ? (
        <GroupRows {...card} back={() => setGrouping(false)} close={close} />
      ) : (
        <>
          <Item onClick={pick(card.open)}>打开</Item>
          <Item onClick={pick(() => organize((current) => toggleFavorite(current, key)))}>
            {organization.favorites.includes(key) ? '取消收藏' : '收藏'}
          </Item>
          <Item onClick={pick(() => organize((current) => toggleArchived(current, key)))}>
            {organization.archived.includes(key) ? '取消归档' : '归档'}
          </Item>
          <Item hint={group ? `${group} ›` : '›'} onClick={() => setGrouping(true)}>
            移到分组
          </Item>
          {theirs ? (
            <Unavailable look="item" reason="owner" why={theirs}>
              重命名
            </Unavailable>
          ) : (
            <Item onClick={pick(rename)}>重命名</Item>
          )}
          {onServer &&
            p.open &&
            (theirs ? (
              <Unavailable look="item" reason="owner" why={theirs}>
                共享给成员
              </Unavailable>
            ) : (
              <Item onClick={pick(() => openSharing(button))}>共享给成员</Item>
            ))}
          <Item onClick={pick(() => void act.projects.export(p).catch(act.failed))}>导出项目</Item>
          {p.open &&
            (mayEdit ? (
              <Item disabled={unused?.count === 0} onClick={pick(() => void act.projects.clean(card.refresh).catch(act.failed))}>
                {unused?.count ? `清理未使用的文件（${unused.count} 个，${bytes(unused.bytes)}）` : '清理未使用的文件'}
              </Item>
            ) : (
              <Unavailable look="item" reason="viewer" why={VIEW_ONLY}>
                清理未使用的文件
              </Unavailable>
            ))}
          <Reveal path={p.dir} link="item" />
          <hr />
          {theirs ? (
            <Unavailable look="item" reason="owner" why={theirs}>
              删除
            </Unavailable>
          ) : (
            <Item disabled={card.held !== undefined} tip={card.held} onClick={pick(card.remove)}>
              {p.elsewhere ? '从列表移除' : '删除'}
            </Item>
          )}
          {(p.bytes > 0 || p.duration !== undefined || p.elsewhere) && (
            <div className="home-menu-facts">
              {p.bytes > 0 && <Stat label="大小">{bytes(p.bytes)}</Stat>}
              {p.duration !== undefined && <Stat label="时长">{timeLeft(p.duration)}</Stat>}
              {p.elsewhere && <Stat label="位置">外部</Stat>}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function ProjectCard({
  busy,
  locate,
  loseKeys,
  resume,
  ...card
}: CardProps & {
  busy: boolean
  /** The open project, in a row of its own: the page it was `left` on, and a button for each of its pages. */
  resume?: { left: Workspace | undefined; turnTo(page: Workspace): void }
  locate(): void
  /** Told as the card leaves with the keyboard's focus and none beside it can take that. */
  loseKeys(): void
}) {
  const { store, project: p, organization, organize } = card
  const [renaming, setRenaming] = useState(false)
  const root = useRef<HTMLElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  // A card that leaves the list with the keyboard's focus in it, as when its project is deleted, passes it to the card
  // beside it, or it would be nowhere. Not as the whole page goes, when each card would pass it on to the next.
  useLayoutEffect(() => {
    const leaving = root.current
    return () => {
      if (!store.state.home || !leaving?.querySelector(':focus-visible')) return
      const beside = leaving.nextElementSibling ?? leaving.previousElementSibling
      const next = beside?.querySelector<HTMLElement>('button:not(:disabled)')
      if (next) next.focus()
      else loseKeys()
    }
  }, [store, loseKeys])
  const key = homeProjectKey(p)
  const favorite = organization.favorites.includes(key)
  const wholeName = p.elsewhere ? `${p.name}（外部）` : p.name
  const rename = (name: string, keyed: boolean) => {
    setRenaming(false)
    if (keyed) opener.current?.focus()
    if (name && name !== p.name) void act.projects.rename(store, p, name).then(card.refresh, act.failed)
  }
  return (
    <article
      className={`home-card${p.missing ? ' missing' : ''}${resume ? ' current' : ''}`}
      ref={root}
      onClick={renaming ? undefined : card.open}
    >
      {/* What the keys open it by. A click on it is the card's, as one beside it is. */}
      <button ref={opener} type="button" className="home-card-open" aria-label={`打开「${p.name}」`} disabled={busy || Boolean(p.missing)}>
        <Cover project={p} />
      </button>
      {!p.missing && (
        // A click on one of these is not the card's, nor is one in the menu, which React hears here too.
        <div className="home-card-tools" onClick={(e) => e.stopPropagation()}>
          <MenuButton
            look="home-round"
            label={`更多操作：${p.name}`}
            menuClass="flyout home-card-menu"
            menu={(close, button) => <CardMenu card={card} rename={() => setRenaming(true)} close={close} button={button} />}
          >
            <icon.More />
          </MenuButton>
          <button
            type="button"
            className={favorite ? 'home-round home-favorite on' : 'home-round home-favorite'}
            aria-label={`${favorite ? '取消收藏' : '收藏'}「${p.name}」`}
            data-tip={favorite ? '取消收藏' : '收藏'}
            aria-pressed={favorite}
            onClick={() => organize((current) => toggleFavorite(current, key))}
          >
            <icon.Favourite filled={favorite} />
          </button>
        </div>
      )}
      <div className="home-card-foot">
        {resume && <span className="home-current-label">继续创作</span>}
        <div className="home-card-title">
          {renaming ? (
            <RenameField name={p.name} label="项目名称" done={rename} />
          ) : (
            <h2 className="home-card-name" data-tip={wholeName} aria-description={wholeName}>
              {p.name}
            </h2>
          )}
          {(p.missing || p.problem || p.owner) && (
            <div className="home-card-notes">
              {(p.missing || p.problem) && <Status tone="danger">{p.missing ? '找不到文件夹' : p.problem}</Status>}
              {/* Another person's is theirs to find again or to take off the list. */}
              {p.missing && !p.owner && (
                <>
                  <button type="button" className="btn small" onClick={locate}>
                    重新定位
                  </button>
                  <button type="button" className="btn small" disabled={card.held !== undefined} data-tip={card.held} onClick={card.remove}>
                    从列表移除
                  </button>
                </>
              )}
              <Shared project={p} />
            </div>
          )}
        </div>
        {!p.missing && !p.problem && <Facts project={p} />}
        {!p.missing && p.modified > 0 && (
          <time className="home-fact" dateTime={new Date(p.modified).toISOString()} data-tip={`修改于 ${dateTime(p.modified)}`}>
            {changedText(p.modified)}
          </time>
        )}
        {resume?.left && <span className="home-fact">停在{PAGES.find(([page]) => page === resume.left)?.[1]}</span>}
      </div>
      {resume && (
        <div className="home-pages" role="group" aria-label={`「${p.name}」的页面`} onClick={(e) => e.stopPropagation()}>
          {PAGES.map(([page, label]) => (
            <button key={page} type="button" className="btn" disabled={busy} onClick={() => resume.turnTo(page)}>
              {label}
            </button>
          ))}
        </div>
      )}
    </article>
  )
}
