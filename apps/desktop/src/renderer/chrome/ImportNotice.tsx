/**
 * What an imported project brought and what this machine lacks for it, shown above the ✦ on the first page of that
 * project until it is closed: its pictures, the models missing, each with where it came from, and the plugins not
 * installed. A model page of a known site lists its files to download, as the ✦ 模型网站 panel does; a capture page,
 * whose files only the site's own downloads hand over, says so and offers the site's window, or in a browser the page
 * in a new tab, where the extension sends the model; only an https address of no known site opens in the browser.
 */
import type { ImportReport, NeededModel } from '@picreation/kernel/shared/api'
import { useState } from 'react'
import * as act from '../actions'
import type { Found } from '../actions/sites'
import * as icon from '../icons'
import { shell } from '../shell'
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
    setRefused(undefined)
    void act.sites.acquire(url).then(setFound)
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
      {found && found !== 'looking' && <Answer found={found} refused={setRefused} />}
      {refused && <p className="bad">{refused}</p>}
    </div>
  )
}

/** What a source's address came to: the files to pick from, or why there are none, with the site to download it on. */
function Answer({ found, refused }: { found: Found; refused(problem: string | undefined): void }) {
  if ('offer' in found)
    return <OfferFiles offer={found.offer} onPick={(choice) => void act.sites.download(found.offer, choice).then(refused)} />
  const { capture } = found
  return (
    <>
      <p className="bad">{found.problem}</p>
      {capture &&
        (shell ? (
          <button className="link" onClick={() => act.sites.open(capture.site)}>
            打开 {capture.site.name}
          </button>
        ) : (
          // A browser has no site window; the page is on the site's hosts, so https.
          <a className="link" href={capture.page} target="_blank" rel="noreferrer">
            打开 {capture.site.name}
          </a>
        ))}
    </>
  )
}
