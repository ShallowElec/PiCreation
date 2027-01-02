/** What is said where a model reads no Chinese: that it does not, the way to have 小派 put it in English, and that English. */
import { readImage, takes, type Recipe } from '@picreation/kernel/shared/image'
import { MAX_TRANSLATED } from '@picreation/kernel/shared/calls/agent'
import { hasChinese, readsNoChinese, sentRecipe, unreadWords, type EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import { worded } from '@picreation/kernel/shared/reason'
import { useEffect, useRef, useState } from 'react'
import * as act from '../actions'
import {
  cardPrompt,
  keepEnglish,
  pendingTranslation,
  previewRecipe,
  stopTranslation,
  translate,
  type PromptKey,
} from '../actions/translation'
import { providerInUse } from '../chrome/settings/Agent'
import { holds, useStore, type Store } from '../store'
import { Chip } from '../ui/labels'
import { FullWords } from './cardControls/Prompt'
import './englishPrompt.css'

/** The model 小派 would ask, as settings have it; `ready` once it can be. */
export function usePiaModel(store: Store) {
  const prefs = useStore(store, (s) => s.preferences.agent)
  const agent = useStore(store, (s) => s.agent)
  const provider = providerInUse(agent?.providers ?? [], prefs)
  const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
  return { provider, model, ready: !!provider?.loggedIn && !provider.refused && !!model }
}

type Put = (english: EnglishWords[]) => void

/** Only the notices subscribe to typing, not the whole canvas or every card it draws. */
export function CardEnglish({ store, ids }: { store: Store; ids: string | readonly string[] }) {
  const doc = useStore(store, (s) => s.doc)
  const promptDraft = useStore(store, (s) => s.promptDraft)
  const cards = (typeof ids === 'string' ? [ids] : ids).flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    if (!recipe || recipe.creation?.studio) return []
    return [{ id, key: cardPrompt(id), runs: previewRecipe({ doc, promptDraft }, id, recipe) }]
  })
  if (typeof ids === 'string') return cards[0] && <EnglishPrompt store={store} target={ids} runs={cards[0].runs} />
  return <ChineseUnread store={store} items={cards} put={(words) => keepEnglish(store, cards, words)} />
}

/** `unreadBy` names an offered model before installation puts it in the catalog. */
export function ChineseUnread({
  store,
  items,
  unreadBy,
  put,
}: {
  store: Store
  items: readonly { key: PromptKey; runs: Recipe }[]
  unreadBy?: string | undefined
  put: Put
}) {
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const pending = useStore(store, (s) =>
    s.translating.size
      ? pendingTranslation(
          s,
          items.map(({ key }) => key),
        )
      : undefined,
  )
  if (!mayEdit) return null
  const unread = items.flatMap(({ key, runs }) => {
    const model = backend.models.find((m) => m.id === runs.model)
    if (!model && unreadBy) {
      const { prompt, negative } = sentRecipe(runs)
      const words = [prompt, negative].filter(hasChinese)
      return words.length ? [{ key, name: unreadBy, words }] : []
    }
    if (!model || !readsNoChinese(model)) return []
    const words = unreadWords(runs, model, takes(backend, runs))
    return words.length ? [{ key, name: model.name, words }] : []
  })
  if (!unread.length && !pending) return null
  const names = [...new Set(unread.map(({ name }) => name))]
  const texts = [...new Set(unread.flatMap(({ words }) => words))]
  const who = names.length === 1 ? names[0]! : `${names.length} 个模型`
  return (
    <div className="chinese-unread">
      {names.length > 0 && <span role="status">{who} 看不懂中文提示词</span>}
      <Translate store={store} texts={texts} targets={unread.map(({ key }) => key)} put={put} busy={pending} />
    </div>
  )
}

function Translate({
  store,
  texts,
  targets,
  put,
  busy,
}: {
  store: Store
  texts: string[]
  targets: PromptKey[]
  put: Put
  busy: ReturnType<typeof pendingTranslation>
}) {
  const { provider, model, ready } = usePiaModel(store)
  const [problem, setProblem] = useState('')
  const target = targets[0]
  const showing = useRef<PromptKey | undefined>(target)
  useEffect(() => {
    showing.current = target
    setProblem('')
    return () => void (showing.current = undefined)
  }, [target])
  const send = () => {
    if (!provider || !model || !ready) return
    setProblem('')
    void translate(store, targets, { provider: provider.id, model, texts }, put).catch((error: unknown) => {
      if (showing.current === target) setProblem(worded(error).message)
      else act.failed(error)
    })
  }
  const tooLong = texts.reduce((n, text) => n + text.length, 0) > MAX_TRANSLATED
  return (
    <>
      {busy ? (
        <>
          <span role="status">小派正在翻译</span>
          <button type="button" className="link" onClick={() => stopTranslation(store, busy)}>
            停止
          </button>
        </>
      ) : !ready ? (
        <button
          type="button"
          className="link"
          onClick={() => store.set({ place: { place: 'settings', section: 'agent', from: store.state.place } })}
        >
          登录小派后翻译
        </button>
      ) : tooLong ? (
        <span>提示词太长，请分几次选中翻译</span>
      ) : (
        <>
          <button type="button" className="ui-chip ui-accent" onClick={send}>
            {texts.length > 1 ? `翻译成英文（${texts.length} 段）` : '翻译成英文'}
          </button>
          <Chip tip="提示词会发给这个模型">
            {provider?.name} {model}
          </Chip>
          {provider?.billing === 'metered' && <Chip tone="warn">可能产生费用</Chip>}
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
    </>
  )
}

/** The English that `runs`, a recipe as it runs, sends in place of its own words, and the way back to those. */
function EnglishSent({ runs, drop }: { runs: Recipe; drop: (() => void) | undefined }) {
  if (!runs.english?.length) return null
  const sent = sentRecipe(runs)
  const isOther = [sent.prompt !== runs.prompt, sent.negative !== runs.negative]
  if (!isOther.includes(true)) return null
  return (
    <div className="english-sent">
      {isOther[0] && <FullWords label="发送的英文" text={sent.prompt} />}
      {isOther[1] && <FullWords label="发送的英文反向提示词" text={sent.negative} />}
      {drop && (
        <button type="button" className="link" onClick={drop}>
          改用原文
        </button>
      )}
    </div>
  )
}

/** Both of these for one picture, including before it is a card. */
export function EnglishPrompt({
  store,
  runs,
  target,
  unreadBy,
}: {
  store: Store
  runs: Recipe
  /** A card id, or the owner of a recipe that is not a card yet. */
  target: string | { key: PromptKey; put: Put; drop(): void }
  unreadBy?: string | undefined
}) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const waiting = useStore(store, (s) =>
    typeof target === 'string' && s.awaitingStart?.picture === target ? s.awaitingStart.unreadBy : undefined,
  )
  const { key, put, drop } =
    typeof target === 'string'
      ? {
          key: cardPrompt(target),
          put: (words: EnglishWords[]) => keepEnglish(store, [{ id: target, runs }], words),
          drop: () => act.setRecipe(store, target, { english: [] }),
        }
      : target
  return (
    <>
      <ChineseUnread store={store} items={[{ key, runs }]} unreadBy={unreadBy ?? waiting} put={put} />
      <EnglishSent runs={runs} drop={mayEdit ? drop : undefined} />
    </>
  )
}
