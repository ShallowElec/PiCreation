import { useState } from 'react'
import type { ModelUpdate } from '@picreation/kernel/shared/models'
import type { ModelCard, ModelEntry, ModelFormat, ModelKind } from '@picreation/plugin-api'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { isEnter } from '../../keys'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { SearchField } from '../../ui/inputs'
import { Chip, CountBadge, Stat } from '../../ui/labels'
import { LibraryRow } from './libraryRow'
import { ModelSiteInfo } from './ModelSiteInfo'
import { bytes, Foot, Group, Row } from './primitives'

export const KINDS: { kind: ModelKind; label: string }[] = [
  { kind: 'model', label: '基础模型' },
  { kind: 'video', label: '视频模型' },
  { kind: 'lora', label: 'LoRA' },
  { kind: 'control', label: '构图适配器' },
  { kind: 'text-encoder', label: '文本编码器' },
  { kind: 'vae', label: 'VAE' },
  { kind: 'embedding', label: '文本嵌入' },
  { kind: 'upscaler', label: '放大模型' },
  { kind: 'other', label: '其他' },
]

/** Model families by the library's names for them. */
const FAMILIES: Record<string, string> = {
  sd1: 'SD 1.5',
  sd2: 'SD 2',
  sdxl: 'SDXL',
  sd3: 'SD 3',
  flux: 'Flux',
  'moss-image': 'MOSS-Image',
  wan: 'Wan',
  'hunyuan-video': 'HunyuanVideo',
  ltx: 'LTX-Video',
  clip: 'CLIP',
  t5: 'T5',
}

const FORMATS: Record<ModelFormat, string | null> = { safetensors: null, gguf: 'GGUF', ckpt: 'CKPT', folder: '文件夹' }

const total = (models: ModelEntry[]) => models.reduce((sum, m) => sum + m.size, 0)

/** How many models there are and the disk they take, and how much of it the app downloaded. */
function usage(models: ModelEntry[]): string {
  if (!models.length) return '共 0 个模型'
  const own = total(models.filter((m) => m.downloaded))
  return `共 ${models.length} 个模型，占用 ${bytes(total(models))}${own ? `，其中应用下载 ${bytes(own)}` : ''}`
}

/**
 * The app's model library: every model by kind, the folders it reads, and the model files each backend offers to
 * download, whichever runs pictures: its engine builds and node packs are on its card in 引擎与平台.
 */
export function Models({ store }: { store: Store }) {
  const backends = useStore(store, (s) => s.backend.backends)
  const offers = backends
    .map((b) => ({ b, items: b.library?.items.filter((i) => i.kind !== 'engine' && i.kind !== 'node') ?? [] }))
    .filter(({ items }) => items.length > 0)
  const { models, folders, found, busy, updates } = useStore(store, (s) => s.models)
  const [query, setQuery] = useState('')
  const [checking, setChecking] = useState(false)
  const [kind, setKind] = useState<ModelKind | 'all'>('all')
  const present = KINDS.filter((k) => models.some((m) => m.kind === k.kind))
  const words = query.trim().toLowerCase()
  const shown = models.filter(
    (m) =>
      (kind === 'all' || m.kind === kind) &&
      (!words || [m.card.name, m.path, m.architecture, ...(m.card.triggerWords ?? [])].some((t) => t?.toLowerCase().includes(words))),
  )
  return (
    <>
      {models.length > 0 && (
        <div className="model-filter">
          <SearchField label="搜索模型" placeholder="搜索名称、路径或触发词" value={query} onChange={setQuery} />
          {present.length > 1 && (
            <Choice
              value={kind}
              options={[{ value: 'all', label: '全部' }, ...present.map((k) => ({ value: k.kind, label: k.label }))]}
              onChange={(v) => setKind(v as ModelKind | 'all')}
            />
          )}
          {models.some((m) => m.source.siteId) && (
            <button
              className="link"
              disabled={checking}
              onClick={() => {
                setChecking(true)
                void act.sites.checkUpdates().finally(() => setChecking(false))
              }}
            >
              {checking ? '正在检查…' : '检查更新'}
            </button>
          )}
        </div>
      )}
      {models.length === 0 && (
        <Group>
          <Row label="模型库为空" note="下载推荐模型，或导入本机已有的模型文件与文件夹。" />
        </Group>
      )}
      {models.length > 0 && shown.length === 0 && (
        <Group>
          <Row label="没有符合条件的模型" />
        </Group>
      )}
      {KINDS.map(({ kind: k, label }) => {
        const items = shown.filter((m) => m.kind === k)
        return (
          items.length > 0 && (
            <Group
              key={k}
              title={
                <>
                  {label}
                  <CountBadge count={items.length} />
                  <span className="settings-group-aside ui-mono">{bytes(total(items))}</span>
                </>
              }
            >
              <ul className="library">
                {items.map((m) => (
                  <ModelRow key={m.id} model={m} update={updates?.[m.id]} imported={folders.some((f) => f.path === m.path)} />
                ))}
              </ul>
            </Group>
          )
        )
      })}
      <Group title="模型文件夹" note="导入仅记录位置，不复制文件。其他工具的模型文件夹可直接共用。">
        <ul className="library">
          {folders.map((f) => (
            <li key={f.path} className="library-item">
              <div className="library-text">
                <span className="library-name">
                  {f.own ? <Chip tone="accent">应用下载</Chip> : f.tool && <Chip>{f.tool}</Chip>}
                  <span className="path">{f.path}</span>
                </span>
                <small className={f.problem ? 'bad' : ''}>{f.problem ?? (f.count === undefined ? '正在扫描…' : `${f.count} 个模型`)}</small>
              </div>
              <span className="links">
                {shell && (
                  <button className="link quiet-link" onClick={() => void shell?.reveal(f.path).catch(act.failed)}>
                    在文件夹中显示
                  </button>
                )}
                {!f.own && (
                  <button className="link quiet-link" onClick={() => void act.models.forget(f.path)}>
                    移除
                  </button>
                )}
              </span>
            </li>
          ))}
          {found.map((f) => (
            <li key={f.path} className="library-item found-folder">
              <div className="library-text">
                <span className="library-name">
                  <Chip>{f.tool}</Chip>
                  <span className="path">{f.path}</span>
                </span>
                <small>在本机发现，尚未共用</small>
              </div>
              <span className="links">
                <button className="link" onClick={() => void act.models.import([f.path])}>
                  共用
                </button>
              </span>
            </li>
          ))}
        </ul>
        <span className="library-more links">
          <button className="link" onClick={() => void act.models.importPaths('folder')}>
            导入文件夹…
          </button>
          <button className="link" onClick={() => void act.models.importPaths('file')}>
            导入文件…
          </button>
        </span>
      </Group>
      {offers.map(({ b, items }) => (
        <Group
          key={b.id}
          title={
            <>
              可下载
              <Chip>{b.name}</Chip>
            </>
          }
          note={`「${b.name}」推荐的模型，下载后加入模型库。`}
        >
          <ul className="library">
            {items.map((item) => (
              <LibraryRow key={item.id} item={item} backend={b.id} />
            ))}
          </ul>
        </Group>
      ))}
      <Foot text={busy ? '正在扫描模型文件…' : usage(models)}>
        <button className="link" onClick={() => void act.models.rescan(true)}>
          重新扫描
        </button>
      </Foot>
    </>
  )
}

