/**
 * What an imported project brought and what this machine lacks for it, shown above the ✦ on the first page of that
 * project until it is closed: its pictures, the models missing, each with where it came from, and the plugins not
 * installed. A model page of a known site lists its files to download, as the ✦ 模型网站 panel does; any other https
 * address opens in the browser.
 */
import type { ImportReport, NeededModel } from '@picreation/kernel/shared/api'
import { useState } from 'react'
import * as act from '../actions'
import type { Found } from '../actions/sites'
import * as icon from '../icons'
import { OfferFiles } from './SitesFlyout'

export function ImportNotice({ report, close }: { report: ImportReport; close(): void }) {
  const models = report.models.filter((m) => !m.present)
  const plugins = report.plugins.filter((p) => !p.installed)
  return (
    <div className="flyout wide import-notice" role="status">
      <h3>
        已导入「{report.name}」
        <icon.IconButton label="关闭" small onClick={close}>
          <icon.Close size={14} />
        </icon.IconButton>
      </h3>
      <p className="quiet">
        {report.pictures} 张图{models.length || plugins.length ? '' : '，所需的模型和插件本机都有'}
      </p>
      {models.length > 0 && <p>缺少 {models.length} 个模型</p>}
      {models.map((m) => (
        <MissingModel key={m.ref} model={m} />
      ))}
      {plugins.length > 0 && <p>未安装的插件</p>}
      {plugins.map((p) => (
        <p key={p.id} className="quiet">
          {p.id} {p.version}
        </p>
      ))}
    </div>
  )
}

/** The host of an address, which is all a row has room for; the address is the bundle's word, so it may be no URL. */
const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, '').split('/')[0] || url

function MissingModel({ model }: { model: NeededModel }) {
  const [found, setFound] = useState<Found | 'looking' | null>(null)
  const [refused, setRefused] = useState<string>()
  const acquire = (url: string) => {
    setFound('looking')
    void act.sites.look(url).then((answer) => {
      if ('offer' in answer) {
        setFound(answer)
        return
      }
      setFound(null)
      // Only https leaves the app: the bundle came from elsewhere, and a javascript: address would run in this page.
      if (/^https:\/\//i.test(url)) window.open(url, '_blank', 'noreferrer')
      else setRefused(answer.problem)
    })
  }
  return (
    <div className="needed-model">
      <span>{model.name}</span>
      {model.sources.length === 0 && <span className="quiet">没有记下来源</span>}
      {model.sources.map((url) => (
        <button key={url} className="link" onClick={() => acquire(url)}>
          {hostOf(url)}
        </button>
      ))}
      {found === 'looking' && <p className="quiet">正在读取模型信息…</p>}
      {found && found !== 'looking' && 'offer' in found && (
        <OfferFiles offer={found.offer} onPick={(choice) => void act.sites.download(found.offer, choice).then(setRefused)} />
      )}
      {refused && <p className="bad">{refused}</p>}
    </div>
  )
}
