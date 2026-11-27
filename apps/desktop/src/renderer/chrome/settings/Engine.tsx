import { useState } from 'react'
import type { LibraryState } from '@picreation/plugin-api'
import { money, projectCost, sumCosts } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { isEnter } from '../../keys'
import { useStore, type Store } from '../../store'
import { LibraryRow } from './libraryRow'
import { CredentialRow, PluginSettingRow } from './pluginFields'
import { Foot, Group, Row, typedAmount, usePreferences } from './primitives'
import { SettingsText } from './sections'

/** When the list of downloads was refreshed, or why it could not be, with a way to check again. */
function Refreshed({ library }: { library: LibraryState }) {
  return (
    <Foot
      text={library.problem ?? (library.refreshed ? `列表更新于 ${new Date(library.refreshed).toLocaleString()}` : undefined)}
      bad={!!library.problem}
    >
      <button className="link" onClick={() => void act.library.refresh()}>
        检查更新
      </button>
    </Foot>
  )
}

export function Engine({ store }: { store: Store }) {
  const backend = useStore(store, (s) => s.backend)
  const [allEngines, setAllEngines] = useState(false)
  const engines = backend.library?.items.filter((i) => i.kind === 'engine') ?? []
  // The builds that matter here: the one suggested for this GPU and any the user has; the rest on request.
  const mine = engines.filter((i) => i.recommended || i.active || i.state !== 'available')
  const shown = allEngines ? engines : mine
  return (
    <>
      <Group title="后端">
        {backend.backends.length > 1 && (
          <Row label="当前后端" note="生成图片时使用的后端。">
            <Choice
              value={backend.id}
              options={backend.backends.map((b) => ({ value: b.id, label: b.name }))}
              onChange={(id) => void api.useBackend(id).catch(act.failed)}
            />
          </Row>
        )}
        <Row label="状态" note={backend.note}>
          <span className={backend.ready ? 'ok' : 'bad'}>
            {backend.ready ? '可用' : <SettingsText store={store} text={backend.problem ?? '不可用'} />}
          </span>
          {backend.busy && <span className="quiet">{backend.busy}</span>}
        </Row>
      </Group>
      {backend.credentials.length > 0 && (
        <Group title="账户" note="凭据加密保存在本机的数据文件夹中，不写入项目和偏好设置。">
          {backend.credentials.map((c) => (
            <CredentialRow key={c.key} c={c} />
          ))}
          <Balance />
        </Group>
      )}
      <Spend store={store} />
      {engines.length > 0 && (
        <Group title="引擎版本" note="已根据本机显卡推荐合适的版本。安装后将自动检查新版本。">
          <ul className="library">
            {shown.map((item) => (
              <LibraryRow key={item.id} item={item} />
            ))}
          </ul>
          {engines.length > mine.length && (
            <button className="library-more link" onClick={() => setAllEngines(!allEngines)}>
              {allEngines ? '仅显示推荐与已安装的版本' : `显示全部版本（另有 ${engines.length - mine.length} 个）`}
            </button>
          )}
        </Group>
      )}
      {backend.library && <NodePacks library={backend.library} />}
      {backend.settings.length > 0 && (
        <Group title="引擎设置">
          {backend.settings.map((setting) => (
            <PluginSettingRow key={`${setting.plugin}/${setting.key}`} store={store} setting={setting} />
          ))}
        </Group>
      )}
      {backend.library && <Refreshed library={backend.library} />}
    </>
  )
}

/** The engine's node packs: those installed, and those its workflows need, to install. */
export function NodePacks({ library }: { library: LibraryState }) {
  const packs = library.items.filter((i) => i.kind === 'node')
  if (!packs.length) return null
  return (
    <Group title="节点包" note="节点包是 Python 代码，会以你的权限运行；安装前会先询问。">
      <ul className="library">
        {packs.map((item) => (
          <LibraryRow key={item.id} item={item} />
        ))}
      </ul>
    </Group>
  )
}

/** What is left on the account of the backend in use, asked for on request since it costs the provider a call. */
function Balance() {
  const [said, setSaid] = useState<string | null>(null)
  return (
    <Row label="账户余额">
      <span className="links">
        {said && <span>{said}</span>}
        <button className="link" onClick={() => void api.balance().then((b) => setSaid(b ? money(b) : '该后端不提供余额查询'), act.failed)}>
          查询
        </button>
      </span>
    </Row>
  )
}

/**
 * What the current project has spent, the part of it spent outside runs (calls to language models and platform trials), and the budget a run
 * that would go past asks first against. Amounts are kept per currency: there are no exchange rates to add them up by.
 */
function Spend({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  const llmSpent = useStore(store, (s) => s.llmSpent)
  // A subscription's calls cost nothing each, so they are recorded at nothing.
  const llm = llmSpent.filter((c) => c.amount > 0)
  const spent = sumCosts([...projectCost(useStore(store, (s) => s.doc)), ...llm])
  const prices = useStore(store, (s) => s.backend.models).flatMap((m) => m.prices ?? [])
  const { budget } = preferences
  const [currency, setCurrency] = useState(budget?.currency ?? spent[0]?.currency ?? 'CNY')
  const currencies = [...new Set(['CNY', 'USD', ...spent.map((c) => c.currency), ...prices.map((p) => p.currency), currency])]
  return (
    <Group title="费用" note="每次生成、模型对话和平台试用都记录花费；不同币种分别累计，不做换算。">
      <Row label="本项目已花费">
        <span>{spent.length ? spent.map(money).join(' + ') : '暂无'}</span>
      </Row>
      {llm.length > 0 && (
        <Row label="其中模型对话和平台试用">
          <span>{llm.map(money).join(' + ')}</span>
        </Row>
      )}
      <Row label="项目预算" note="生成或运行编辑步骤前，若预计花费会使本项目超出预算，先提醒。只计入同币种的花费。留空则不提醒。">
        <input
          className="pref-input budget"
          key={String(budget?.amount)}
          defaultValue={budget?.amount ?? ''}
          inputMode="decimal"
          placeholder="不限"
          aria-label="预算金额"
          onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
          onBlur={(e) => {
            const amount = typedAmount(e.currentTarget.value)
            if (amount === null) save({ budget: null })
            else if (amount !== undefined) save({ budget: { amount, currency } })
            else e.currentTarget.value = String(budget?.amount ?? '')
          }}
        />
        <Choice
          value={currency}
          options={currencies.map((c) => ({ value: c, label: c }))}
          onChange={(c) => {
            setCurrency(c)
            if (budget) save({ budget: { ...budget, currency: c } })
          }}
        />
      </Row>
    </Group>
  )
}
