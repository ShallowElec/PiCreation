import { promptOf, type Recipe } from '@picreation/kernel/shared/image'
import { withSettings, type Described } from '@picreation/kernel/shared/shotWords'
import { composePrompt, readText, replacesOwn, type TextMode } from '@picreation/kernel/shared/text'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as act from '../../actions'
import { ChevronDown, Copy, Text as TextGlyph, Undo, Unlink } from '../../icons'
import { useStore, type State, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip, Text } from '../controls'
import { JoinItems } from '../EdgeChip'
import { revealRunPrice } from '../prices'
import { joinName, templateJoin } from '../wires'

/** Leaving one field must not clear the preview of the next, even on the same card. */
export function useWordDraft(store: Store, id: string, text: string, negative = false) {
  const editing = useRef<State['promptDraft']>(null)
  const clear = useCallback(() => {
    if (editing.current && editing.current === store.state.promptDraft) store.set({ promptDraft: null })
    editing.current = null
  }, [store])
  useEffect(() => clear, [clear, id, text])
  const preview = (next: string) => {
    if (next === text) return clear()
    editing.current = { id, text: next, ...(negative && { negative: true as const }) }
    store.set({ promptDraft: editing.current })
  }
  return { preview, clear }
}

/**
 * The prompt of the one picture selected, to edit: Enter makes it, Shift+Enter breaks the line, Esc leaves the field
 * and, on the card, closes it.
 * With `asked`, the inspector's, it takes the keys as a run with no prompt asks (`writePrompt`). With `line`, the card's,
 * it expands in place. A card that follows its shot shows the shot's words (`promptOf`), which a change makes its own;
 * left blank, or by 恢复为分镜文字, it follows them again.
 */
export function PromptField({
  store,
  id,
  recipe,
  run,
  asked,
  line,
}: {
  store: Store
  id: string
  recipe: Recipe
  run?: () => void
  asked?: boolean
  line?: boolean
}) {
  const asking = useStore(store, (s) => !!asked && s.writePrompt === id)
  useEffect(() => {
    if (asking) store.set({ writePrompt: null })
  }, [asking, store])
  const text = useStore(store, (s) => promptOf(s.doc, id, recipe).text)
  const shot = useStore(store, (s) => promptOf(s.doc, id, { ...recipe, prompt: '' }).text)
  /** What the field showed as the person began to write, and the picture's own prompt then: none while it follows its shot. */
  const began = useRef<{ text: string; prompt: string }>(undefined)
  const { preview, clear } = useWordDraft(store, id, text)
  const change = (written: string, was: string) => {
    if (began.current?.text !== was) began.current = { text: was, prompt: recipe.prompt }
    preview(written.trim() ? written : shot)
  }
  const commit = (prompt: string) => {
    act.setRecipe(store, id, { prompt }, { prompt: began.current?.prompt ?? recipe.prompt })
    began.current = undefined
    clear()
  }
  // A textarea scrolls its own padding, so a field that shows a set number of lines takes its padding from this wrapper
  // instead, which leaves no part of the next line showing under the last.
  return (
    <div className={`prompt-field${line ? ' one-line' : ''}`}>
      <Text
        className="card2d-field"
        value={text}
        focus={asking}
        placeholder="描述你想要的画面，回车生成"
        onCommit={commit}
        onDraft={change}
        onSubmit={() => run?.()}
        deferSubmit={() => !!run && revealRunPrice(store, 'picture')}
        onEscape={() => {
          ;(document.activeElement as HTMLElement | null)?.blur()
          if (line) store.set({ openCard: null })
        }}
      />
      {shot && text !== shot && (
        <button
          type="button"
          className="prompt-restore"
          aria-label="恢复为分镜文字"
          data-tip={line ? '恢复为分镜文字' : undefined}
          onClick={() => act.setRecipe(store, id, { prompt: '' })}
        >
          <Undo />
          {!line && '恢复为分镜文字'}
        </button>
      )}
    </div>
  )
}

/**
 * The prompt of a picture that text `from` feeds by `mode`, as the picture stores it: its own prompt `prompt`, shown as
 * `own`, and the text as a chip with its name, its words in the tip, where they go, after it or else before it; or, when
 * they leave its own out (`replacesOwn`), the chip and the words. Words that name `OWN_PROMPT` take its own inside them
 * however the line joins, so their chip comes first, marked {}, with the prompt they make in its tip. With `unlink`, the
 * chip starts with the way to take the line away, which leaves the picture its own prompt alone: never at the end of the
 * line, where a busy card's stop button comes. A selected card, draft and inspector show the same joined words.
 * An incompatible input stays visible for removal but must never look like part of the outgoing prompt. What its `settings`
 * look like, which goes out with it, is in the joined words.
 */
