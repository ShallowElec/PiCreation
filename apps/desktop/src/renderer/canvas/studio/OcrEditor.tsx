import { useMemo, useState } from 'react'
import { DetectedLines, editOf, ReadingList, readings } from './DetectedLines'
import { MediaPicker, type EditorProps } from './fields'
import { editLimit, expectedLimit, lettering } from './lettering'
import { PictureSurface } from './PictureSurface'

export function OcrEditor({ spec, result, media, set, store, retype }: EditorProps<'ocr'>) {
  const source = media[0]!
  const info = useMemo(() => lettering(result, source), [result, source])
  const { lines, designed, quoted, prompt } = info
  const { expected } = spec
  const rows = readings(info, expected)
  const [index, select] = useState(0)
  const active = Math.min(index, rows.length - 1)
  const issues = rows.filter((row) => row.issue)
  const fixes = issues
    .filter((row) => row.line && row.wanted && row.issue === '文字不符')
    .map(editOf)
    .filter((edit) => edit.text)
  const edit = retype ? (i: number) => retype([editOf(rows[i]!)]) : undefined
  const table = { rows, active, select, edit }
  const fill = (text: string) => set(text ? { kind: 'ocr', expected: text } : { kind: 'ocr' })
  const reference = (text: string, label: string) =>
    text &&
    (text.length > expectedLimit || text.includes('\0') ? (
      <small className="studio-warn">
        {label}前请复制需要的部分，最多 {expectedLimit} 字。
      </small>
    ) : (
      <button type="button" className="btn small" disabled={text === expected} onClick={() => fill(text)}>
        {label}
      </button>
    ))
  return (
    <div className="studio-picture studio-vision">
      <div>
        <div className="studio-picture-row">
          <strong>{lines ? `已识别 ${lines.length} 行` : rows.length ? '排版参考 · 尚未识别' : '待识别原图'}</strong>
          <MediaPicker
            store={store}
            label="更换校对原图"
            kinds={['image']}
            onPick={(image) => {
              select(0)
              set(spec, [image])
            }}
          />
        </div>
        <PictureSurface
          source={source}
          label="文字校对画布"
          className="studio-inspect"
          description={edit ? '上下键选择文字，回车进入精准改字' : '上下键选择文字'}
          onStart={() => undefined}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.altKey || e.metaKey || !rows.length) return
            if (e.key === 'ArrowDown') select(Math.min(rows.length - 1, active + 1))
            else if (e.key === 'ArrowUp') select(Math.max(0, active - 1))
            else if (e.key === 'Enter' && rows[active]?.line && edit) edit(active)
            else return
            e.preventDefault()
          }}
        >
          <DetectedLines {...table} />
        </PictureSurface>
        <small>
          {lines
            ? lines.length
              ? '点选文字框查看识别内容与置信度。'
              : '没有识别到文字，请检查清晰度或换图。'
            : '保存并运行后，在结果卡的「创作工具箱」中查看识别框。'}
          {edit && rows.some((row) => row.line) && '双击文字框进入精准改字。'}
        </small>
        {lines && result?.made?.note && <small className="studio-warn">上次运行：{result.made.note}</small>}
      </div>
      <aside>
        <section>
          <label className="studio-vision-field">
            预期文字（选填）
            <textarea
              aria-label="预期文字"
              rows={4}
              value={expected ?? ''}
              maxLength={expectedLimit}
              spellCheck={false}
              placeholder="按阅读顺序，每行一句；留空仅识别"
              onChange={(e) => fill(e.target.value)}
            />
          </label>
          {(designed || quoted || info.expected) && (
            <div className="studio-picture-row">
              {reference(designed, '填入排版文字')}
              {reference(quoted, '填入引号内文字')}
              {!designed && !quoted && reference(info.expected ?? '', '沿用上次预期')}
            </div>
          )}
          {prompt && (
            <details className="studio-prompt-source">
              <summary>原提示词</summary>
              <p>{prompt}</p>
              {reference(prompt, '填入原提示词')}
            </details>
          )}
          <small>按行核对，忽略空行和行首尾空白。标点、大小写和行内空格需一致。</small>
        </section>
        {!!rows.length && (
          <section>
            <strong role="status" className={issues.length ? 'studio-warn' : ''}>
              {!lines
                ? '排版文字框'
                : issues.length
                  ? `${issues.length} 行待核对`
                  : expected?.trim()
                    ? `已识别的 ${lines.length} 行与预期逐行一致`
                    : '识别文字'}
            </strong>
            {lines && <small>置信度低于 60% 的行需人工核对。</small>}
            {retype &&
              !!fixes.length &&
              (fixes.length > editLimit ? (
                <small>一次最多改 {editLimit} 处，请点选要修改的行。</small>
              ) : (
                <button type="button" className="btn" onClick={() => retype(fixes)}>
                  按预期改字 · {fixes.length} 处
                </button>
              ))}
            <ReadingList {...table} />
            {!retype && <small>安装本机精准改字模型后可直接改写文字框。</small>}
          </section>
        )}
      </aside>
    </div>
  )
}
