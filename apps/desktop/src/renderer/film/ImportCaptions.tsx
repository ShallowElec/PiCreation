import { useEffect, useState, type ChangeEvent } from 'react'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { useUnsent } from '../panels'
import { Said } from '../said'
import type { Store } from '../store'
import {
  applyCaptionImport,
  isCaptionImportCurrent,
  prepareCaptionImport,
  type CaptionImportMode,
  type PreparedCaptionImport,
} from './subtitleImport'
import './subtitleImport.css'

export interface ImportCaptionsProps {
  store: Store
  cut: Cut
  onChange(next: Cut): void
}

/** Independent subtitle import waits for a deliberate append or replace confirmation before changing the cut. */
export function ImportCaptions({ store, cut, onChange }: ImportCaptionsProps) {
  const [text, setText] = useUnsent(store, `captions ${cut.id}`, '')
  const [prepared, setPrepared] = useState<PreparedCaptionImport | null>(null)
  const [choice, setChoice] = useState<CaptionImportMode | null>(null)
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const [notice, setNotice] = useState('')
  const locked = cut.locked.includes('captions')
  const previewCurrent = prepared ? isCaptionImportCurrent(cut, prepared) : false

  useEffect(() => {
    if (!prepared || previewCurrent) return
    setPrepared(null)
    setChoice(null)
    setNotice('')
    setProblem({ message: '字幕预览已失效' })
  }, [prepared, previewCurrent])

  const resetPreview = () => {
    setPrepared(null)
    setChoice(null)
    setError('')
    setNotice('')
  }
  const check = () => {
    if (locked) {
      resetPreview()
      setError('字幕轨已锁定')
      return
    }
    try {
      const next = prepareCaptionImport(cut, text)
      setPrepared(next)
      setChoice(cut.captions.length ? null : 'append')
      setError('')
      setNotice(
        `${next.format.toUpperCase()} · ${next.captions.length} 条${next.rounded ? ` · ${next.rounded} 条已对齐` : ''}${next.skipped ? ` · 跳过 ${next.skipped} 条` : ''}`,
      )
    } catch (reason) {
      setPrepared(null)
      setChoice(null)
      setNotice('')
      setProblem(wordsOf(reason, '无法读取字幕，请检查格式'))
    }
  }
  const file = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!selected) return
    try {
      setText(await selected.text())
      resetPreview()
    } catch (reason) {
      setProblem(wordsOf(reason, '无法读取字幕文件，请重新选择'))
    }
  }
  const apply = () => {
    if (!prepared || !choice) return
    try {
      onChange(applyCaptionImport(cut, prepared, choice))
      setNotice(choice === 'append' ? `已追加 ${prepared.captions.length} 条` : `已替换为 ${prepared.captions.length} 条`)
      setText('')
      setPrepared(null)
      setChoice(null)
      setError('')
    } catch (reason) {
      setPrepared(null)
      setChoice(null)
      setNotice('')
      setProblem(wordsOf(reason, '无法导入字幕，请重试'))
    }
  }
  const cancel = () => {
    setPrepared(null)
    setChoice(null)
    setNotice('')
    setError('')
  }
  const action = choice === 'replace' ? '替换' : choice === 'append' ? (cut.captions.length ? '追加' : '导入') : ''

  return (
    <section className="film-caption-import" aria-label="导入字幕">
      <header>
        <b>导入字幕</b>
        <small>UTF-8 SRT / VTT</small>
      </header>
      {locked && (
        <p className="film-caption-import-error" role="status">
          字幕轨已锁定
        </p>
      )}
      <label className="film-caption-import-file">
        选择文件
        <input type="file" aria-label="字幕文件" accept=".srt,.vtt,text/plain" disabled={locked} onChange={(event) => void file(event)} />
      </label>
      <textarea
        aria-label="字幕内容"
        value={text}
        disabled={locked}
        placeholder="也可粘贴 SRT 或 VTT"
        onChange={(event) => {
          setText(event.currentTarget.value)
          resetPreview()
        }}
      />
      {!prepared || !previewCurrent ? (
        <button type="button" disabled={locked || !text.trim()} onClick={check}>
          检查字幕
        </button>
      ) : choice ? (
        <div className="film-caption-import-confirm" role="status">
          <span>{choice === 'append' ? `追加 ${prepared.captions.length} 条` : `替换为 ${prepared.captions.length} 条`}</span>
          <button type="button" onClick={apply}>
            确认{action}
          </button>
          <button type="button" onClick={cancel}>
            取消
          </button>
        </div>
      ) : (
        <div className="film-caption-import-choice" role="status">
          <span>已有 {cut.captions.length} 条字幕</span>
          <button type="button" onClick={() => setChoice('append')}>
            追加
          </button>
          <button type="button" onClick={() => setChoice('replace')}>
            替换
          </button>
          <button type="button" onClick={cancel}>
            取消
          </button>
        </div>
      )}
      {error && (
        <div className="film-caption-import-error" role="alert">
          {error.message}
          <Said text={error.detail} />
        </div>
      )}
      {notice && (
        <p className="film-caption-import-note" role="status">
          {notice}
        </p>
      )}
    </section>
  )
}
