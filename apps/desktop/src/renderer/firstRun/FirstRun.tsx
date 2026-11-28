/**
 * The first run, as a star map in the middle of the empty canvas: three ways to start side by side, each under its
 * star, and where pictures and models go. Several ways can be under way at once; once one can make a picture the map
 * asks for the double-click that makes one, and once a backend has made it the stars drift up into the sky with the
 * camera. Downloads go on in the background and the canvas stays usable throughout.
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { duration } from '../motion'
import { sparkle } from '../sparkle'
import { useStore, type Store } from '../store'
import { CloudPath, Folders, FoundPath, LocalPath, type Lookup } from './paths'
import { advance, CHOOSE, factsOf, type Stage } from './stage'

/** How long the stars take to drift into the sky. */
const DRIFT_MS = 1200

export function FirstRun({ store, onFirstPicture, onDone }: { store: Store; onFirstPicture(): void; onDone(): void }) {
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const downloading = useStore(store, (s) => s.downloads.downloads.some((d) => d.state === 'running'))
  const [lookup, setLookup] = useState<Lookup>()
  const [stage, setStage] = useState<Stage>(CHOOSE)
  const { cloud, local, made } = factsOf(backend, doc)

  useEffect(() => {
    let live = true
    api.firstRun().then(
      (info) => live && setLookup(info),
      (error: unknown) => live && setLookup(error instanceof Error ? error : new Error(String(error))),
    )
    return () => {
      live = false
    }
  }, [])

  const recheck = () =>
    void api
      .libraryDisk()
      .then(
        ({ free, total }) =>
          setLookup((l) => (l && !(l instanceof Error) ? { ...l, disk: { ...l.disk, freeBytes: free, totalBytes: total } } : l)),
        act.failed,
      )

  /** New models go to `dir` now: the map names it, and every plan's fit is weighed against the space left there. */
  const movedModels = (dir: string) => {
    setLookup((l) => (l && !(l instanceof Error) ? { ...l, disk: { ...l.disk, path: dir } } : l))
    recheck()
  }

  useEffect(() => setStage((s) => advance(s, { cloud, local, made })), [cloud, local, made])

  const leaving = stage.at === 'done'
  useEffect(() => {
    if (!leaving) return
    for (let i = 0; i < 3; i++) sparkle(innerWidth / 2 + (i - 1) * 320, innerHeight / 3, { count: 6, spread: 14, vy: -0.4 })
    const timer = setTimeout(onDone, duration('glide', DRIFT_MS))
    return () => clearTimeout(timer)
  }, [leaving, onDone])

  return (
    <div
      className={`first-run${leaving ? ' leaving' : ''}`}
      role="region"
      aria-label="开始使用"
      style={{ transitionDuration: `${duration('glide', DRIFT_MS)}ms` }}
    >
      {stage.at === 'gesture' ? (
        <header className="first-run-head">
          <h2>双击任意处，新建一张图</h2>
          <p>
            {stage.via === 'cloud' ? '云端平台已经可以出图。' : '本机已经可以出图。'}
            <button className="link" onClick={onFirstPicture}>
              在中间新建
            </button>
          </p>
        </header>
      ) : (
        <header className="first-run-head">
          <h2>怎样开始画第一张图？</h2>
          <p>可以同时选几种。哪个先准备好，就先用哪个。</p>
        </header>
      )}
      <div className="first-run-paths">
        <CloudPath store={store} />
        <LocalPath store={store} lookup={lookup} recheck={recheck} />
        <FoundPath store={store} lookup={lookup} />
      </div>
      <Folders store={store} lookup={lookup} movedModels={movedModels} />
      {downloading && <p className="first-run-note">下载在后台进行，期间可以继续使用画布。</p>}
    </div>
  )
}
