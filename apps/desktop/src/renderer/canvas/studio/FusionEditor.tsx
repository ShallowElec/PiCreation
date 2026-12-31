import type { ProjectDocument } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Entity, EntityRevision, OpenFilm } from '@picreation/kernel/shared/film'
import { cardTitle, readImage, shownResult } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { currentRevision } from '@picreation/kernel/shared/settingPictures'
import { shotWords } from '@picreation/kernel/shared/shotWords'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import type { Studio, StudioMedia } from '@picreation/kernel/shared/studio'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../bridge'
import { useFilm } from '../../film/project'
import { kindName, shotSettings } from '../../film/shotSettings'
import { ArrowBack, ArrowForward, IconButton, Trash } from '../../icons'
import { DirectorAsset } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'
import './fusionEditor.css'

type Props = EditorProps<'fusion'>
const presets = ['人物外貌', '服装', '道具', '背景']
const presetOf = (role: string) => presets.find((name) => role === name || role.startsWith(`${name}：`))
const roleLimit = 160

type Picture = Pick<FilmSource, 'asset' | 'width' | 'height'>
type Part = { role: string; picture: Picture; note?: string }
type Group = { parts: Part[]; words?: string; missing?: string[] }
type Source = { id: string; title: string; read(): Group }

function settingParts(entity: Entity, revision: EntityRevision): Part[] {
  const use = entity.kind === 'character' ? '人物外貌' : entity.kind === 'place' ? '背景' : kindName[entity.kind]
  const role = `${use}：${entity.name}`
  return revision.references.flatMap((picture) =>
    picture.kind === 'image'
      ? [
          {
            role,
            picture,
            note: (revision.id !== entity.current ? '分镜旧版 · ' : '') + picture.name,
          },
        ]
      : [],
  )
}

/** A set is a view of the project's recipes, not another mutable copy of character settings. */
function referenceSources(film: OpenFilm, { nodes }: ProjectDocument): Source[] {
  const sources: Source[] = []
  for (const node of Object.values(nodes)) {
    const card = readImage(node)
    if (!card) continue
    const seen = new Set<string>()
    const add = (studio: Studio | undefined, id: string, label: string) => {
      if (studio?.spec.kind !== 'fusion') return
      const { roles } = studio.spec
      const key = JSON.stringify([roles, studio.media.map((m) => m.asset)])
      if (seen.has(key)) return
      seen.add(key)
      sources.push({
        id,
        title: `${cardTitle({ nodes }, card)} · ${label} · ${roles.join(' / ')}`,
        read: () => ({ parts: studio.media.map((picture, i) => ({ role: roles[i]!, picture })) }),
      })
    }
    add(card.recipe?.creation?.studio, `card:${node.id}`, '当前配方')
    card.results.forEach(({ made }, i) => add(made?.recipe.creation?.studio, `result:${i}:${node.id}`, `结果 ${i + 1}`))
  }
  for (const episode of film.episodes) {
    episode.story.shots.forEach((shot, i) => {
      sources.push({
        id: `shot:${shot.id}`,
        title: `${episode.name} · 镜头 ${shotDisplayNumber(shot, i)} · ${(shot.action || shot.scene || shot.source).slice(0, 40)}`,
        read() {
          // Keep the revision this shot was bound to, including when the series now uses a different look.
          const bindings = shotSettings({ ...film, activeEpisode: episode.id }, shot)
          const parts = bindings.flatMap(({ entity, revision }) => (revision ? settingParts(entity, revision) : []))
          const missing = bindings.filter((b) => b.missingPicture).map((b) => b.entity.name)
          for (const id of shot.imageIds) {
            const card = readImage(nodes[id])
            const picture = card && shownResult(card)
            if (!card || !picture || kindOf(picture) !== 'image') missing.push(card ? cardTitle({ nodes }, card) : '分镜参考图')
            else if (!parts.some((p) => p.picture.asset === picture.asset)) parts.push({ role: cardTitle({ nodes }, card), picture })
          }
          return { parts, missing, words: shotWords(shot, [], 'image') || shot.source }
        },
      })
    })
  }
  for (const entity of film.entities) {
    const revision = currentRevision(entity)
    if (!revision.references.some((r) => r.kind === 'image')) continue
    sources.push({
      id: `setting:${entity.id}`,
      title: `设定 · ${kindName[entity.kind]} · ${entity.name}`,
      read: () => ({ parts: settingParts(entity, revision) }),
    })
  }
  return sources
}

