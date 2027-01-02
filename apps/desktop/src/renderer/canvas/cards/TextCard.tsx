import type { Presence } from '@picreation/kernel/shared/auth'
import { NOTE, readWords, textBox, TEXT_WORDS } from '@picreation/kernel/shared/text'
import { memo, useEffect, useMemo, useRef } from 'react'
import * as act from '../../actions'
import { AgentMark } from '../../agent/AgentMark'
import { Note as NoteGlyph, Text as TextGlyph } from '../../icons'
import { holds, useStore } from '../../store'
import { useWordDraft } from '../cardControls/Prompt'
import { Text } from '../controls'
import { PulseRing } from '../ImageNode'
import type { Pulse } from '../view'
import { CloseCard, placed, sameProps, SeenTag, TitleRow, type CommonCardProps } from './CardFrame'
import { MakingBadge, NotMadeBand, NotMadeDot, useLate } from './CreationStatus'

/** How much larger a text's words are drawn at `compact`, as its title is (`--t` in canvas2d.css), so they still read. */
const COMPACT_WORDS = 2

/**
 * The card of a text: its words, to write in while it is selected, and the port its line leaves by for the 文本 port of
 * each picture that adds them to its prompt. `feeds` says some picture does. A note's card is the same but for the port:
 * its words feed nothing. One just added is written in before the kernel has made it (`Added`), and says under its box
 * when that takes a while or came to nothing.
 */
export const TextCard = memo(function TextCard({
  store,
  id,
  rect,
  tier,
  titled = true,
  selected,
  feeds,
  dimmed,
  away = false,
  pulse = null,
  seenBy,
}: CommonCardProps & {
  feeds: boolean
  /** A search is open that does not find it: it steps back, as a picture does. */
  dimmed: boolean
  /** It cannot feed the port picking what feeds it, so it steps back. */
  away?: boolean
  /** The flash that says "here", while it has one, as when a new picture waits on it for words. */
  pulse?: Pulse | null
  /** Someone else with the project open who has it selected. */
  seenBy?: Presence | undefined
}) {
  const added = useStore(store, (s) => s.added.find((a) => (a.id ?? a.key) === id))
  const kept = useStore(store, (s) => s.doc.nodes[id])
  const node = added?.node ?? kept
  const waiting = !!added && added.id === undefined
  const late = useLate(waiting)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const renaming = useStore(store, (s) => s.renameNode === id)
  const text = useMemo(() => readWords(node), [node])
  const note = node?.type === NOTE
  const Glyph = note ? NoteGlyph : TextGlyph
  // Near enough to read its words, it is near enough to write them: a text added zoomed out takes what is typed next.
  const near = tier === 'full' || tier === 'compact'
  const chosen = selected || waiting
  // What is typed on it as someone else signs in is kept with it for the one who typed it (`keepStart`).
  const typed = useRef<string>(undefined)
  const words = text?.text
  useEffect(() => {
    if (!waiting) return
    return store.beforeHandover(() => {
      if (typed.current !== undefined) act.writeAdded(store, id, typed.current, words ?? '')
    })
  }, [waiting, store, id, words])
  const writable = near && chosen && mayEdit
  const writing = useStore(store, (s) => s.writeText === id)
  // Its field took the keys as it showed; selected again later, the text is only selected.
  useEffect(() => {
    if (writing && writable) store.set({ writeText: null })
  }, [writing, writable, store])
  // Written in, the card grows with its words before they are sent (`growing`); once the document has them, or the card
  // is gone, it is as tall as the document's words again. A send refused, as when the person may no longer edit, leaves
  // the words as they were, so the field's commit lets go of the height too once the page has caught up, whatever came of
  // it: a draft's height around the old words would stay until they next changed.
  useEffect(
    () => () => {
      if (store.state.growing?.id === id) store.set({ growing: null })
    },
    [words, store, id],
  )
  const { preview, clear } = useWordDraft(store, id, words ?? '')
  if (!text) return null
  const grow = (draft: string) => {
    typed.current = draft
    if (!note && feeds) preview(draft)
    const { h } = textBox(draft)
    const now = store.state.growing
    if (now?.id !== id || now.h !== h) store.set({ growing: { id, h } })
  }
  const scale = tier === 'compact' ? COMPACT_WORDS : 1
  // The whole lines the card holds at the size its words are drawn: its words, written or read, are boxed to them, so a
  // card twice as tall as its lines at `compact` never shows part of one as its field scrolls.
  const lines = Math.max(1, Math.floor((rect.h - TEXT_WORDS.inset) / (TEXT_WORDS.line * scale)))
  const hint = note ? '写下备注' : '写下可复用的提示词'
  return (
    <div
      className={`${waiting ? 'making-card' : 'node'} card2d text${note ? ' note' : ''}${chosen ? ' selected' : ''}${seenBy ? ' seen' : ''}${dimmed ? ' dimmed' : ''}${away ? ' away' : ''}`}
      data-node={id}
      data-tier={tier}
      style={placed(rect, tier, seenBy)}
    >
      {near && (
        <TitleRow icon={<Glyph />} name={text.name} {...(!waiting && { rename: { store, id } })} renaming={renaming} titled={titled}>
          <SeenTag by={seenBy} />
          {added && (late || added.notMade) && <CloseCard close={() => act.dropAdded(store, added.key)} />}
        </TitleRow>
      )}
      <div className="card2d-box" style={{ height: rect.h }}>
        <AgentMark store={store} place={id} />
        {/* Too far to read its words, it shows what it is, as a picture shows its thumbnail. */}
        {tier === 'block' && (
          <span className="card2d-kind" role="img" aria-label={text.name}>
            <Glyph />
          </span>
        )}
        {near && (
          <div className="card2d-words" style={{ height: TEXT_WORDS.inset + lines * TEXT_WORDS.line * scale }}>
            {/* As a picture's prompt, a field only on the card selected; the others are plain text. */}
            {writable ? (
              <Text
                className="card2d-field"
                value={text.text}
                placeholder={hint}
                autoFocus={writing}
                onCommit={(next, was) => {
                  if (added?.node) act.writeAdded(store, added.key, next, was)
                  else {
                    act.setText(store, id, next, was)
                    store.set({ growing: null })
                  }
                  clear()
                }}
                onDraft={grow}
                onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
              />
            ) : (
              // As many lines as the card holds, the last one ending in an ellipsis when there are more; selected, its words
              // scroll instead, as its field does.
              <p
                className={`${text.text.trim() ? '' : 'none'}${selected ? ' scroll' : ''}`}
                style={selected ? undefined : { WebkitLineClamp: lines }}
              >
                {text.text.trim() || hint}
              </p>
            )}
          </div>
        )}
        {/* Too far to draw a line from, as a picture's card at that tier has no port either. */}
        {near && !note && !waiting && (
          <span
            className={`card2d-out text${feeds ? ' fed' : ''}`}
            style={{ top: rect.h / 2 }}
            data-port={id}
            data-tip="拖到图片或视频卡片"
          >
            <TextGlyph />
          </span>
        )}
        {pulse && <PulseRing key={pulse.n} pulse={pulse} />}
      </div>
      {waiting && !added.notMade && (
        <div className="card2d-under">
          <MakingBadge dot={tier !== 'full'} />
        </div>
      )}
      {added?.notMade &&
        (tier === 'full' ? (
          <NotMadeBand notMade={added.notMade} under />
        ) : (
          <div className="card2d-under">
            <NotMadeDot notMade={added.notMade} />
          </div>
        ))}
    </div>
  )
}, sameProps)
