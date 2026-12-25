/**
 * What the model sites say of one model in the library, under its name: the newer version its site has, with 更新;
 * for a model from no site, 从网站识别, which shows what a site found before anything is changed; and its page there.
 */
import type { LibraryEntry, ModelUpdate } from '@picreation/kernel/shared/models'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { SiteOffer } from '@picreation/kernel/shared/sites'
import { useState } from 'react'
import * as act from '../../actions'
import { Said } from '../../said'
import { Status } from '../../ui/labels'
import { OfferFiles } from './SiteFinder'

/** What the row shows below the links: a site being asked, the files to update from, what was found, or why not. */
type Shown = 'asking' | { pick: SiteOffer } | { found: SiteOffer } | { problem: Worded } | null

export function ModelSiteInfo({ model, update }: { model: LibraryEntry; update?: ModelUpdate | undefined }) {
  const [shown, setShown] = useState<Shown>(null)
  const { source } = model
  const ask = <T,>(asked: Promise<T>, then: (answer: T) => Shown) => {
    setShown('asking')
    void asked.then((answer) => setShown(then(answer)))
  }
  const refusedOrDone = (refused: Worded | undefined): Shown => (refused ? { problem: refused } : null)
  // A folder has no hash to be found by, and a model from a site is already known there.
  const identifiable = !source.siteId && model.format !== 'folder'
  if (!update && !identifiable && !source.page) return null
  return (
    <>
      <span className="links">
        {update && (
          <>
            <Status tone="info">可更新</Status>
            <button
              className="link"
              onClick={() =>
                ask(act.sites.update(model, update.page), (r) => ('queued' in r ? null : 'offer' in r ? { pick: r.offer } : r))
              }
            >
              更新
            </button>
          </>
        )}
        {identifiable && (
          <button
            className="link quiet-link"
            onClick={() => ask(act.sites.identify(model), (r) => ('offer' in r ? { found: r.offer } : r))}
          >
            从网站识别
          </button>
        )}
        {source.page && (
          <a className="link quiet-link" href={source.page} target="_blank" rel="noreferrer">
            {source.site ? `在 ${source.site} 查看` : '来源页面'}
          </a>
        )}
      </span>
      {shown === 'asking' && <small>正在询问网站…</small>}
      {shown && shown !== 'asking' && 'problem' in shown && (
        <>
          <small className="bad">{shown.problem.message}</small>
          <Said text={shown.problem.detail} />
        </>
      )}
      {shown && shown !== 'asking' && 'pick' in shown && (
        <OfferFiles offer={shown.pick} onPick={(choice) => ask(act.sites.download(shown.pick, choice), refusedOrDone)} />
      )}
      {shown && shown !== 'asking' && 'found' in shown && (
        <Identified
          offer={shown.found}
          onAdopt={() => ask(act.sites.adopt(model, shown.found), refusedOrDone)}
          onReject={() => setShown(null)}
        />
      )}
    </>
  )
}

/** What a site says a model is, to take or turn down: nothing is changed before 采用. */
export function Identified({ offer, onAdopt, onReject }: { offer: SiteOffer; onAdopt: () => void; onReject: () => void }) {
  const { card } = offer
  return (
    <div className="identified">
      <span className="library-name">{card.name}</span>
      {card.triggerWords?.length ? <small>{`触发词：${card.triggerWords.join('、')}`}</small> : null}
      <span className="links">
        <button className="link" onClick={onAdopt}>
          采用
        </button>
        <button className="link quiet-link" onClick={onReject}>
          忽略
        </button>
        <a className="link quiet-link" href={offer.page} target="_blank" rel="noreferrer">
          查看页面
        </a>
        {card.cover && (
          <a className="link quiet-link" href={card.cover} target="_blank" rel="noreferrer">
            查看封面
          </a>
        )}
      </span>
    </div>
  )
}
