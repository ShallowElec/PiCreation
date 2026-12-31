import { thumbUrl } from '@picreation/kernel/shared/api'
import { cardTitle, readImage } from '@picreation/kernel/shared/image'
import { currentRevision } from '@picreation/kernel/shared/settingPictures'
import { studioMedia, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../../shared/failure'
import { api } from '../../bridge'
import { useFilm } from '../../film/project'
import { Close } from '../../icons'
import { holds } from '../../store'
import { Choice, Field, Slider } from '../controls'
import { MediaPicker, StudioDialog, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'
import './artEditors.css'

type Props = EditorProps<'tryon'>
type Cut = Pick<Props['spec'], 'category' | 'photo'>
type Garment = {
  group: string
  name: string
  image: Pick<FilmSource, 'asset' | 'width' | 'height'>
  search?: string
  cut?: Cut
}
const categories = { tops: '上装', bottoms: '下装', 'one-pieces': '连体装' }
const photos = { 'flat-lay': '平铺图', model: '模特穿着' }
const categoryOptions = Object.entries(categories).map(([value, label]) => ({ value, label }))
const photoOptions = Object.entries(photos).map(([value, label]) => ({ value, label }))

function Wardrobe({ store, close, pick }: Pick<Props, 'store'> & { close(): void; pick(item: StudioMedia, cut?: Cut): void }) {
  const { film, doc } = useFilm(store)
  const { nodes } = doc
  const clothes = useMemo(() => {
    const items: Garment[] = []
    for (const entity of film.entities) {
      if (entity.kind !== 'character') continue
      const revision = currentRevision(entity)
      for (const image of revision.references) {
        if (image.kind !== 'image') continue
        const name = [entity.name, revision.variant, image.name !== entity.name && image.name].filter(Boolean).join(' · ')
        items.push({ group: '角色设定', name, image })
      }
    }
    for (const { source: image, collection, tags } of film.materials) {
      if (image.kind === 'image') items.push({ group: '素材库', name: image.name, image, search: `${collection} ${tags.join(' ')}` })
    }
    for (const node of Object.values(nodes)) {
      const card = readImage(node)
      if (!card) continue
      const seen = new Set<string>()
      const add = (studio: Studio | undefined, label: string) => {
        if (studio?.spec.kind !== 'tryon' || !studio.media[1]) return
        const { category, photo } = studio.spec
        const image = studio.media[1]
        const key = `${image.asset}:${category}:${photo}`
        if (seen.has(key)) return
        seen.add(key)
        items.push({
          group: `${categories[category]} · ${photos[photo]}`,
          name: `${cardTitle({ nodes }, card)} · ${label}`,
          image,
          cut: { category, photo },
        })
      }
      add(card.recipe?.creation?.studio, '参数')
      card.results.forEach(({ made }, i) => add(made?.recipe.creation?.studio, `结果 ${i + 1}`))
    }
    return items
  }, [film, nodes])
  const [query, search] = useState('')
  const filter = query.trim().toLowerCase()
  const shown = clothes.filter((item) => !filter || `${item.group} ${item.name} ${item.search ?? ''}`.toLowerCase().includes(filter))
  const [visit] = useState(() => store.operation())
  const active = useRef(true)
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const select = async ({ image, cut }: Garment) => {
    if (busy) return
    wait(true)
    warn('')
    try {
      const { asset, width, height } = image
      const item = width && height ? { kind: 'image' as const, asset, width, height } : await api.studioMediaInfo(asset)
      if (!active.current) return
      if (!visit.here() || !store.state.online || !holds(store.state, 'edit')) throw new Error('项目或连接已更改，未添加服装')
      if (item.kind !== 'image') throw new Error('服装照需要静态图片')
      pick(item, cut)
      close()
    } catch (error) {
      if (active.current) warn(wordsOf(error, '未能读取服装照，请重新选择').message)
    } finally {
      if (active.current) wait(false)
    }
  }
  return (
    <StudioDialog picker label="复用服装" close={close}>
      <header className="studio-header">
        <strong>复用服装</strong>
        <button type="button" className="btn" aria-label="取消复用服装" onClick={close}>
          <Close />
        </button>
      </header>
      <div className="studio-body">
        <input
          type="search"
          className="studio-search"
          aria-label="搜索服装"
          placeholder="搜索角色、素材、标签或试衣卡"
          autoFocus
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {busy && <p role="status">正在读取服装照…</p>}
        {error && <p role="alert">{error}</p>}
        {!shown.length && <p className="quiet">{filter ? '未找到匹配的服装' : '项目中还没有角色图、图片素材或试衣参数。'}</p>}
        <div className="studio-sources">
          {shown.map((item, i) => (
            <button
              key={`${item.image.asset}:${i}`}
              type="button"
              disabled={busy}
              data-tip={item.name}
              aria-label={`复用${item.group}：${item.name}`}
              onClick={() => void select(item)}
            >
              <img src={thumbUrl(item.image.asset, 256)} alt="" loading="lazy" draggable={false} />
              <span>{item.name}</span>
              <small>{item.group}</small>
            </button>
          ))}
        </div>
      </div>
    </StudioDialog>
  )
}

export function TryonEditor({ store, media, spec, set, result }: Props) {
  const person = media[0]!
  const garment = media[1]
  const [open, browse] = useState(false)
  const [comparing, compare] = useState(false)
  const saved = result?.made?.recipe.creation?.studio
  const output =
    result && saved?.spec.kind === 'tryon' && saved.media[0]?.asset === person.asset && saved.media[1]?.asset === garment?.asset
      ? studioMedia(result)
      : undefined
  const preview = comparing && output ? output : person
  const pick = (image: StudioMedia, cut?: Cut) => {
    compare(false)
    set({ ...spec, ...cut }, [person, image])
  }
  return (
    <div className="studio-picture studio-motion studio-art">
      <div className="cast-pair">
        <section>
          <Preview key={preview.asset} media={preview} label={comparing && output ? '上次试衣' : '人物照'} />
          <div className="studio-picture-row">
            <MediaPicker
              store={store}
              kinds={['image']}
              label="更换人物照"
              onPick={(image) => {
                compare(false)
                set(spec, media.with(0, image))
              }}
            />
            {output && (
              <button type="button" className="btn" aria-pressed={comparing} onClick={() => compare(!comparing)}>
                {comparing ? '查看人物照' : '对照上次试衣'}
              </button>
            )}
          </div>
        </section>
        <section>
          {garment ? (
            <Preview key={garment.asset} media={garment} label="服装照" />
          ) : (
            <div className="cast-empty">选择单件平铺图或模特穿着照</div>
          )}
          <div className="studio-picture-row">
            <MediaPicker store={store} kinds={['image']} label={garment ? '更换服装照' : '选择服装照'} onPick={pick} />
            <button type="button" className="btn" aria-haspopup="dialog" onClick={() => browse(true)}>
              复用服装
            </button>
          </div>
        </section>
      </div>
      <aside>
        <section>
          <strong>服装类别</strong>
          <Choice
            label="服装类别"
            options={categoryOptions}
            value={spec.category}
            onChange={(value) => set({ ...spec, category: value as Cut['category'] })}
          />
          <small>
            {spec.category === 'tops' ? 'T 恤、衬衫、外套等' : spec.category === 'bottoms' ? '长裤、短裤、半身裙等' : '连衣裙、连体裤等'}
          </small>
        </section>
        <section>
          <strong>服装照类型</strong>
          <Choice
            label="服装照类型"
            options={photoOptions}
            value={spec.photo}
            onChange={(value) => set({ ...spec, photo: value as Cut['photo'] })}
          />
          <small>{spec.photo === 'flat-lay' ? '衣物平铺在纯色背景上，四周留白。' : '只保留一位模特，尽量完整露出目标服装。'}</small>
        </section>
        <section>
          <Field label="采样步数">
            <Slider name="采样步数" min={20} max={50} step={1} value={spec.steps} onCommit={(steps) => set({ ...spec, steps })} />
          </Field>
          <label className="studio-picture-row">
            <input type="checkbox" aria-label="免分割模式" checked={spec.free} onChange={(e) => set({ ...spec, free: e.target.checked })} />
            免分割模式
          </label>
          <small>{spec.free ? '不遮盖人物原衣物，适合廓形变化较大的服装。' : '先遮盖人物对应部位的原衣物，再试穿。'}</small>
        </section>
      </aside>
      {open && <Wardrobe store={store} close={() => browse(false)} pick={pick} />}
    </div>
  )
}
