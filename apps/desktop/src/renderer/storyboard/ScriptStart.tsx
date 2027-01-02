import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { closesOnEscape } from '../modal'
import { useUnsent } from '../panels'
import type { Store } from '../store'
import carry from './script-carry.webp'
import listen from './script-listen.webp'
import write from './script-write.webp'

/** An editable proposal, not a request to run, beside anything the person was already writing. */
export function askForScript(store: Store, task: 'write' | 'split') {
  const proposal =
    task === 'write'
      ? { name: '写剧本', text: '请在当前集先写一段剧本给我改，不生成素材。我的想法是：' }
      : {
          name: '拆成分镜',
          text: '请先核对当前集的剧本和已有分镜，只把还没有镜头的段落拆成可编辑的分镜，逐镜关联对应原文。保留已有镜头和剧本，不生成素材。',
        }
  const { agentDrafts } = store.state
  store.set({ openAgent: true, agentDrafts: agentDrafts[0]?.text === proposal.text ? agentDrafts : [proposal, ...agentDrafts] })
}

/** Only read the body text, never embedded files, relationships, styles or markup. */
async function wordText(file: File): Promise<string> {
  const { unzipSync } = await import('three/addons/libs/fflate.module.js')
  const body = 'word/document.xml'
  const files = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter: ({ name, originalSize }) => name === body && originalSize <= 8 * 1024 * 1024,
  })
  const xml = new TextDecoder().decode(files[body])
  if (!xml || xml.includes('<!DOCTYPE')) return ''
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.documentElement.localName !== 'document' || doc.querySelector('parsererror')) return ''
  const parts: string[] = []
  const ns = doc.documentElement.namespaceURI
  let first = true
  for (const node of doc.getElementsByTagNameNS(ns, '*')) {
    if (node.localName === 'p') {
      if (!first) parts.push('\n')
      first = false
    } else if (node.parentElement?.localName === 'r' && node.parentElement.namespaceURI === ns) {
      // A tab in paragraph properties sets a tab stop; only a run contains actual text and breaks.
      if (node.localName === 't') parts.push(node.textContent)
      else if (node.localName === 'tab') parts.push('\t')
      else if (node.localName === 'br' || node.localName === 'cr') parts.push('\n')
    }
  }
  return parts.join('')
}

export function ScriptStart({
  episode,
  store,
  tools,
  onWrite,
  onBoard,
}: {
  episode: string
  store: Store
  tools: ReactNode
  onWrite(text: string): void
  onBoard(): void
}) {
  const [text, setText] = useUnsent(store, `script import ${episode}`, '')
  const [paste, setPaste] = useState(false)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const pending = useRef<symbol | null>(null)
  useLayoutEffect(
    () => () => {
      pending.current = null
    },
    [],
  )
  const back = () => {
    pending.current = null
    setReading(false)
    setError('')
    setPaste(false)
  }
  const load = async (files: FileList) => {
    const file = files[0]
    setPaste(true)
    if (!file || files.length !== 1) return setError('请一次只选择一份剧本')
    if (!/\.(docx|md|markdown|txt)$/i.test(file.name)) return setError('请选择 Word（.docx）、Markdown 或 TXT 文件')
    if (file.size > 32 * 1024 * 1024) return setError('文件超过 32 MB，请直接粘贴文字')
    const { current } = store.operation()
    const task = Symbol()
    pending.current = task
    setReading(true)
    setError('')
    try {
      const word = /\.docx$/i.test(file.name)
      const value = word ? await wordText(file) : new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (pending.current !== task || !current()) return
      if (!value.trim() || value.includes('\0')) return setError('没有读到剧本，请直接粘贴文字')
      setText(value.replace(/\r\n?/g, '\n'))
    } catch {
      if (pending.current === task) setError('无法读取剧本，请另存为 UTF-8 文本或直接粘贴文字')
    } finally {
      if (pending.current === task) setReading(false)
    }
  }
  return (
    <section
      className="script-start"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return
        event.preventDefault()
        event.stopPropagation()
        if (!reading) void load(event.dataTransfer.files)
      }}
    >
      <div className="script-start-tools">{tools}</div>
      {paste ? (
        <div className="script-paste" tabIndex={-1} onKeyDown={closesOnEscape(back)}>
          <h1>我有剧本</h1>
          <textarea
            autoFocus
            aria-label="粘贴剧本"
            placeholder="粘贴文字，或拖入 Word（.docx）、Markdown、TXT 文件"
            readOnly={reading}
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setError('')
            }}
          />
          {error && <span role="alert">{error}</span>}
          <div className="story-inline-row">
            <input
              hidden
              ref={field}
              type="file"
              aria-label="剧本文件"
              accept=".docx,.md,.markdown,.txt"
              disabled={reading}
              onChange={(event) => {
                if (event.target.files?.length) void load(event.target.files)
                event.target.value = ''
              }}
            />
            <button type="button" className="story-btn sm" disabled={reading} onClick={() => field.current?.click()}>
              {reading ? '正在读取…' : '选择剧本文件'}
            </button>
            <button type="button" className="story-btn sm quiet" onClick={back}>
              返回
            </button>
            <button
              type="button"
              className="story-btn primary"
              disabled={reading || !text.trim()}
              onClick={() => {
                onWrite(text)
                setText('')
              }}
            >
              导入剧本
            </button>
          </div>
        </div>
      ) : (
        <>
          <h1>这个故事从哪里开始？</h1>
          <div className="script-ways">
            <button type="button" aria-label="自己写" onClick={() => onWrite('')}>
              <img src={write} alt="" draggable={false} />
              <b>自己写</b>
              <span>一张白纸，写完再拆成分镜</span>
            </button>
            <button type="button" aria-label="我有剧本" onClick={() => setPaste(true)}>
              <img src={carry} alt="" draggable={false} />
              <b>我有剧本</b>
              <span>粘贴文字，或拖进 Word、Markdown、TXT</span>
            </button>
            <button type="button" aria-label="只有一个念头" onClick={() => askForScript(store, 'write')}>
              <img src={listen} alt="" draggable={false} />
              <b>只有一个念头</b>
              <span>告诉小派，它先写一段给你改</span>
            </button>
          </div>
          <button type="button" className="story-btn quiet" onClick={onBoard}>
            跳过剧本，直接排镜头
          </button>
        </>
      )}
    </section>
  )
}
