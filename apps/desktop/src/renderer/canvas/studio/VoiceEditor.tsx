import { equal, type ProjectDocument } from '@picreation/core'
import { activeEpisode, filmId, type Entity, type Episode } from '@picreation/kernel/shared/film'
import { cardTitle, readImage, type Result } from '@picreation/kernel/shared/image'
import { currentRevision, newSetting, revised } from '@picreation/kernel/shared/settingPictures'
import { linesOf, wordsIn } from '@picreation/kernel/shared/shotLength'
import { says } from '@picreation/kernel/shared/shotWords'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { studioMedia } from '@picreation/kernel/shared/studio'
import { useMemo, useState } from 'react'
import { wordsOf } from '../../../shared/failure'
import { randomId } from '../../bridge'
import { DialogueDestination } from '../../film/DialogueDestination'
import { useFilm, type FilmEditor } from '../../film/project'
import { holds, useStore } from '../../store'
import { AudioStrip } from './AudioStrip'
import type { EditorProps } from './fields'
import './speechEditors.css'

type Voice = EditorProps<'voice'>['spec']
const languages = {
  zh: '普通话',
  en: '英语',
  fr: '法语',
  de: '德语',
  it: '意大利语',
  ja: '日语',
  ko: '韩语',
  pt: '葡萄牙语',
  ru: '俄语',
  es: '西班牙语',
} satisfies Record<Voice['language'], string>
const codes = Object.keys(languages) as Voice['language'][]
const templates = [
  ['旁白', '中低音，声音温暖清晰，语速稍慢，像在近处轻声讲故事。'],
  ['日常对白', '年轻、明亮的中音，语速自然轻快，句尾略上扬，带一点笑意。'],
  ['悬疑独白', '低沉而略带沙哑，压低音量，停顿分明，语气克制。'],
] as const

interface Line {
  label: string
  text: string
  speaker?: string
  shotId?: string
}

/** The screenplay can also be plain prose. Labelled shot audio uses the same dialogue filter as the film. */
function dialogue(episode: Episode, whole: boolean) {
  const { script, shots } = episode.story
  const lines = (value: string, label: string, shotId?: string): Line[] => {
    const spoken = linesOf(value).flatMap(({ speaker, words }) => {
      const [text] = wordsIn(`${speaker}：${words}`)
      return text
        ? [{ label: `${label} · ${speaker}`, speaker: speaker.replace(/[（(][^）)]*[）)]/gu, '').trim(), text, ...(shotId && { shotId }) }]
        : []
    })
    if (spoken.length) return spoken
    return value.split('\n').flatMap((row) => {
      const text = row.trim()
      return says(text) && !/[：:]/u.test(text) ? [{ label, text, ...(shotId && { shotId }) }] : []
    })
  }
  const written = lines(script, '剧本')
  const board = shots.flatMap((shot, i) => lines(shot.sound, `镜头 ${shotDisplayNumber(shot, i)}`, shot.id))
  const together = (all: Line[], label: string) =>
    whole && all.length > 1 ? [{ label, text: all.map((line) => line.text).join('\n') }] : []
  return [...together(written, '整集剧本台词'), ...together(board, '整集分镜对白'), ...board, ...written]
}

export function DialoguePicker({ editor, whole = false, pick }: { editor: FilmEditor; whole?: boolean; pick(line: Line): void }) {
  const episode = activeEpisode(editor.film)
  const lines = useMemo(() => dialogue(episode, whole), [episode, whole])
  if (editor.closed.has(filmId('story', episode.id))) return <small role="alert">本集剧本与分镜无法读取</small>
  if (!lines.length) return null
  return (
    <select
      aria-label="剧本与分镜"
      value=""
      onChange={(e) => {
        const line = lines[Number(e.target.value)]
        if (line) pick(line)
      }}
    >
      <option value="" disabled>
        从{episode.name}导入台词
      </option>
      {lines.map((line, index) => (
        <option key={index} value={index}>
          {line.label} · {line.text.slice(0, 36)}
        </option>
      ))}
    </select>
  )
}

