/** What is said where a model reads no Chinese: that it does not, the way to have 小派 put it in English, and that English. */
import { useEffect, useRef, useState } from 'react'
import { runRecipe, readImage, takes, type Recipe } from '@picreation/kernel/shared/image'
import { MAX_TRANSLATED } from '@picreation/kernel/shared/calls/agent'
import { readsNoChinese, sentRecipe, unreadWords, withEnglish, type EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import { worded } from '@picreation/kernel/shared/reason'
import * as act from '../actions'
import { api, randomId } from '../bridge'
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

/**
 * That the models of `runs`, recipes as they run, cannot read their Chinese, with the button that has all of it put in
 * English at once, and who does that; nothing where they can, or it is done. `put` keeps the English. Never in the way of
 * a run, which sends the words as they are.
 */
export function ChineseUnread({ store, runs, put }: { store: Store; runs: readonly Recipe[]; put(english: EnglishWords[]): void }) {
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const unread = runs.flatMap((recipe) => {
    const of = backend.models.find((m) => m.id === recipe.model)
    const words = unreadWords(recipe, of, takes(backend, recipe))
    return of && words.length ? [{ name: of.name, words }] : []
  })
  if (!mayEdit || !unread.length) return null
  const names = [...new Set(unread.map(({ name }) => name))]
  const texts = [...new Set(unread.flatMap(({ words }) => words))]
  return <Translate store={store} who={names.length === 1 ? names[0]! : `${names.length} 个模型`} texts={texts} put={put} />
}

/** Says that `who` cannot read `texts`, and has them put in English. */
function Translate({ store, who, texts, put }: { store: Store; who: string; texts: string[]; put(english: EnglishWords[]): void }) {
  const { provider, model, ready } = usePiaModel(store)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const pending = useRef<string>(undefined)
  const stop = () => {
    const id = pending.current
    pending.current = undefined
    if (id) void api.agentTranslateAbort(id).catch(act.failed)
  }
  useEffect(() => stop, [])

  const send = async () => {
    if (pending.current || !provider || !model) return
    const id = randomId()
    pending.current = id
    setBusy(true)
    setProblem('')
    try {
      const english = await api.agentTranslate({ id, provider: provider.id, model, texts })
      if (pending.current === id) put(texts.map((of, i) => ({ of, text: english[i]! })))
    } catch (error) {
      if (pending.current === id) setProblem(worded(error).message)
    } finally {
      // One stopped has given its place to the next already.
      if (pending.current === id) {
        pending.current = undefined
        setBusy(false)
      }
    }
  }
  const tooLong = texts.join('').length > MAX_TRANSLATED
  return (
    <div className="chinese-unread">
      <span role="status">{who} 看不懂中文提示词</span>
      {busy ? (
        <>
          <span>小派正在翻译</span>
          <button
            type="button"
            className="link"
            onClick={() => {
              stop()
              setBusy(false)
            }}
          >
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
          <button type="button" className="ui-chip ui-accent" onClick={() => void send()}>
            {texts.length > 1 ? `翻译成英文（${texts.length} 段）` : '翻译成英文'}
          </button>
          <Chip tip="提示词会发给这个模型">
            {provider?.name} {model}
          </Chip>
          {provider?.billing === 'metered' && <Chip tone="warn">可能产生费用</Chip>}
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
    </div>
  )
}

/** Keeps `english` on those of cards `ids` whose words, as they are now, it is of, as one step to undo. */
export function keepEnglish(store: Store, ids: readonly string[], english: readonly EnglishWords[]): void {
  const { doc } = store.state
  act.setRecipes(
    store,
    ids.flatMap((id) => {
      const recipe = readImage(doc.nodes[id])?.recipe
      const next = recipe && withEnglish(recipe, runRecipe(doc, id, recipe), english)
      return next?.english?.length ? [{ id, recipe: next }] : []
    }),
  )
}

/** The English that `runs`, a recipe as it runs, sends in place of its own words, and the way back to those. */
function EnglishSent({ runs, drop }: { runs: Recipe; drop: (() => void) | undefined }) {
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

/** Both of these for one picture, whose recipe is `own` and runs as `runs`. */
export function EnglishPrompt({ store, own, runs, set }: { store: Store; own: Recipe; runs: Recipe; set(patch: Partial<Recipe>): void }) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const isRead = useStore(store, (s) => !readsNoChinese(s.backend.models.find((m) => m.id === own.model)))
  if (isRead && !own.english?.length) return null
  return (
    <>
      <ChineseUnread store={store} runs={[runs]} put={(english) => set({ english: withEnglish(own, runs, english).english })} />
      <EnglishSent runs={runs} drop={mayEdit ? () => set({ english: [] }) : undefined} />
    </>
  )
}
