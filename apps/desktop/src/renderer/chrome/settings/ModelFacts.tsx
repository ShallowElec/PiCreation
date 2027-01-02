import type { LibraryEntry } from '@picreation/kernel/shared/models'
import { factExpired, modelSheet, sheetSource, sheetTopic } from '@picreation/kernel/shared/modelSheets'
import type { ModelSheet } from '@picreation/plugin-api'
import { safeLink } from '../../ask/asks'
import { ExternalLink } from '../../icons'
import { useStore, type Store } from '../../store'
import { Chip } from '../../ui/labels'
import './modelFacts.css'

type Fact = ModelSheet['facts'][number]

function Evidence({ fact, index }: { fact: Fact; index: number }) {
  const source = sheetSource[fact.source]
  return (
    <li>
      {fact.text}
      <div className="model-evidence">
        <a
          className="link quiet-link"
          href={fact.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`查看${source}来源：${sheetTopic[fact.topic]}第 ${index + 1} 条`}
          data-tip={fact.url}
        >
          {source}
          <ExternalLink />
        </a>
        <time className="ui-digits" dateTime={fact.checked}>
          {fact.checked} 核对
        </time>
        {factExpired(fact) && <Chip tone="warn">可能已过时</Chip>}
      </div>
    </li>
  )
}

/** A file can have a sheet before any engine recognises it. An add-on's family is what it fits, not what it is. */
export function ModelFacts({ store, id, file, backend }: { store: Store; id: string; file?: LibraryEntry | undefined; backend?: string }) {
  const entries = useStore(store, (s) => s.contributions.entries)
  const models = useStore(store, (s) => s.backend.models)
  const plugins = useStore(store, (s) => s.plugins)
  const choice = models.find((m) => m.id === id && (backend === undefined || m.backend === backend))
  const sheet = choice || file?.kind === 'model' || file?.kind === 'video' ? modelSheet(entries, choice ?? {}, file) : undefined
  if (!sheet) return <div className="model-no-facts quiet">没有资料</div>

  const name = sheet.pluginName || plugins.plugins.find((p) => p.id === sheet.plugin)?.name || sheet.plugin
  const groups = Map.groupBy(sheet.data.facts, (fact) => (safeLink(fact.url) ? fact.topic : null))
  const topic = (key: Fact['topic']) => {
    const facts = groups.get(key)
    if (!facts && (key === 'price' || key === 'retirement')) return null
    return (
      <div key={key}>
        <dt>{sheetTopic[key]}</dt>
        <dd>
          {facts ? (
            <ul>
              {facts.map((fact, i) => (
                <Evidence key={i} fact={fact} index={i} />
              ))}
            </ul>
          ) : (
            <span className="quiet">未知</span>
          )}
        </dd>
      </div>
    )
  }
  return (
    <section className="model-facts" aria-label="模型资料">
      <header>
        <h3>模型资料</h3>
        <span>资料来自 {name}</span>
      </header>
      <dl>
        {topic('strength')}
        {topic('weakness')}
        {topic('writing')}
        {topic('parameters')}
        {topic('input')}
        <div>
          <dt>限制</dt>
          <dd>
            <dl>
              {topic('licence')}
              {topic('terms')}
              {topic('retirement')}
            </dl>
          </dd>
        </div>
        {topic('price')}
      </dl>
    </section>
  )
}