export function SpeechLanguage({
  spec,
  choose,
}: {
  spec: Voice | EditorProps<'align'>['spec']
  choose(code: EditorProps<'align'>['spec']['language']): void
}) {
  const label = spec.kind === 'align' ? '台词语言' : '配音语言'
  return (
    <label>
      {label}
      <select
        aria-label={label}
        value={spec.language}
        onChange={(event) => {
          const value = event.target.value
          if (value === 'yue') return choose(value)
          const code = codes.find((id) => id === value)
          if (code) choose(code)
        }}
      >
        {codes.map((code) => (
          <option key={code} value={code}>
            {languages[code]}
          </option>
        ))}
        {spec.kind === 'align' && <option value="yue">粤语</option>}
      </select>
    </label>
  )
}

interface Take {
  key: string
  id: string
  index: number
  label: string
  result: Result
  prompt: string
  spec: Voice
}

/** A card may have changed its design after a take. Never substitute that draft for a recorded performance. */
function voiceRecordings(nodes: ProjectDocument['nodes']) {
  const takes: Take[] = []
  const designs: { label: string; spec: Voice }[] = []
  for (const node of Object.values(nodes)) {
    const picture = readImage(node)
    if (!picture) continue
    const name = cardTitle({ nodes }, picture)
    const current = picture.recipe?.creation?.studio?.spec
    if (current?.kind === 'voice' && current.description) designs.push({ label: name, spec: current })
    for (let index = picture.results.length - 1; index >= 0; index--) {
      const result = picture.results[index]!
      const recipe = result.made?.recipe
      const spec = recipe?.creation?.studio?.spec
      if (result.kind !== 'audio' || !recipe || spec?.kind !== 'voice') continue
      const label = `${name} · 第 ${index + 1} 版`
      takes.push({ key: `${node.id}:${index}`, id: node.id, index, label, result, spec, prompt: recipe.prompt })
    }
  }
  takes.sort((a, b) => (b.result.made?.at ?? 0) - (a.result.made?.at ?? 0))
  return { takes, designs }
}

