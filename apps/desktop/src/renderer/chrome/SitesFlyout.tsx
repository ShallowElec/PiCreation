/**
 * The ✦ row's 模型网站 panel. It shows the sites of the plugins turned on: the desktop app opens one in its own window,
 * where a model page offers its files; a browser opens it in a new tab, where the browser extension sends a model to
 * the app. Below them, a model page's address pasted into the field lists the files the page offers, and the one
 * clicked is queued into the library. This is the way in where there is no site window, as in a browser.
 */
import type { SiteOffer, SiteShellRule } from '@picreation/kernel/shared/sites'
import { useRef, useState } from 'react'
import * as act from '../actions'
import type { Choice, Found } from '../actions/sites'
import { useSiteRules } from '../registry'
import { shell } from '../shell'
import type { Store } from '../store'
import { bytes } from './settings/primitives'

export function SitesFlyout({ store }: { store: Store }) {
  const { rules, problem } = useSiteRules(store)
  const [found, setFound] = useState<Found | 'looking' | null>(null)
  const [refused, setRefused] = useState<string>()
  // An answer for an address pasted before the last one would show files of a page the field no longer names.
  const asked = useRef('')
  const look = (text: string) => {
    const url = text.trim()
    if (!url) return
    asked.current = url
    setFound('looking')
    setRefused(undefined)
    void act.sites.look(url).then((answer) => asked.current === url && setFound(answer))
  }
  return (
    <>
      <h3>模型网站</h3>
      {problem && <p className="bad">{problem}</p>}
      {rules && <SiteIcons sites={rules} />}
      <input
        className="site-address"
        // Opening the panel is the step before pasting, so the paste goes straight in.
        autoFocus
        spellCheck={false}
        placeholder="粘贴模型页面地址"
        aria-label="粘贴模型页面地址"
        onPaste={(e) => look(e.clipboardData.getData('text'))}
        onKeyDown={(e) => e.key === 'Enter' && look(e.currentTarget.value)}
      />
      {found === 'looking' && <p className="quiet">正在读取模型信息…</p>}
      {found && found !== 'looking' && 'problem' in found && <p className="bad">{found.problem}</p>}
      {found && found !== 'looking' && 'offer' in found && (
        <OfferFiles offer={found.offer} onPick={(choice) => void act.sites.download(found.offer, choice).then(setRefused)} />
      )}
      {refused && <p className="bad">{refused}</p>}
    </>
  )
}

/**
 * One icon per site, named in its tooltip: a site's window in the desktop app, a new tab in a browser, where one line
 * below says the extension sends a model from there.
 */
export function SiteIcons({ sites }: { sites: readonly SiteShellRule[] }) {
  if (sites.length === 0) return <p className="quiet">启用提供模型网站的插件后，网站会列在这里</p>
  return (
    <>
      <div className="sites">
        {sites.map((site) =>
          shell ? (
            <button key={site.id} className="icon-button" aria-label={site.name} data-tip={site.name} onClick={() => act.sites.open(site)}>
              <Glyph site={site} />
            </button>
          ) : (
            <a
              key={site.id}
              className="icon-button"
              href={site.home}
              target="_blank"
              rel="noreferrer"
              aria-label={site.name}
              data-tip={site.name}
            >
              <Glyph site={site} />
            </a>
          ),
        )}
      </div>
      {!shell && <p className="quiet">在浏览器中打开网站，用扩展把模型发送到 PiCreation</p>}
    </>
  )
}

/** A site rule carries no icon, so a site shows as the first letter of its name. */
const Glyph = ({ site }: { site: SiteShellRule }) => (
  <span className="site-glyph" aria-hidden="true">
    {[...site.name][0]?.toUpperCase()}
  </span>
)

/**
 * The files of an offer to pick one from: its groups first, each a whole folder or set of parts downloaded as one
 * model, then its files.
 */
export function OfferFiles({ offer, onPick }: { offer: SiteOffer; onPick: (choice: Choice) => void }) {
  return (
    <div className="offer">
      <p className="offer-name">{offer.card.name}</p>
      {offer.groups.map((group) => (
        <button key={group.id} className="item" onClick={() => onPick({ group: group.id })}>
          <span>{`整个文件夹 · ${group.name}`}</span>
          <kbd>{[`${group.files.length} 个文件`, bytes(group.size)].filter(Boolean).join(' · ')}</kbd>
        </button>
      ))}
      {offer.files.map((file) => (
        <button key={file.id} className="item" onClick={() => onPick({ file: file.id })}>
          <span>{file.name}</span>
          <kbd>{[bytes(file.size), file.have ? '已在模型库中' : ''].filter(Boolean).join(' · ')}</kbd>
        </button>
      ))}
      {offer.groups.length === 0 && offer.files.length === 0 && <p className="quiet">这个模型页没有可下载的文件</p>}
    </div>
  )
}
