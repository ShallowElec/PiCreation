/** The conversation before anything was said: what 小派 is for, and a few things to ask that fit where the person is. */
import { activeCut, activeEpisode, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { readImage, titleAt } from '@picreation/kernel/shared/image'
import { useMemo, type ReactNode } from 'react'
import { useStore, type State, type Store } from '../store'
import { Figure } from './pia'

const pictureOf = (doc: State['doc'], id: string) => !!readImage(doc.nodes[id])?.results.length

/** On the canvas about the pictures selected, else those there. */
function onCanvas(doc: State['doc'], selected: readonly string[]): string[] {
  const [first, ...others] = selected.filter((id) => pictureOf(doc, id))
  if (first && others.length) return [`比较选中的 ${others.length + 1} 张，挑出最好的`, '让选中的图色调一致', '按选中的风格再画一张']
  if (first) {
    const name = titleAt(doc, first)
    const it = name ? `「${name}」` : '选中的这张'
    return [`${it}还能怎么改得更好？`, `给${it}换三种光线`, `按${it}的风格再画一张`]
  }
  if (Object.keys(doc.nodes).some((id) => pictureOf(doc, id)))
    return ['看看画布上的图，挑出最好的', '按现有的风格再画一张', '把画布整理整齐']
  return ['画一张海边的灯塔，黄昏', '做一张音乐节海报，先给我三个方向', '写一部 30 秒短片的剧本']
}

function startsOf({
  doc,
  selected,
  workspace,
  opened,
  place,
}: Pick<State, 'doc' | 'selected' | 'workspace' | 'opened' | 'place'>): string[] {
  if (place.place !== 'canvas') return ['这台电脑适合用哪个模型？', '这个项目花了多少钱？', '接下来我该做什么？']
  if (workspace === 'canvas') return onCanvas(doc, [...selected])
  const episode = activeEpisode(openFilm(readFilm(doc.nodes).film, opened))
  const { script, shots } = episode.story
  if (workspace === 'script')
    return script.trim()
      ? ['把剧本拆成分镜', '找出剧本里拖沓的地方', '把结尾改得更有力']
      : ['写一部 30 秒短片的剧本', '帮我想三个短片故事', '我先说大意，你来写成剧本']
  if (workspace === 'board')
    return shots.length
      ? ['检查相邻的镜头接不接得上', '给没有画面的镜头补上画面', '这些分镜还缺什么镜头？']
      : script.trim()
        ? ['把剧本拆成分镜', '按剧本先做三个关键镜头']
        : ['先写一部 30 秒短片的剧本', '帮我想三个短片故事']
  return activeCut(episode).clips.length
    ? ['剪掉拖沓的地方', '给对白配上字幕', '检查成片还有什么问题']
    : ['把分镜按顺序放进剪辑', '还缺哪些画面和声音？']
}

/** `children` is a longer job offered last. */
export function Start({ store, children }: { store: Store; children?: ReactNode }) {
  const doc = useStore(store, (s) => s.doc)
  const selected = useStore(store, (s) => s.selected)
  const workspace = useStore(store, (s) => s.workspace)
  const opened = useStore(store, (s) => s.opened)
  const place = useStore(store, (s) => s.place)
  const signedOut = useStore(store, (s) => s.agent !== null && !s.agent.providers.some((p) => p.loggedIn !== null))
  const starts = useMemo(() => startsOf({ doc, selected, workspace, opened, place }), [doc, selected, workspace, opened, place])
  return (
    <div className="talk-start">
      <Figure pose="hello" />
      <p>想画什么、改什么，直接说就行</p>
      {!signedOut && (
        <ul aria-label="可以这样说">
          {starts.map((text) => (
            <li key={text}>
              {/* It is theirs to change before it is sent. */}
              <button type="button" onClick={() => store.set({ agentDraft: text, openAgent: true })}>
                {text}
              </button>
            </li>
          ))}
          {children && <li>{children}</li>}
        </ul>
      )}
    </div>
  )
}
