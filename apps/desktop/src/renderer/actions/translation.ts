/** A translation belongs to what will run, not to the notice that asked for it. */
import type { TranslateRequest } from '@picreation/kernel/shared/calls/agent'
import { promptOf, promptSource, readImage, runRecipe, settingsFor, takes, type Recipe } from '@picreation/kernel/shared/image'
import { readsNoChinese, unreadWords, withEnglish, type EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import { withSettings } from '@picreation/kernel/shared/shotWords'
import { composePrompt } from '@picreation/kernel/shared/text'
import { api, randomId } from '../bridge'
import { holds, type State, type Store } from '../store'
import { toast } from '../toast'
import { failed, setRecipes } from './commands'
import type { Draft } from './image'

/** A draft keeps its own position object through edits, even when another draft is begun at the same coordinates. */
export type PromptKey = string | Draft['at']
export const cardPrompt = (id: string) => `card:${id}`
export const draftKey = (draft: Draft): PromptKey => (draft.fromStart ? 'start' : draft.at)

export interface Translation {
  id: string
  /** A click away can make a draft into a card before the answer comes. */
  answer: Promise<EnglishWords[] | undefined>
  finish(words?: EnglishWords[]): void
}

export const pendingTranslation = ({ translating }: State, keys: readonly PromptKey[]): Translation | undefined => {
  if (translating.size) {
    for (const key of keys) {
      const pending = translating.get(key)
      if (pending) return pending
    }
  }
  return undefined
}

/** Only an explicit request in flight holds a press. Never submit later at a price the person did not see. */
export function translating(store: Store, keys: readonly PromptKey[]): boolean {
  if (!pendingTranslation(store.state, keys)) return false
  toast('小派正在翻译，请在翻译完成后再生成')
  return true
}

export function stopTranslation(store: Store, job: Translation): void {
  job.finish()
  void api.agentTranslateAbort(job.id).catch(failed)
}

export async function translate(
  store: Store,
  keys: readonly PromptKey[],
  request: Omit<TranslateRequest, 'id'>,
  put: (words: EnglishWords[]) => void,
): Promise<void> {
  if (pendingTranslation(store.state, keys) || !holds(store.state, 'edit')) return
  const { current } = store.operation()
  const id = randomId()
  const { promise, resolve } = Promise.withResolvers<EnglishWords[] | undefined>()
  const active = () => current() && store.state.translating.get(keys[0]!) === job
  const job: Translation = {
    id,
    answer: promise,
    finish(words) {
      resolve(words)
      if (!active()) return
      // A draft whose creation reply was lost may have gained a card while waiting.
      store.set({ translating: new Map([...store.state.translating].filter(([, pending]) => pending !== job)) })
    },
  }
  const translating = new Map(store.state.translating)
  for (const key of keys) translating.set(key, job)
  store.set({ translating })
  let words: EnglishWords[] | undefined
  try {
    const answer = await api.agentTranslate({ id, ...request })
    if (!active()) return
    words = request.texts.map((of, i) => ({ of, text: answer[i]! }))
    put(words)
  } catch (error) {
    if (active()) throw error
  } finally {
    job.finish(words)
  }
}

/** Apply only words still missing from the same model and prompt, without overwriting edits made while waiting. */
export function translated(store: Store, own: Recipe, runs: Recipe, before: Recipe, words: readonly EnglishWords[]): Recipe {
  const { backend } = store.state
  const model = backend.models.find((m) => m.id === runs.model)
  if (before.model && before.model !== runs.model) return own
  if (model && !readsNoChinese(model)) return own
  const needed = model ? unreadWords(runs, model, takes(backend, runs)) : [runs.prompt, runs.negative]
  const matching = words.filter(
    ({ of }) => needed.includes(of) && ((of === before.prompt && of === runs.prompt) || (of === before.negative && of === runs.negative)),
  )
  return matching.length ? withEnglish(own, runs, matching) : own
}

/** The run preview includes the focused field, even before Enter commits and submits it in the same event. */
export function previewRecipe({ doc, promptDraft }: Pick<State, 'doc' | 'promptDraft'>, id: string, recipe: Recipe): Recipe {
  if (!promptDraft) return runRecipe(doc, id, recipe)
  if (promptDraft.id === id) {
    const field = promptDraft.negative ? 'negative' : 'prompt'
    return runRecipe(doc, id, { ...recipe, [field]: promptDraft.text })
  }
  const runs = runRecipe(doc, id, recipe)
  const source = !promptDraft.negative && promptSource(doc, id)
  if (!source || source.edge.from.node !== promptDraft.id) return runs
  const joined = composePrompt(promptOf(doc, id, recipe).text, promptDraft.text, source.mode)
  return { ...runs, prompt: withSettings(joined, settingsFor(doc, id, recipe)) }
}

/** One undo step, including when a batch spans cards that are no longer selected. */
export function keepEnglish(store: Store, cards: readonly { id: string; runs: Recipe }[], words: readonly EnglishWords[]): void {
  if (!holds(store.state, 'edit')) return
  const { doc } = store.state
  const changes = cards.flatMap(({ id, runs }) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    if (!recipe || (recipe.creation?.studio && !runs.creation?.studio)) return []
    if (!store.state.backend.models.some((model) => model.id === recipe.model) && store.state.awaitingStart?.picture !== id) return []
    const now = runRecipe(doc, id, recipe)
    if (store.state.promptDraft) {
      const preview = previewRecipe(store.state, id, recipe)
      if (preview.prompt !== now.prompt || preview.negative !== now.negative) return []
    }
    const next = translated(store, recipe, now, runs, words)
    return next === recipe ? [] : [{ id, recipe: next }]
  })
  if (changes.length) setRecipes(store, changes)
}

/** A newly installed engine may be the first to say which languages it reads. Leave that choice to the person. */
export function reviewStart(store: Store, runs: Recipe): boolean {
  const { backend } = store.state
  const model = backend.models.find((m) => m.id === runs.model)
  if (!model || !unreadWords(runs, model, takes(backend, runs)).length) return false
  toast(`${model.name} 看不懂中文提示词，请翻译或点「生成」使用原文`)
  return true
}