function still({ asset, width, height }: Picture): StudioMedia | undefined {
  return width && height ? { asset, width, height, kind: 'image' } : undefined
}

function ImportGroup({
  group,
  limit,
  media,
  spec,
  set,
  setPrompt,
}: Pick<Props, 'media' | 'spec' | 'set' | 'setPrompt'> & { group: Group; limit: number }) {
  const { parts, missing, words } = group
  const [checked, mark] = useState(() => parts.map(() => parts.length <= limit))
  const chosen = useMemo(() => parts.filter((_, i) => checked[i]), [parts, checked])
  // An old setting may name only an asset. Resolve sizes before enabling the action, never overwrite newer edits on arrival.
  const needsSize = chosen.some(({ picture }) => !picture.width || !picture.height)
  const [lookup, finish] = useState<{ chosen: Part[]; images?: StudioMedia[] }>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!needsSize) return
    let live = true
    void Promise.all(chosen.map(({ picture }) => Promise.resolve(still(picture) ?? api.studioMediaInfo(picture.asset)))).then(
      (images) => {
        if (live) finish({ chosen, images })
      },
      () => {
        if (live) finish({ chosen })
      },
    )
    return () => {
      live = false
    }
  }, [needsSize, chosen, attempt])
  const resolved = lookup?.chosen === chosen ? lookup : undefined
  const images = needsSize ? resolved?.images : chosen.map(({ picture }) => still(picture)!)
  const apply = (append: boolean) => {
    if (!images?.length) return
    const roles = chosen.map((part) => part.role)
    set({ kind: 'fusion', roles: append ? [...spec.roles, ...roles] : roles }, append ? [...media, ...images] : images)
  }
  return (
    <>
      {words && (
        <div className="direction-row">
          <button type="button" className="btn small" onClick={() => setPrompt(words)}>
            用分镜描述替换全局提示词
          </button>
          <small>{words}</small>
        </div>
      )}
      {!!missing?.length && <small className="studio-warn">未找到可用的参考图：{missing.join('、')}</small>}
      {parts.length ? (
        <>
          <div className="fusion-choices">
            {parts.map(({ role, picture, note }, i) => (
              <label key={i}>
                <input
                  type="checkbox"
                  aria-label={`选用参考 ${i + 1}：${role}`}
                  checked={checked[i]}
                  disabled={!checked[i] && chosen.length >= limit}
                  onChange={(e) => mark(checked.with(i, e.target.checked))}
                />
                <img src={thumbUrl(picture.asset, 256)} alt="" draggable={false} loading="lazy" />
                <span>
                  {role}
                  {note && <small>{note}</small>}
                </span>
              </label>
            ))}
          </div>
          <div className="direction-row">
            <button type="button" className="btn small" disabled={!images?.length} onClick={() => apply(false)}>
              替换整组参考
            </button>
            {media.length < limit && (
              <button
                type="button"
                className="btn small"
                disabled={!images?.length || images.length + media.length > limit}
                onClick={() => apply(true)}
              >
                追加所选参考
              </button>
            )}
            <small>
              已选 {chosen.length} / {limit}，保留全局提示词
            </small>
            {needsSize && !resolved && <small role="status">正在读取设定图…</small>}
            {resolved && !images && (
              <>
                <small role="alert">设定图读取失败，请取消选择缺失的图片或重试</small>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    finish(undefined)
                    retry(attempt + 1)
                  }}
                >
                  重新读取设定图
                </button>
              </>
            )}
          </div>
        </>
      ) : (
        <small>该分镜没有可用的参考图，可保留当前组，单独套用描述。</small>
      )}
    </>
  )
}

function Reuse(props: Props & { limit: number }) {
  const { film, doc } = useFilm(props.store)
  const sources = useMemo(() => referenceSources(film, doc), [film, doc])
  const [id, select] = useState('')
  const group = useMemo(() => sources.find((s) => s.id === id)?.read(), [id, sources])
  if (!sources.length) return <small>保存配方后，可以在其他卡片复用参考组。也可从分镜和项目设定导入。</small>
  return (
    <section className="direction-board" aria-label="复用项目参考">
      <div className="direction-row">
        <select aria-label="参考组来源" value={group ? id : ''} onChange={(e) => select(e.target.value)}>
          <option value="">选择卡片配方、分镜或设定</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
      </div>
      {group && (
        <ImportGroup {...props} key={JSON.stringify([id, props.limit, group.parts.map((p) => [p.picture.asset, p.role])])} group={group} />
      )}
    </section>
  )
}

