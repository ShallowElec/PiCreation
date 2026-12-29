import { useEffect, useState, type ChangeEvent } from 'react'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { useUnsent } from '../panels'
import { Said } from '../said'
import type { Store } from '../store'
import { Stat } from '../ui/labels'
import {
  applyCaptionImport,
  isCaptionImportCurrent,
  prepareCaptionImport,
  type CaptionImportMode,
  type PreparedCaptionImport,
} from '@picreation/kernel/shared/subtitleImport'
import './exportDialog.css'
import './subtitleImport.css'

export interface ImportCaptionsProps {
  store: Store
  cut: Cut
  onChange(next: Cut): void
}

/** What a caption file read comes to, beside the captions there are `already`. */
export function CaptionFigures({ prepared, already = 0 }: { prepared: PreparedCaptionImport; already?: number }) {
  return (
    <div className="film-figures">
      <Stat label="格式">{prepared.format.toUpperCase()}</Stat>
      <Stat label="条数">{prepared.captions.length}</Stat>
      {prepared.rounded > 0 && <Stat label="已对齐">{prepared.rounded}</Stat>}
      {prepared.skipped > 0 && <Stat label="跳过">{prepared.skipped}</Stat>}
      {already > 0 && <Stat label="已有">{already}</Stat>}
    </div>
  )
}

/** A caption file is read first; 追加, 替换 or 导入 then changes the cut at once, which undo takes back. */
export function ImportCaptions({ store, cut, onChange }: ImportCaptionsProps) {
  const [text, setText] = useUnsent(store, `captions ${cut.id}`, '')
  const [prepared, setPrepared] = useState<PreparedCaptionImport | null>(null)
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const [notice, setNotice] = useState('')
  const locked = cut.locked.includes('captions')
  const existing = cut.captions.filter((caption) => !caption.lane).length
  const previewCurrent = prepared ? isCaptionImportCurrent(cut, prepared) : false

  useEffect(() => {
    if (!prepared || previewCurrent) return
    setPrepared(null)
    setNotice('')
    setProblem({ message: '字幕预览已失效' })
  }, [prepared, previewCurrent])

  const resetPreview = () => {
    setPrepared(null)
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
      setError('')
      setNotice('')
    } catch (reason) {
      setPrepared(null)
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
  const apply = (mode: CaptionImportMode) => {
    if (!prepared) return
    try {
      onChange(applyCaptionImport(cut, prepared, mode))
      setNotice(mode === 'append' ? `已追加 ${prepared.captions.length} 条` : `已替换为 ${prepared.captions.length} 条`)
      setText('')
      setPrepared(null)
      setError('')
    } catch (reason) {
      setPrepared(null)
      setNotice('')
      setProblem(wordsOf(reason, '无法导入字幕，请重试'))
    }
  }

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
      ) : (
        <div className="film-caption-import-choice" role="status">
          <CaptionFigures prepared={prepared} already={existing} />
          {existing ? (
            <>
              <button type="button" onClick={() => apply('append')}>
                追加
              </button>
              <button type="button" onClick={() => apply('replace')}>
                替换
              </button>
            </>
          ) : (
            <button type="button" onClick={() => apply('append')}>
              导入
            </button>
          )}
          <button type="button" onClick={resetPreview}>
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