export function PromptWith({
  store,
  target,
  onMode,
  from,
  mode,
  prompt,
  settings,
  own,
  unlink,
  stacked,
  invalid,
}: {
  store: Store
  target?: string
  onMode?: (mode: TextMode) => void
  from: string
  mode: TextMode | undefined
  prompt: string
  settings: readonly Described[]
  own: ReactNode
  unlink?: () => void
  stacked?: boolean
  invalid?: string | undefined
}) {
  const node = useStore(store, (s) => s.doc.nodes[from])
  const text = useMemo(() => readText(node), [node])
  const [fullOpen, setFullOpen] = useState(true)
  useEffect(() => setFullOpen(true), [target, from, mode])
  const draft = useStore(store, ({ promptDraft: d }) => (d && !d.negative && (d.id === target || d.id === from) ? d : null))
  const words = draft?.id === from ? draft.text : (text?.text ?? '')
  const composed = withSettings(composePrompt(draft && draft.id === target ? draft.text : prompt, words, mode), settings)
  const wraps = templateJoin(mode, words)
  const replaced = replacesOwn(words, mode)
  const tip = wraps ? composed : words
  const chip = (
    <span className={`prompt-snippet${invalid ? ' invalid' : ''}`}>
      {unlink ? (
        <button className="prompt-unlink" aria-label="断开" data-tip="断开" onClick={unlink}>
          <Unlink />
        </button>
      ) : (
        <TextGlyph />
      )}
      <span className="prompt-snippet-name" data-tip={invalid ?? (tip || undefined)} aria-description={invalid ?? (tip || undefined)}>
        {text?.name}
      </span>
      {!target && !invalid && wraps && (
        <span className="prompt-snippet-wraps" aria-hidden>
          {'{}'}
        </span>
      )}
    </span>
  )
  if (invalid) {
    return (
      <span className={`prompt-with invalid${stacked ? ' stacked' : ''}`}>
        {chip}
        <span className="prompt-invalid">{invalid}</span>
      </span>
    )
  }
  return (
    <div className={`prompt-with-box${stacked ? ' stacked' : ''}`}>
      <span className={`prompt-with${stacked ? ' stacked' : ''}`}>
        {(mode !== 'after' || wraps) && chip}
        {replaced ? (
          target && fullOpen ? (
            prompt.trim() && <span className="prompt-words">原提示词已保留</span>
          ) : (
            <span className={`prompt-words${words.trim() ? '' : ' none'}`}>{words.trim() || '无提示词'}</span>
          )
        ) : (
          own
        )}
        {mode === 'after' && !wraps && chip}
      </span>
      {target && (
        <div className="prompt-summary">
          <button
            type="button"
            className="prompt-full-toggle"
            aria-label="完整提示词"
            aria-expanded={fullOpen}
            data-tip={fullOpen ? '收起完整提示词' : '查看完整提示词'}
            onClick={() => setFullOpen((v) => !v)}
          >
            完整提示词
            <ChevronDown />
          </button>
          {wraps ? (
            <span className="prompt-mode">{wraps}</span>
          ) : onMode ? (
            <Chip
              label={joinName[mode ?? 'replace']}
              menuClass="edge-menu"
              title={replaced ? '原提示词已保留，断开后恢复' : '更改拼接方式'}
            >
              {(close) => <JoinItems mode={mode} pick={onMode} close={close} />}
            </Chip>
          ) : (
            <span className="prompt-mode">{joinName[mode ?? 'replace']}</span>
          )}
          {!!composed.trim() && (
            <button
              type="button"
              className="prompt-copy"
              aria-label="复制完整提示词"
              data-tip="复制完整提示词"
              onClick={() => void navigator.clipboard.writeText(composed).then(() => toast('已复制完整提示词'), act.failed)}
            >
              <Copy />
            </button>
          )}
        </div>
      )}
      {target && fullOpen && (
        <div className="prompt-full-preview" role="region" aria-label="完整提示词" tabIndex={0}>
          {composed.trim() ? composed : '无提示词'}
        </div>
      )}
    </div>
  )
}

/** Words that go out as the person did not write them, as what the settings add is in them; read-only. */
export const FullWords = ({ label, text }: { label: string; text: string }) => (
  <div className="prompt-with-box stacked">
    <div className="prompt-summary">
      <span className="prompt-mode">{label}</span>
    </div>
    <div className="prompt-full-preview" role="region" aria-label={label} tabIndex={0}>
      {text}
    </div>
  </div>
)