function Auditions({ takes, editor, props }: { takes: Take[]; editor: FilmEditor; props: EditorProps<'voice'> }) {
  const { store, start, align, set, setPrompt } = props
  const [a, first] = useState(() => takes.find((take) => take.id === start?.id && take.index === start.index)?.key)
  const [b, second] = useState<string>()
  const [slot, activate] = useState('A')
  const left = takes.find((take) => take.key === a) ?? takes[0]!
  const right = takes.find((take) => take.key === b && take !== left) ?? takes.find((take) => take !== left)
  const chosen = slot === 'B' && right ? right : left
  const render = (take: Take, side: 'A' | 'B') => (
    <div className="speech-take" data-chosen={take === chosen}>
      <div className="speech-row">
        <b>{side}</b>
        <select
          aria-label={`试听版本 ${side}`}
          value={take.key}
          onChange={(e) => {
            if (side === 'A') first(e.target.value)
            else second(e.target.value)
            activate(side)
          }}
        >
          {takes.map((item) => (
            <option key={item.key} value={item.key} disabled={side === 'B' && item === left}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <AudioStrip key={take.result.asset} media={take.result} name={`试听 ${side} · ${take.label}`} />
      <p>{take.prompt}</p>
      <small>
        {languages[take.spec.language]} · {take.spec.description}
      </small>
      <div className="speech-row">
        <button type="button" className="link" onClick={() => set(take.spec, [])}>
          沿用声音 {side}
        </button>
        <button type="button" className="link" onClick={() => setPrompt(take.prompt)}>
          带入台词 {side}
        </button>
        {right && (
          <button type="button" className="btn" aria-pressed={chosen === take} onClick={() => activate(side)}>
            选用 {side}
          </button>
        )}
      </div>
    </div>
  )
  return (
    <section className="speech-stack" aria-label="配音历史">
      <div className="speech-row">
        <strong>试听对比 · {takes.length} 版</strong>
        {align && (
          <button type="button" className="btn" onClick={() => align(studioMedia(chosen.result), chosen.prompt, chosen.spec.language)}>
            对齐版本 {chosen === left ? 'A' : 'B'}
          </button>
        )}
      </div>
      <div className="speech-comparison">
        {render(left, 'A')}
        {right && render(right, 'B')}
      </div>
      <DialogueDestination key={chosen.key} store={store} editor={editor} source={chosen} blocked={!!start && store.cuts !== start.cuts} />
    </section>
  )
}

function voiceForLine({ speaker, shotId }: Line, editor: FilmEditor, language: Voice['language']) {
  const shot = activeEpisode(editor.film).shots.find((s) => s.id === shotId)
  const voices = editor.film.entities.filter((e) => e.kind === 'voice' && e.name === speaker)
  const reference = shot?.references.find((ref) => voices.some((e) => e.id === ref.entityId))
  const entity = reference ? voices.find((e) => e.id === reference.entityId) : voices.length === 1 ? voices[0] : undefined
  return entity && designFor(entity, language, reference?.revisionId)
}

export function recordedDesign(editor: FilmEditor, asset: string, spoken: string, language: Voice['language']) {
  const recordings = voiceRecordings(editor.doc.nodes).takes.filter((take) => take.result.asset === asset)
  const designs = new Set(recordings.map((take) => take.spec.description))
  if (designs.size === 1) return recordings[0]!.spec.description
  const lines = dialogue(activeEpisode(editor.film), false).filter((line) => line.text === spoken)
  const matches = new Set(lines.map((line) => voiceForLine(line, editor, language)?.description))
  return matches.size === 1 ? matches.values().next().value : undefined
}

function designFor(entity: Entity, language: Voice['language'], version = entity.current): Voice {
  const revision = entity.revisions.find((r) => r.id === version) ?? currentRevision(entity)
  return { kind: 'voice', description: revision.notes, language: codes.find((id) => languages[id] === revision.variant) ?? language }
}

export function VoiceEditor(props: EditorProps<'voice'>) {
  const { store, start, spec, prompt, setPrompt, set } = props
  const editor = useFilm(store)
  const { entities } = editor.film
  const { takes, designs } = useMemo(() => voiceRecordings(editor.doc.nodes), [editor.doc.nodes])
  const [name, identify] = useState('')
  const [pending, saving] = useState(false)
  const [error, fail] = useState('')
  const [saved, notify] = useState('')
  const [scope] = useState(() => start ?? { visit: store.operation(), cuts: store.cuts })
  const ready = useStore(store, (s) => scope.visit.here() && s.online && store.cuts === scope.cuts && holds(s, 'edit'))
  const role = name.trim()
  const voices = entities.filter((e) => e.kind === 'voice')
  const voice = voices.find((e) => e.name === role)
  const character = entities.find((e) => e.kind === 'character' && e.name === role)
  const notes = character && currentRevision(character).notes
  const versions = voices.flatMap((entity) =>
    entity.revisions.flatMap((revision, i) => (revision.notes.trim() ? [{ entity, revision, number: i + 1 }] : [])),
  )
  const choose = (line: Line) => {
    const design = voiceForLine(line, editor, spec.language)
    identify(line.speaker ?? '')
    set(design?.description ? design : spec, [], line.text)
  }
  const save = async () => {
    if (!ready || !role || !spec.description.trim() || pending) return
    saving(true)
    fail('')
    notify('')
    try {
      const accepted = await editor.change((film) => {
        const current = film.entities.filter((e) => e.kind === 'voice' && e.name === role)
        if (current.length > 1) throw new Error('有多个同名声音设定，请换一个名称')
        if (!scope.visit.here() || store.cuts !== scope.cuts || !equal(current[0], voice))
          throw new Error('项目或声音设定已更改，请重新选择')
        const base = voice ?? newSetting(randomId(), 'voice', role, randomId(), Date.now())
        const design = revised(base, { notes: spec.description.trim(), variant: languages[spec.language] }, voice ? randomId() : undefined)
        return { ...film, entities: voice ? film.entities.map((e) => (e.id === voice.id ? design : e)) : [...film.entities, design] }
      })
      if (!accepted || !(await editor.flush())) throw new Error('声音设定未保存，请检查项目连接与编辑权限')
      if (scope.visit.here()) notify(`已保存「${role}」的声音设定`)
    } catch (reason) {
      fail(wordsOf(reason, '未能保存声音设定').message)
    } finally {
      saving(false)
    }
  }
  return (
    <div className="speech-desk">
      <section className="speech-stack" aria-label="配音设计">
        <div className="speech-row">
          <SpeechLanguage spec={spec} choose={(language) => language !== 'yue' && set({ ...spec, language })} />
          <DialoguePicker editor={editor} pick={choose} />
        </div>
        <label className="speech-script">
          配音台词 · {prompt.length} / 1500
          <textarea
            aria-label="配音台词"
            required
            rows={4}
            maxLength={1500}
            value={prompt}
            placeholder="只写要说的话"
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
        <div className="speech-row">
          <select
            aria-label="声音模板"
            value=""
            onChange={(e) => {
              const [type, value] = e.target.value.split(':')
              const index = Number(value)
              if (type === 'role') {
                const { entity, revision } = versions[index]!
                identify(entity.name)
                set(designFor(entity, spec.language, revision.id))
              } else if (type === 'card') set(designs[index]!.spec)
              else set({ ...spec, description: templates[index]![1] })
            }}
          >
            <option value="" disabled>
              选用声音模板
            </option>
            {versions.map(({ entity, revision, number }, i) => (
              <option key={revision.id} value={`role:${i}`}>
                {entity.name} · 版本 {number}
                {revision.id === entity.current ? '（当前）' : ''}
              </option>
            ))}
            {designs.map(({ label, spec }, i) => (
              <option key={i} value={`card:${i}`}>
                卡片 · {label} · {spec.description.slice(0, 18)}
              </option>
            ))}
            {templates.map(([label], i) => (
              <option key={label} value={`preset:${i}`}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="角色设定"
            value=""
            onChange={(e) => {
              const entity = entities.find(({ id }) => id === e.target.value)
              if (!entity) return
              identify(entity.name)
              const match = voices.find((voice) => voice.name === entity.name)
              if (match && currentRevision(match).notes) set(designFor(match, spec.language))
            }}
            hidden={!entities.some((e) => e.kind === 'character')}
          >
            <option value="" disabled>
              从角色设定选择
            </option>
            {entities
              .filter((e) => e.kind === 'character')
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
          </select>
        </div>
        {notes && (
          <details>
            <summary>{role} · 角色说明</summary>
            <p>{notes}</p>
            <button className="link" type="button" onClick={() => set({ ...spec, description: notes })}>
              带入角色说明
            </button>
          </details>
        )}
        <label className="speech-script">
          声音描述 · {spec.description.length} / 1000
          <textarea
            aria-label="声音描述"
            required
            rows={4}
            maxLength={1000}
            value={spec.description}
            placeholder="描述音色、语速和情绪，例如：温和的中低音，语速偏慢"
            onChange={(e) => set({ ...spec, description: e.target.value })}
          />
        </label>
        <small>只复用描述，不克隆声音。每次生成的音色可能不同。</small>
        <div className="speech-row">
          <input
            aria-label="声音设定名称"
            placeholder="角色或模板名称"
            value={name}
            maxLength={128}
            onChange={(e) => identify(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={
              !ready ||
              pending ||
              !role ||
              role.length > 128 ||
              !spec.description.trim() ||
              spec.description.length > 1000 ||
              (voice && equal(spec, designFor(voice, spec.language)))
            }
            onClick={() => void save()}
          >
            {pending ? '正在保存…' : voice ? '保存声音新版本' : '保存声音设定'}
          </button>
        </div>
        {error && <small role="alert">{error}</small>}
        {saved && <small role="status">{saved}</small>}
      </section>
      {takes.length ? (
        <Auditions takes={takes} editor={editor} props={props} />
      ) : (
        <div className="speech-empty">生成配音后，可在这里试听和比较不同版本。</div>
      )}
    </div>
  )
}
