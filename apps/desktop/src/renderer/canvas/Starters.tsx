/**
 * The empty canvas. On a page that may only look, one line that it is empty; on one that can make pictures, one
 * question, what the first is to show. Where something can make it, the field has a new picture's own controls and 生成
 * under it; where nothing can, the ways to start (StartWays). Under it are the other beginnings of a project: a script,
 * shots, files, or the sample to look at. Presses beside it reach the canvas, so a double-click there still makes a
 * picture.
 */
import { draftSampling, fitChange, takes, type Recipe } from '@picreation/kernel/shared/image'
import { useEffect, useRef, useState, type RefObject } from 'react'
import * as act from '../actions'
import { translated } from '../actions/translation'
import { StartWays, type StartAsk } from '../firstRun/paths'
import { useOpenSample, useSample } from '../firstRun/sample'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { DraftGo, RecipeChips } from './CardControls'
import { EnglishPrompt } from './EnglishPrompt'
import { Text } from './controls'
import { useNewPicture } from './hooks/useNewPicture'
import { revealRunPrice, type SaidCost } from './prices'
import { incoming } from './incoming'

/** What the canvas does with what is asked for here. */
export interface Starting {
  /** Whether something can make a picture (`useAble`); undefined until it is known, when nothing shows yet. */
  able: boolean | undefined
  /** The canvas has held nothing since it opened: the field takes the keys at once. */
  fresh: boolean
  /** Takes what 生成 does while it shows, for Ctrl+Enter with the keys elsewhere. */
  runKey: RefObject<(() => void) | null>
  /** Makes the first picture with `recipe`, and runs it at the `cost` its button shows, none while it shows none. */
  make(recipe: Recipe, cost: SaidCost | undefined): void
  /** Puts a new picture with the words so far on the canvas, which waits on the start asked for and then runs. */
  wait(recipe: Recipe, ask: StartAsk): void
  script(): void
  board(): void
  /** Asks for pictures and videos of this computer to put on the canvas. */
  add(): void
  /** Brings in what was pasted, as with the keys on the canvas. */
  paste(e: ClipboardEvent): void
}

export function Starters({ store, ...starting }: { store: Store } & Starting) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const { able } = starting
  // A page that may only look has nothing to start; it says the canvas is empty, not broken.
  if (!mayEdit)
    return (
      <div className="starters" role="status">
        <p className="starters-empty">画布上还没有内容</p>
      </div>
    )
  return able === undefined ? null : <Start store={store} {...starting} able={able} />
}

