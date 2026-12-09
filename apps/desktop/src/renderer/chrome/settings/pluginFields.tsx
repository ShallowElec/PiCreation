/**
 * The rows a plugin's settings and credentials appear as, alike wherever they are shown: in Engine, on the plugin's page
 * and in a section the plugin declares, which its page shows too.
 */
import { useState, type ReactNode } from 'react'
import type { CredentialInfo, PluginSetting } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { pickPath } from '../../shell'
import { PluginMount } from '../../plugins/PluginMount'
import { useStore, type Store } from '../../store'
import { Group, Row, type Mark } from './primitives'
import { SettingsText } from './sections'
import { fieldId } from './settingsIndex'

/**
 * One credential a plugin asks for. Once saved, a secret comes back only as saved, never its value; typing a new one
 * and pressing Enter replaces it. A choice is saved as it is picked, and shows its first option until one is.
 * `detail` goes under its description, such as where to get one.
 */
export function CredentialRow({ c, detail, mark }: { c: CredentialInfo; detail?: ReactNode; mark?: Mark }) {
  const [draft, setDraft] = useState(c.value ?? '')
  const save = (value: string) =>
    void api.saveCredential(c.plugin, c.key, value).then(() => c.type === 'secret' && setDraft(''), act.failed)
  if (c.type === 'choice')
    return (
      <Row label={c.title} note={c.description} {...(mark && { mark })}>
        <Choice
          value={c.value ?? c.options?.[0]?.value ?? ''}
          options={(c.options ?? []).map((o) => ({ value: o.value, label: o.title }))}
          onChange={save}
        />
      </Row>
    )
  const changed = c.type === 'secret' ? draft !== '' : draft !== (c.value ?? '')
  // The page where the key is made, as a link: a description that spelled the address out would repeat it beside one.
  // Named as the glossary names what it gets, a site's 访问令牌 or a platform's API 密钥, as 发现 and the cards say it.
  const where = c.getKeyUrl && (
    <a className="link" href={c.getKeyUrl} target="_blank" rel="noreferrer">
      {c.title.includes('令牌') ? '获取令牌' : '获取密钥'}
    </a>
  )
  return (
    <Row label={c.title} note={c.description} detail={detail ?? where} {...(mark && { mark })}>
      <span className="credential">
        <input
          type={c.type === 'secret' ? 'password' : 'text'}
          value={draft}
          aria-label={c.title}
          placeholder={c.type === 'secret' && c.saved ? '•••••••• 已保存' : c.optional ? '选填' : '必填'}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && changed && save(draft)}
        />
        {changed ? (
          <button className="link" onClick={() => save(draft)}>
            保存
          </button>
        ) : (
          c.saved && (
            <button
              className="link quiet-link"
              onClick={() => {
                setDraft('')
                save('')
              }}
            >
              清除
            </button>
          )
        )}
      </span>
    </Row>
  )
}

/** One setting a plugin declares; `mark` places it in the settings index, where search finds it on the plugin's page. */
export function PluginSettingRow({ store, setting, mark }: { store: Store; setting: PluginSetting; mark?: Mark }) {
  // A description may name where something else is set, as a plugin's can only in words.
  const note = setting.description && <SettingsText store={store} text={setting.description} />
  const save = (value: unknown) => void api.savePluginSetting(setting.plugin, setting.key, value).catch(act.failed)
  // A plugin's settings are the machine's, as its engine is.
  const pick = (kind: 'file' | 'folder') => pickPath(kind, setting.title, undefined, true).catch((e: unknown) => (act.failed(e), null))
  if (setting.type === 'file') {
    const path = typeof setting.value === 'string' ? setting.value : ''
    return (
      <Row label={setting.title} note={note} detail={<span className="path">{path || '自动查找'}</span>} {...(mark && { mark })}>
        <span className="links">
          <button className="link" onClick={() => void pick('file').then((p) => p && save(p))}>
            选择…
          </button>
          {path && (
            <button className="link quiet-link" onClick={() => save('')}>
              清除
            </button>
          )}
        </span>
      </Row>
    )
  }
  if (setting.type === 'choice') {
    return (
      <Row label={setting.title} note={note} {...(mark && { mark })}>
        <Choice
          value={typeof setting.value === 'string' ? setting.value : ''}
          options={(setting.options ?? []).map((o) => ({ value: o.value, label: o.title }))}
          onChange={save}
        />
      </Row>
    )
  }
  const folders = Array.isArray(setting.value) ? (setting.value as string[]) : []
  return (
    <Row
      label={setting.title}
      note={note}
      {...(mark && { mark })}
      detail={
        folders.length > 0 &&
        folders.map((folder) => (
          <span key={folder} className="path-row">
            <span className="path">{folder}</span>
            <button className="link quiet-link" onClick={() => save(folders.filter((f) => f !== folder))}>
              移除
            </button>
          </span>
        ))
      }
    >
      <button className="link" onClick={() => void pick('folder').then((p) => p && !folders.includes(p) && save([...folders, p]))}>
        添加文件夹…
      </button>
    </Row>
  )
}

/** Where field `key` of `plugin` stands in the settings index: whether the search's result shown chose it. */
export function useFieldMarks(store: Store, plugin: string): (key: string) => Mark {
  const chosen = useStore(store, (s) => s.place.setting)
  return (key) => ({ id: fieldId(plugin, key), found: chosen === fieldId(plugin, key) })
}

/**
 * A section a plugin declares, on the plugin's page: its icon and name and its sentence, the settings and credentials it
 * names in that order, then the component of its page module it names.
 */
export function DeclaredSection({
  store,
  plugin,
  name,
  intro,
  icon,
  fields,
  component,
}: {
  store: Store
  plugin: string
  name: string
  intro: string
  icon?: ReactNode
  fields: readonly string[]
  component?: string
}) {
  const info = useStore(store, (s) => s.plugins.plugins.find((p) => p.id === plugin))
  const mark = useFieldMarks(store, plugin)
  const title = icon ? (
    <span className="icon-title">
      {icon}
      {name}
    </span>
  ) : (
    name
  )
  return (
    <Group title={title} note={intro}>
      {info &&
        fields.map((key) => {
          const setting = info.settings.find((s) => s.key === key)
          if (setting) return <PluginSettingRow key={key} store={store} setting={setting} mark={mark(key)} />
          const c = info.credentials.find((c) => c.key === key)
          return c && <CredentialRow key={key} c={c} mark={mark(key)} />
        })}
      {component && (
        <div className="plugin-part">
          <PluginMount store={store} plugin={plugin} component={component} />
        </div>
      )}
    </Group>
  )
}
