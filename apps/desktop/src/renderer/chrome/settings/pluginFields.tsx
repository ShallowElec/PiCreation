/**
 * The rows a plugin's settings and credentials appear as, alike wherever they are shown: in Engine, in Plugins and in a
 * section the plugin declares.
 */
import { useState, type ReactNode } from 'react'
import type { CredentialInfo, PluginSetting } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { pickPath } from '../../shell'
import { useStore, type Store } from '../../store'
import { Group, Row } from './primitives'
import { SettingsText } from './sections'

/**
 * One credential a plugin asks for. Once saved, a secret comes back only as saved, never its value; typing a new one
 * and pressing Enter replaces it. `detail` goes under its description, such as where to get one.
 */
export function CredentialRow({ c, detail }: { c: CredentialInfo; detail?: ReactNode }) {
  const [draft, setDraft] = useState(c.value ?? '')
  const save = (value: string) =>
    void api.saveCredential(c.plugin, c.key, value).then(() => c.type === 'secret' && setDraft(''), act.failed)
  const changed = c.type === 'secret' ? draft !== '' : draft !== (c.value ?? '')
  return (
    <Row label={c.title} note={c.description} detail={detail}>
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

export function PluginSettingRow({ store, setting }: { store: Store; setting: PluginSetting }) {
  // A description may name where something else is set, as a plugin's can only in words.
  const note = setting.description && <SettingsText store={store} text={setting.description} />
  const save = (value: unknown) => void api.savePluginSetting(setting.plugin, setting.key, value).catch(act.failed)
  const pick = (kind: 'file' | 'folder') => pickPath(kind, setting.title).catch((e: unknown) => (act.failed(e), null))
  if (setting.type === 'file') {
    const path = typeof setting.value === 'string' ? setting.value : ''
    return (
      <Row label={setting.title} note={note} detail={<span className="path">{path || '自动查找'}</span>}>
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
      <Row label={setting.title} note={note}>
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

/** A settings section a plugin declares: the settings and credentials it names, in that order. */
export function PluginSection({ store, plugin, fields }: { store: Store; plugin: string; fields: readonly string[] }) {
  const info = useStore(store, (s) => s.plugins.plugins.find((p) => p.id === plugin))
  if (!info || fields.length === 0) return null
  return (
    <Group>
      {fields.map((key) => {
        const setting = info.settings.find((s) => s.key === key)
        if (setting) return <PluginSettingRow key={key} store={store} setting={setting} />
        const c = info.credentials.find((c) => c.key === key)
        return c && <CredentialRow key={key} c={c} />
      })}
    </Group>
  )
}