function Start({ store, able, fresh, runKey, make, wait, script, board, add, paste }: { store: Store } & Starting & { able: boolean }) {
  const backend = useStore(store, (s) => s.backend)
  const here = useStore(store, (s) => s.place.place === 'canvas')
  // The sample board opens as a project of one's own, which an editor of someone else's projects may not make.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const sample = useSample(mayOwn && !able)
  const opener = useOpenSample(store)
  const start = useStore(store, (s) => s.start)
  const [given] = useState(() => act.newRecipe(store))
  const recipe = start.recipe ?? given
  const change = (update: (recipe: Recipe) => Recipe, picks = false) => {
    const { recipe = given, picked, offer } = store.state.start
    store.set({ start: { recipe: draftSampling(recipe, update(recipe), backend), picked: picked || picks, offer } })
  }
  /** The white one of the ways to start, which Enter in the field leads to. */
  const lead = useRef<HTMLButtonElement>(null)
  const write = (prompt: string) => change((r) => ({ ...r, prompt }))
  const prompted = !able || takes(backend, recipe).prompt
  const notice = (unreadBy?: string) => (
    <EnglishPrompt
      store={store}
      runs={recipe}
      unreadBy={unreadBy}
      target={{
        key: 'start',
        put: (words) => change((now) => translated(store, now, now, recipe, words)),
        drop: () => change((now) => ({ ...now, english: [] })),
      }}
    />
  )
  // The ways to start say what is missing, which the 引擎与平台 icon then does not repeat with its mark.
  useEffect(() => {
    if (able) return
    store.set({ firstRun: true })
    return () => store.set({ firstRun: false })
  }, [store, able])
  const shots = (
    <button className="start-picture" aria-label="做分镜" onClick={board}>
      <span className="start-shots" aria-hidden="true">
        <i />
        <i />
      </span>
      <span className="start-word">
        <icon.Shots />
        做分镜
      </span>
    </button>
  )
  return (
    <div className="starters" role="region" aria-label="开始">
      <div className="start-heading">
        <h2>描述你想要的画面</h2>
        <button type="button" className="btn" aria-haspopup="dialog" onClick={() => store.set({ studio: { id: null } })}>
          <icon.Headphones />
          声音设计
        </button>
      </div>
      <div className="start-ask">
        {prompted ? (
          <div
            onPaste={(e) => {
              // Words go in the field, a page's too that come with its pictures; anything else is the canvas's.
              const data = e.clipboardData
              const what = incoming([...data.files], (type) => data.getData(type))
              if (!what || what.kind === 'text' || (what.kind === 'pictures' && data.getData('text/plain').trim())) return
              paste(e.nativeEvent)
            }}
          >
            <Text
              className="start-words"
              name="提示词"
              value={recipe.prompt}
              placeholder="黄昏的防波堤，穿橘色雨衣的女人背对镜头，远处有一座灯塔"
              focus={here && fresh && (able ? 'able' : 'unable')}
              onCommit={write}
              onDraft={write}
              onSubmit={() => (able ? runKey.current?.() : lead.current?.focus())}
              deferSubmit={() => able && revealRunPrice(store, 'draft')}
              // The keys are the canvas's again.
              onEscape={() => document.activeElement instanceof HTMLElement && document.activeElement.blur()}
            />
          </div>
        ) : (
          <p className="start-words">当前工作流不接收提示词</p>
        )}
        {able && notice()}
        {able ? (
          <Settings
            store={store}
            recipe={recipe}
            picked={start.picked}
            change={change}
            wordless={prompted && !recipe.prompt.trim()}
            make={make}
            runKey={runKey}
          />
        ) : (
          <StartWays store={store} lead={lead} notice={notice} started={(ask) => wait(recipe, ask)} />
        )}
      </div>
      <div className="start-pictures">
        <button className="start-picture" aria-label="写剧本" onClick={script}>
          <span className="start-script" aria-hidden="true">
            <b>海边灯塔 夜</b>
            <span>海浪拍打礁石，灯塔的光扫过海面。</span>
            <span>
              <i>守塔人</i>今晚有船要来。
            </span>
          </span>
          <span className="start-word">
            <icon.Text />
            写剧本
          </span>
        </button>
        {able && shots}
        <button className="start-picture" aria-label="导入图片、视频或音频" onClick={add}>
          <span className="start-files" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="start-word">
            <icon.Import />
            导入图片、视频或音频
          </span>
        </button>
        {/* Before anything can be made the sample shows what the app does; its place stays empty until it is known to be there. */}
        {sample && (
          <button className="start-picture sample" aria-label="打开示例" disabled={opener.opening} onClick={opener.open}>
            <span className="start-word">
              <icon.Sheet />
              打开示例
            </span>
          </button>
        )}
        {!able && sample === false && shots}
      </div>
    </div>
  )
}

/**
 * The first picture's model, where it runs, its shape and quality, what it takes and 生成, which is dimmed while its
 * model waits for words (`wordless`).
 */
function Settings({
  store,
  recipe,
  picked,
  change,
  wordless,
  make,
  runKey,
}: {
  store: Store
  recipe: Recipe
  picked: boolean | undefined
  /** `picks` says that the change is the person picking its model. */
  change(update: (recipe: Recipe) => Recipe, picks?: boolean): void
  wordless: boolean
} & Pick<Starting, 'make' | 'runKey'>) {
  const backend = useStore(store, (s) => s.backend)
  const { blocked, issue, choosing, menu, go, cost } = useNewPicture({
    store,
    target: 'start',
    recipe,
    picked,
    inputs: [],
    change,
    create: (cost) => !wordless && make(recipe, cost),
    runKey,
  })
  const edit: act.RecipeEdit = {
    set: (patch) => change((r) => ({ ...r, ...patch }), patch.model !== undefined && patch.model !== recipe.model),
    roles: () => [],
    inputs: () => [],
  }
  return (
    <div className="card2d-row start-row">
      <RecipeChips store={store} edit={edit} recipe={recipe} choosing={choosing} />
      <DraftGo
        store={store}
        recipe={recipe}
        cost={cost}
        blocked={blocked}
        issue={issue}
        apart
        wordless={wordless && !blocked && !issue}
        go={go}
        menu={menu}
        put={(model) => edit.set(fitChange(recipe, { model }, backend))}
      />
    </div>
  )
}