export function FusionEditor(props: Props) {
  const { store, tool, spec, media, set } = props
  const [reuse, show] = useState(false)
  const limit = Math.min(4, tool.maxInputs ?? 4)
  const { roles } = spec
  const change = (i: number, role: string) => set({ ...spec, roles: roles.with(i, role) })
  const swap = (from: number, to: number) => {
    const move = <T,>(items: T[]) => {
      const next = items.slice()
      next[from] = items[to]!
      next[to] = items[from]!
      return next
    }
    set({ ...spec, roles: move(roles) }, move(media))
  }
  const add = (image: StudioMedia) => {
    const unused = (name: string) => !roles.some((r) => presetOf(r) === name)
    const suggested = presets[media.length]!
    const role = unused(suggested) ? suggested : presets.find(unused)!
    set({ ...spec, roles: [...roles, role] }, [...media, image])
  }
  return (
    <div className="studio-direction fusion-editor">
      <section aria-label="角色设定参考图">
        <div className="direction-row">
          <strong>
            参考图 {media.length} / {limit}
          </strong>
          {media.length < limit && <MediaPicker store={store} kinds={['image']} label="添加参考图" onPick={add} />}
          <button type="button" className="btn small" aria-expanded={reuse} onClick={() => show(!reuse)}>
            复用参考组
          </button>
          {limit === 2 && <small>本机最多使用 2 张参考图（6 GB 显存档）。</small>}
        </div>
        {media.length > limit && <small role="alert">已保留原组，请移除多余图片以适配本机。</small>}
        <div className="direction-assets">
          {media.map((item, i) => {
            const label = `参考图 ${i + 1}`
            const role = roles[i]!
            const preset = presetOf(role)
            const name = preset ? role.slice(preset.length + 1) : role
            const invalid = !role.trim() || role.length > roleLimit
            return (
              <div className="direction-asset" key={`${i}:${item.asset}`}>
                <div className="direction-row">
                  <strong>{label}</strong>
                  <select
                    aria-label={`${label} 的用途预设`}
                    value={preset ?? ''}
                    onChange={(e) => change(i, e.target.value + (name ? `：${name}` : ''))}
                  >
                    <option value="" disabled>
                      自定义
                    </option>
                    {presets.map((p) => (
                      <option key={p} value={p}>
                        {p === '人物外貌' ? '角色外貌' : p}
                      </option>
                    ))}
                  </select>
                </div>
                <DirectorAsset item={item} label={label} />
                <input
                  aria-label={`${label} 的用途`}
                  placeholder="角色名、服装、道具或背景"
                  value={role}
                  maxLength={roleLimit}
                  aria-invalid={invalid}
                  onChange={(e) => change(i, e.target.value)}
                />
                {invalid && <small role="alert">请填写 1–160 字的用途</small>}
                <div className="direction-row fusion-actions">
                  <MediaPicker store={store} kinds={['image']} label={`更换${label}`} onPick={(next) => set(spec, media.with(i, next))} />
                  <div className="direction-row">
                    <IconButton small label={`前移${label}`} disabled={!i} onClick={() => swap(i, i - 1)}>
                      <ArrowBack />
                    </IconButton>
                    <IconButton small label={`后移${label}`} disabled={i === media.length - 1} onClick={() => swap(i, i + 1)}>
                      <ArrowForward />
                    </IconButton>
                    <IconButton
                      small
                      label={`移除${label}`}
                      disabled={media.length === 1}
                      onClick={() => set({ ...spec, roles: roles.toSpliced(i, 1) }, media.toSpliced(i, 1))}
                    >
                      <Trash />
                    </IconButton>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
        <small>首图决定画幅。Klein 会收到全部参考图，图号与用途写入提示词，引导融合，不会锁定角色身份。保存配方后可跨分镜复用。</small>
      </section>
      {reuse && <Reuse {...props} limit={limit} />}
    </div>
  )
}
