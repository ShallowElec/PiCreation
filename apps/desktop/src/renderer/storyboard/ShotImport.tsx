import { useId } from 'react'
import { PanelButton } from '../chrome/PanelButton'
import * as icon from '../icons'
import { closesOnEscape } from '../modal'
import { ImportSummary } from './ImportSummary'

const TABLE_HELP = '支持 Markdown 表格或从表格软件复制的内容'
const SCRIPT_HELP = '点击「复制指令」才会复制剧本。粘贴到外部 Agent 获取分镜表。'

export function ShotImportButton({ open, set }: { open: boolean; set(open: boolean): void }) {
  return (
    <PanelButton className="story-btn sm" open={open} set={set}>
      <icon.Import />
      <span>导入分镜</span>
    </PanelButton>
  )
}

/** The script keeps the writer's focus. Only the board takes the keys and can switch to a separate draft of lines to append. */
export function ShotImport({
  boardEntry,
  text,
  onChange,
  onEntry,
  onSubmit,
}: {
  boardEntry?: 'table' | 'lines'
  text: string
  onChange(text: string): void
  onEntry(next: 'table' | 'lines' | null): void
  onSubmit(): void
}) {
  const id = useId()
  const appending = boardEntry === 'lines'
  const label = appending ? '拆分分镜' : '粘贴分镜表'
  const help = !boardEntry ? SCRIPT_HELP : appending ? '每行追加一个镜头' : TABLE_HELP
  const cancel = () => onEntry(null)
  return (
    <section
      className="story-import-panel"
      aria-label={label}
      tabIndex={boardEntry ? -1 : undefined}
      onKeyDown={boardEntry ? closesOnEscape(cancel) : undefined}
    >
      <div className="story-import-head">
        <label htmlFor={id}>{label}</label>
        <span className="story-import-help">{help}</span>
        {boardEntry && (
          <button type="button" className="story-btn sm quiet" onClick={() => onEntry(appending ? 'table' : 'lines')}>
            {appending ? '粘贴分镜表' : '拆分分镜'}
          </button>
        )}
      </div>
      <textarea
        key={boardEntry}
        id={id}
        aria-label={label}
        autoFocus={Boolean(boardEntry)}
        value={text}
        placeholder={appending ? '输入或粘贴画面描述' : TABLE_HELP}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="story-import-actions">
        {!appending && <ImportSummary text={text} />}
        <button type="button" className="story-btn sm" onClick={cancel}>
          取消
        </button>
        <button type="button" className="story-btn sm primary" disabled={!text.trim()} onClick={onSubmit}>
          {appending ? '追加到分镜' : '确认导入'}
        </button>
      </div>
    </section>
  )
}
