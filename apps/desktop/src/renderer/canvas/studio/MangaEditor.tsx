import { equal } from '@picreation/core'
import { labelledPicture, pictureLabel } from '@picreation/kernel/shared/aiLabel'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { activeEpisode, filmId, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { readImage } from '@picreation/kernel/shared/image'
import { characterPanel, dialogueName, mangaFrames, panelPixels, withWholePage, type MangaPage } from '@picreation/kernel/shared/mangaShots'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../../shared/failure'
import { send } from '../../actions/commands'
import { api, randomId } from '../../bridge'
import { useFilm } from '../../film/project'
import { ArrowBack, ArrowForward, IconButton, Trash } from '../../icons'
import { goTo } from '../../pages'
import { holds, useStore } from '../../store'
import type { Start } from './actions'
import { boxStyle } from './DetectedLines'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import { PictureSurface } from './PictureSurface'
import './mangaEditor.css'

type Props = EditorProps<'manga'>
type Line = MangaPage['dialogue'][number]
const kinds = ['panels', 'characters', 'dialogue'] as const
type Kind = (typeof kinds)[number]
type Selection = { kind: Kind; index: number }
const first: Selection = { kind: 'dialogue', index: 0 }
const label = { panels: '分格', characters: '人物', dialogue: '对白' }
const code = { panels: 'P', characters: 'C', dialogue: 'T' }
const panelName = (index?: number) => (index === undefined ? '未分格' : `第 ${index + 1} 格`)
const speakerName = (name?: string) => name?.trim() || '未知'

/** Decode only one original at a time. An annotation or the character sample following the last page is never a frame. */
async function cropPages(
  pages: MangaPage[],
  media: StudioMedia[],
  signal: AbortSignal,
  check: () => void,
  report: (message: string) => void,
) {
  const plan = mangaFrames(pages, randomId)
  const frames = []
  let canvas: OffscreenCanvas | undefined
  for (const [page, group] of Map.groupBy(plan, (frame) => frame.page)) {
    const original = media[page]!
    let image: ImageBitmap | undefined
    let mark: string | undefined
    try {
      for (const { shot, box } of group) {
        check()
        const { left, top, width, height } = panelPixels(box, original)
        let asset = original.asset
        if (width !== original.width || height !== original.height) {
          report(`正在裁切原图 · ${frames.length + 1}/${plan.length}`)
          if (!image) {
            const response = await fetch(mediaUrl(original.asset), { signal })
            if (!response.ok) throw new Error(`第 ${page + 1} 页原图读取失败，请检查项目素材`)
            const blob = await response.blob()
            mark = await pictureLabel(new Uint8Array(await blob.arrayBuffer()))
            image = await createImageBitmap(blob)
            if (image.width !== original.width || image.height !== original.height) throw new Error('原图尺寸已变，请重新拆解')
          }
          check()
          if (!canvas) canvas = new OffscreenCanvas(width, height)
          else {
            canvas.width = width
            canvas.height = height
          }
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('无法裁切原图，请减少漫画页数后重试')
          ctx.drawImage(image, left, top, width, height, 0, 0, width, height)
          const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
          const png = mark ? await labelledPicture(bytes, mark) : bytes
          check()
          asset = await api.importImage(png)
        }
        frames.push({ shot, page, asset, width, height })
      }
    } finally {
      image?.close()
    }
  }
  return frames
}

function ToBoard({ start, pages, close, busy }: { start: Start; pages: MangaPage[]; close: () => void; busy: (running: boolean) => void }) {
  const { visit, id, index, result } = start
  const { store } = visit
  const { film, closed, flush } = useFilm(store)
  const episode = activeEpisode(film)
  const node = useStore(store, (s) => s.doc.nodes[id])
  const same = useMemo(() => result && equal(readImage(node)?.results[index], result), [node, index, result])
  const online = useStore(store, (s) => s.online && holds(s, 'edit') && store.cuts === start.cuts && visit.here())
  const flight = useRef<AbortController | null>(null)
  const [status, report] = useState<{ message: string; cropping?: boolean }>()
  const [error, fail] = useState('')
  useLayoutEffect(() => () => flight.current?.abort(), [pages, start])
  const count = pages.reduce((n, page) => n + page.panels.length + Number(withWholePage(page)), 0)
  const words = pages.reduce((n, page) => page.dialogue.reduce((sum, line) => sum + line.text.length, n), 0)
  const blocked = !same
    ? '原结果已更改，请重新打开工具箱'
    : !online
      ? '项目、连接或编辑权限已更改'
      : closed.has(filmId('story', episode.id))
        ? '当前分镜无法读取，请检查项目'
        : words > 65536
          ? '对白合计不能超过 65536 字'
          : ''
  const append = async () => {
    if (!result || flight.current || blocked) return
    const task = new AbortController()
    flight.current = task
    const check = () => {
      const { state } = store
      if (task.signal.aborted || !visit.here() || store.cuts !== start.cuts || !state.online || !holds(state, 'edit'))
        throw new Error('项目、连接或编辑权限已更改，请重新打开工具箱')
      const source = state.doc.nodes[id]
      if (source !== node && !equal(readImage(source)?.results[index], result)) throw new Error('原结果已更改，请重新打开工具箱')
    }
    const saved = () => activeEpisode(openFilm(readFilm(store.state.doc.nodes).film, store.state.opened))
    busy(true)
    report({ message: '正在准备分镜…' })
    fail('')
    try {
      check()
      if (!(await flush())) throw new Error('请先保存当前分镜后重试')
      check()
      const operation = store.operation()
      const frames = await cropPages(pages, result.made!.recipe.creation!.studio!.media, task.signal, check, (message) =>
        report({ message, cropping: true }),
      )
      check()
      const current = saved()
      if (current.id !== episode.id || !equal(current.story, episode.story)) throw new Error('剧集或分镜已更改，请核对后再追加')
      report({ message: '正在追加分镜…' })
      const args = { episode: episode.id, source: id, result: index, preview: result.asset, frames }
      let refusal: string | undefined
      const outcome = await send('shot.importManga', args, {
        ...operation,
        id: randomId(),
        refused: (why) => {
          refusal = why.message
        },
      })
      if (!outcome.ok) throw new Error(outcome.code === 'stale' ? '分镜已更改，请核对后再追加' : refusal || '未能确认追加结果，请检查分镜')
      if (!(await store.received(operation.documentId, outcome.rev))) throw new Error('连接已断开，请核对分镜')
      if (task.signal.aborted || !visit.here() || !saved().story.shots.some((shot) => shot.id === frames[0]!.shot.id)) return
      close()
      goTo(store, { workspace: 'board', shot: frames[0]!.shot.id })
    } catch (reason) {
      if (!task.signal.aborted) fail(wordsOf(reason, '无法创建分镜，请检查漫画原图后重试').message)
    } finally {
      flight.current = null
      busy(false)
      report(undefined)
    }
  }
  return (
    <section aria-label="转换为分镜">
      <div className="studio-picture-row">
        <button type="button" className="btn primary" disabled={!!blocked || !!status} onClick={() => void append()}>
          追加到分镜
        </button>
        {status?.cropping ? (
          <button type="button" className="btn small" onClick={() => flight.current?.abort()}>
            取消裁切
          </button>
        ) : (
          <span>
            {pages.length} 页 · {count} 镜
          </span>
        )}
      </div>
      <small>
        追加到「{episode.name}」末尾，保留已有 {episode.story.shots.length} 镜。未分格对白随整页单列一镜。
      </small>
      {status && <small role="status">{status.message}</small>}
      {(blocked || error) && <small role="alert">{blocked || error}</small>}
    </section>
  )
}

function Review({
  page,
  active,
  select,
  names,
  change,
}: {
  page: MangaPage
  active: Selection
  select: (selection: Selection) => void
  names: string[]
  change: (page: MangaPage) => void
}) {
  const list = useId()
  const { panels, characters, dialogue } = page
  const { kind, index } = active
  const character = kind === 'characters' && characters[index]
  const line = kind === 'dialogue' && dialogue[index]
  const panel = character ? characterPanel(panels, character.box) : line ? line.panel : panels[index] ? index : undefined
  const update = (next: Line) => {
    if (!next.speaker?.trim()) delete next.speaker
    if (next.panel === undefined) delete next.panel
    change({ ...page, dialogue: dialogue.with(index, next) })
  }
  const roles = new Set([...names, ...characters.map(({ name }) => name?.trim())])
  const pending = dialogue.flatMap((bubble, i) =>
    !bubble.speaker?.trim() || !bubble.text.trim() || (panels.length && bubble.panel === undefined) ? [i] : [],
  )
  const next = pending.find((i) => !line || i > index) ?? pending[0]
  return (
    <section aria-label="校对识别结果">
      <div className="studio-picture-row manga-kinds">
        {kinds.map((key) => (
          <button
            type="button"
            className="btn small"
            key={key}
            data-kind={key}
            aria-label={`查看${label[key]}`}
            disabled={!page[key].length}
            aria-pressed={kind === key}
            onClick={() => select({ kind: key, index: 0 })}
          >
            {label[key]} {page[key].length}
          </button>
        ))}
      </div>
      {!panels.length && <small>未识别出分格，按整页导入。</small>}
      {next !== undefined && (!line || next !== index) && (
        <button type="button" className="link" onClick={() => select({ kind: 'dialogue', index: next })}>
          本页有 {pending.length} 处对白待核对
        </button>
      )}
      {!!page[kind].length && (
        <select aria-label="当前识别框" value={index} onChange={(e) => select({ kind, index: Number(e.target.value) })}>
          {page[kind].map((_, i) => (
            <option key={i} value={i}>
              {code[kind]}
              {i + 1} ·{' '}
              {kind === 'panels'
                ? panelName(i)
                : kind === 'characters'
                  ? speakerName(characters[i]!.name)
                  : `${speakerName(dialogue[i]!.speaker)}：${dialogue[i]!.text.trim().slice(0, 32) || '未识别文字'}`}
            </option>
          ))}
        </select>
      )}
      <datalist id={list}>{[...roles].map((name) => name && <option key={name} value={name} />)}</datalist>
      {character && (
        <label>
          人物姓名
          <input
            aria-label="人物姓名"
            maxLength={80}
            list={list}
            value={character.name ?? ''}
            placeholder="未知"
            onChange={(e) => {
              const name = e.target.value
              change({ ...page, characters: characters.with(index, name.trim() ? { ...character, name } : { box: character.box }) })
            }}
          />
        </label>
      )}
      {line ? (
        <>
          <label>
            所属分格
            <select
              aria-label="所属分格"
              value={line.panel ?? ''}
              onChange={(e) => update({ ...line, panel: e.target.value === '' ? undefined : Number(e.target.value) })}
            >
              <option value="">未分格 · 整页</option>
              {panels.map((_, i) => (
                <option value={i} key={i}>
                  {panelName(i)}
                </option>
              ))}
            </select>
          </label>
          <label>
            说话人
            <input
              list={list}
              aria-label="说话人"
              maxLength={80}
              value={line.speaker ?? ''}
              placeholder="未知"
              onChange={(e) => update({ ...line, speaker: e.target.value })}
            />
          </label>
          {dialogueName(line.speaker) !== line.speaker?.trim() && (
            <small>{line.speaker?.trim() ? '此名称无法用作台词标签，原名保留在角色栏。' : '说话人未知。'}分镜中标为「对白」。</small>
          )}
          <label>
            对白文字
            <textarea
              aria-label="对白文字"
              rows={3}
              maxLength={1000}
              value={line.text}
              placeholder="留空不生成台词"
              onChange={(e) => update({ ...line, text: e.target.value })}
            />
          </label>
        </>
      ) : (
        <div className="manga-associations">
          {character &&
            (panel === undefined ? (
              <small>未分格</small>
            ) : (
              <button type="button" onClick={() => select({ kind: 'panels', index: panel })}>
                {panelName(panel)}
              </button>
            ))}
          {!character &&
            characters.map(
              ({ name, box }, i) =>
                characterPanel(panels, box) === panel && (
                  <button type="button" key={`c${i}`} onClick={() => select({ kind: 'characters', index: i })}>
                    C{i + 1} · {speakerName(name)}
                  </button>
                ),
            )}
          {dialogue.map(
            (bubble, i) =>
              bubble.panel === panel && (
                <button type="button" key={i} onClick={() => select({ kind: 'dialogue', index: i })}>
                  T{i + 1} · {speakerName(bubble.speaker)}：{bubble.text.trim() || '未识别文字'}
                </button>
              ),
          )}
          {!dialogue.some((bubble) => bubble.panel === panel) && <small>此处没有关联对白</small>}
        </div>
      )}
    </section>
  )
}

function Samples({ store, spec, set, media, tool }: Props) {
  const { names } = spec
  const count = media.length - names.length
  const limit = Math.min(6, (tool.maxInputs ?? 15) - count)
  const trimmed = names.map((name) => name.trim())
  return (
    <section aria-label="识别设置">
      <label className="studio-picture-row">
        <input type="checkbox" checked={spec.ocr} aria-label="识别对白文字" onChange={(e) => set({ ...spec, ocr: e.target.checked })} />
        识别对白文字
      </label>
      <small>按从右到左的顺序拆解，文字识别主要支持英文。请核对分格和说话人。</small>
      <div className="studio-picture-row">
        <strong>
          角色样照 {names.length}/{limit}
        </strong>
        {names.length < limit && (
          <MediaPicker
            store={store}
            kinds={['image']}
            label="添加角色样照"
            onPick={(photo) => set({ ...spec, names: [...names, ''] }, [...media, photo])}
          />
        )}
      </div>
      {names.map((name, i) => {
        const slot = count + i
        return (
          <div className="manga-sample" key={`${i}:${media[slot]!.asset}`}>
            <img src={thumbUrl(media[slot]!.asset, 256)} alt={`角色样照 ${i + 1}`} draggable={false} />
            <input
              aria-label={`角色名 ${i + 1}`}
              placeholder="角色名"
              value={name}
              maxLength={80}
              aria-invalid={!name.trim() || trimmed.indexOf(name.trim()) !== i}
              onChange={(e) => set({ ...spec, names: names.with(i, e.target.value) })}
            />
            <div className="studio-picture-row">
              <MediaPicker
                store={store}
                kinds={['image']}
                label={`更换样照 ${i + 1}`}
                onPick={(photo) => set(spec, media.with(slot, photo))}
              />
              <IconButton
                small
                label={`移除样照 ${i + 1}`}
                onClick={() => set({ ...spec, names: names.toSpliced(i, 1) }, media.toSpliced(slot, 1))}
              >
                <Trash />
              </IconButton>
            </div>
          </div>
        )
      })}
      {trimmed.includes('') ? (
        <small role="alert">请为每张样照填写角色名</small>
      ) : (
        new Set(trimmed).size < names.length && <small role="alert">请为不同角色填写不同的名字</small>
      )}
    </section>
  )
}

export function MangaEditor(props: Props) {
  const { store, media, spec, tool, set, result, start, close, review, setReview } = props
  const [picked, pick] = useState(0)
  const [selected, select] = useState(first)
  const [marks, show] = useState(true)
  const [busy, wait] = useState(false)
  const count = media.length - spec.names.length
  const limit = Math.min(12, (tool.maxInputs ?? 15) - spec.names.length)
  const index = Math.min(count - 1, picked)
  const source = media[index]
  if (!source) return <p role="alert">缺少漫画原页，请重新选择素材。</p>
  const prior = result?.made?.recipe.creation?.studio
  const original = result?.studioData?.pages
  const matching = original?.length === count && equal(prior, { spec, media })
  const pages = matching ? (review?.pages ?? original) : undefined
  const page = pages?.[index]
  const kind = page?.[selected.kind][selected.index] ? selected.kind : (kinds.find((key) => page?.[key].length) ?? first.kind)
  const active = { kind, index: kind === selected.kind && page?.[kind][selected.index] ? selected.index : 0 }
  const bubble = kind === 'dialogue' && page?.dialogue[active.index]
  const turn = (i: number) => {
    pick(i)
    select(first)
  }
  const move = (to: number) => {
    set(spec, media.toSpliced(index, 1).toSpliced(to, 0, source))
    turn(to)
  }
  const locked = busy || !!review
  const change = (updated: MangaPage) => {
    const next = pages!.with(index, updated)
    setReview?.(equal(next, original) ? undefined : { pages: next })
  }
  return (
    <div className="studio-picture studio-manga ui-digits">
      <div>
        <div className="studio-picture-row">
          <strong>
            漫画页 {index + 1}/{count}
          </strong>
          <IconButton small label="漫画页前移" disabled={locked || !index} onClick={() => move(index - 1)}>
            <ArrowBack />
          </IconButton>
          <IconButton small label="漫画页后移" disabled={locked || index + 1 === count} onClick={() => move(index + 1)}>
            <ArrowForward />
          </IconButton>
          <IconButton
            small
            label="移除当前页"
            disabled={locked || count === 1}
            onClick={() => {
              set(spec, media.toSpliced(index, 1))
              turn(Math.min(count - 2, index))
            }}
          >
            <Trash />
          </IconButton>
          <fieldset className="studio-picture-row" disabled={locked}>
            <MediaPicker store={store} kinds={['image']} label="更换当前页" onPick={(image) => set(spec, media.with(index, image))} />
            {count < limit && (
              <MediaPicker
                store={store}
                kinds={['image']}
                label="添加漫画页"
                onPick={(image) => {
                  set(spec, media.toSpliced(count, 0, image))
                  turn(count)
                }}
              />
            )}
          </fieldset>
        </div>
        <PictureSurface
          source={source}
          label="漫画原图"
          description="左右键翻页，上下键选择同类识别框"
          className="manga-original"
          onStart={() => undefined}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            if (e.key === 'ArrowRight') turn(Math.min(count - 1, index + 1))
            else if (e.key === 'ArrowLeft') turn(Math.max(0, index - 1))
            else if (page && marks && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
              const next = active.index + (e.key === 'ArrowUp' ? -1 : 1)
              if (page[kind][next]) select({ kind, index: next })
            } else return
            e.preventDefault()
          }}
        >
          {page &&
            marks &&
            kinds.map((key) =>
              page[key].map((item, i) => (
                <button
                  type="button"
                  tabIndex={-1}
                  key={`${key}${i}`}
                  style={boxStyle(Array.isArray(item) ? item : item.box)}
                  className="studio-detection manga-box"
                  data-kind={key}
                  data-code={`${code[key]}${i + 1}`}
                  data-linked={
                    bubble &&
                    (key === 'panels'
                      ? bubble.panel === i
                      : key === 'characters' && !!bubble.speaker?.trim() && bubble.speaker.trim() === page.characters[i]!.name?.trim())
                  }
                  aria-label={`${label[key]} ${i + 1}`}
                  aria-pressed={kind === key && active.index === i}
                  onClick={() => select({ kind: key, index: i })}
                />
              )),
            )}
        </PictureSurface>
        {count > 1 && (
          <div className="manga-pages" role="group" aria-label="漫画页序">
            {media.slice(0, count).map((image, i) => (
              <button
                type="button"
                key={`${i}:${image.asset}`}
                aria-pressed={i === index}
                aria-label={`第 ${i + 1} 页`}
                onClick={() => turn(i)}
              >
                <img src={thumbUrl(image.asset, 256)} alt="" draggable={false} />
                {i + 1}
              </button>
            ))}
          </div>
        )}
        <div className="studio-picture-row">
          <small>
            {source.width} × {source.height} · 最多 {limit} 页，漫画和样照合计不超过 {tool.maxInputs ?? 15} 张
          </small>
          {page && (
            <label>
              <input type="checkbox" checked={marks} onChange={(e) => show(e.target.checked)} />
              显示标记
            </label>
          )}
          {review && (
            <button type="button" className="btn small" disabled={busy} onClick={() => setReview?.(undefined)}>
              还原识别结果
            </button>
          )}
        </div>
        {!matching && original && <small className="studio-warn">输入与上次识别不同，请撤销修改或重新运行后再校对。</small>}
      </div>
      <aside>
        {page && setReview && (
          <div inert={busy}>
            <Review page={page} active={active} names={spec.names} select={select} change={change} />
          </div>
        )}
        {pages && start && close && <ToBoard start={start} pages={pages} close={close} busy={wait} />}
        <fieldset disabled={locked}>
          <Samples {...props} />
        </fieldset>
      </aside>
    </div>
  )
}