/** One model: what it is, where it is and came from, what its site says of it, its card to fill in, and removing it. */
function ModelRow({ model, update, imported }: { model: ModelEntry; update: ModelUpdate | undefined; imported: boolean }) {
  const [open, setOpen] = useState(false)
  const [removing, setRemoving] = useState(false)
  const { card, source } = model
  const format = FORMATS[model.format]
  return (
    <li className="library-item model">
      <div className="library-text">
        <span className="library-name">
          {card.name}
          {model.architecture && <Chip>{FAMILIES[model.architecture] ?? model.architecture}</Chip>}
          {format && <Chip>{format}</Chip>}
        </span>
        <span className="library-facts">
          <Stat label="大小" mono>
            {bytes(model.size)}
          </Stat>
          <Stat label="来源">{model.downloaded ? '应用下载' : (source.tool ?? '已导入')}</Stat>
          {source.site && <Stat label="网站">{source.site}</Stat>}
          {model.copies.length > 0 && (
            <Stat label="相同文件" mono>
              另有 {model.copies.length} 处
            </Stat>
          )}
          {card.triggerWords?.length ? <Stat label="触发词">{card.triggerWords.join('、')}</Stat> : null}
        </span>
        <span className="path">{model.path}</span>
        <ModelSiteInfo model={model} update={update} />
        {open && <CardFields model={model} />}
      </div>
      <span className="links">
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '资料'}
        </button>
        {shell && (
          <button className="link quiet-link" onClick={() => void shell?.reveal(model.path).catch(act.failed)}>
            在文件夹中显示
          </button>
        )}
        {model.downloaded &&
          (removing ? (
            <button className="link bad" onClick={() => void act.models.remove(model.id)}>
              确认删除
            </button>
          ) : (
            <button className="link quiet-link" onClick={() => setRemoving(true)}>
              删除
            </button>
          ))}
        {!model.downloaded && imported && (
          <button className="link quiet-link" onClick={() => void act.models.forget(model.path)}>
            移除
          </button>
        )}
      </span>
    </li>
  )
}

/** A model's card, each field saved when left; an emptied field goes back to what the library knows. */
function CardFields({ model }: { model: ModelEntry }) {
  const { card, source } = model
  const save = (patch: Partial<ModelCard>) => void act.models.setCard(model.id, patch)
  const field = (label: string, value: string, put: (value: string) => void, placeholder?: string) => (
    <label className="card-field">
      <span>{label}</span>
      <input
        defaultValue={value}
        placeholder={placeholder}
        onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
        onBlur={(e) => e.currentTarget.value.trim() !== value && put(e.currentTarget.value.trim())}
      />
    </label>
  )
  return (
    <div className="model-card">
      {field('名称', card.name, (name) => save({ name }))}
      {field(
        '触发词',
        (card.triggerWords ?? []).join(', '),
        (words) =>
          save({
            triggerWords: words
              .split(/[,，]/)
              .map((w) => w.trim())
              .filter(Boolean),
          }),
        '以逗号分隔',
      )}
      {field('许可', card.licence ?? '', (licence) => save({ licence }))}
      {field('封面地址', card.cover ?? '', (cover) => save({ cover }), 'https://')}
      {field('备注', card.notes ?? '', (notes) => save({ notes }))}
      {card.settings && (
        <>
          <small>推荐设置</small>
          <span className="library-facts">
            {Object.entries(card.settings).map(([k, v]) => (
              <Stat key={k} label={k} mono>
                {v}
              </Stat>
            ))}
          </span>
        </>
      )}
      {source.mirror && <small>{source.site ? `来源：${source.site}（经 ${source.mirror} 下载）` : `经 ${source.mirror} 下载`}</small>}
      {card.cover && (
        <span className="links">
          <a className="link" href={card.cover} target="_blank" rel="noreferrer">
            查看封面
          </a>
        </span>
      )}
    </div>
  )
}
