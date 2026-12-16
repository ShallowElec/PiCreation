/**
 * The first run, as a star map in the middle of the empty canvas: three ways to start side by side, each under its
 * star, and where pictures and models go. Several ways can be under way at once; once one can make a picture the map
 * asks for the double-click that makes one, and once anything is on the canvas the stars drift up into the sky with
 * the camera. Downloads go on in the background and the canvas stays usable throughout. Beside the folders, the sample
 * board the app came with opens as a project of its own, to look at and play with before anything can run.
 *
 * A member of a server is asked neither about this machine nor where things go: the server's engines, models and
 * folders are its owner's, and the member's projects have their place on it. Their ways to start are the cloud's and
 * the models the owner made ready on the server, which their card lists once there are any. The
 * owner is asked about the server's engines and finds, but not where things go: its folders are kept per account, and
 * 设置 › 通用 moves them.
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import * as icon from '../icons'
import { duration } from '../motion'
import { sparkle } from '../sparkle'
import { holds, useStore, type Store } from '../store'
import { CloudPath, Folders, FoundPath, LocalPath, ServerModels, type Lookup } from './paths'
import { useOpenSample } from './sample'
import { advance, CHOOSE, cloudVerdict, factsOf, type Stage } from './stage'

/** How long the stars take to drift into the sky. */
const DRIFT_MS = 1200

export function FirstRun({ store, onFirstPicture, onDone }: { store: Store; onFirstPicture(): void; onDone(): void }) {
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const downloading = useStore(store, (s) => s.downloads.downloads.some((d) => d.state === 'running'))
  const server = useStore(store, (s) => s.server?.role)
  const member = server === 'member'
  // The sample board opens as a project of one's own, which an editor of someone else's projects may not make.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const [lookup, setLookup] = useState<Lookup>()
  const [stage, setStage] = useState<Stage>(CHOOSE)
  const sample = useOpenSample()
  const { cloud, local, begun } = factsOf(backend, doc)
  const cloudReady = cloudVerdict(backend) === 'ready'
  // 推荐 goes to this machine only where a plan fits it or a model runs here already; elsewhere it can do little, and
  // the cloud is the way to take. Neither is named until the machine has been looked at, so the tag does not move.
  const known = lookup !== undefined && !(lookup instanceof Error)
  const localFits = local || (known && lookup.plans.length > 0)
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

  /** The projects are on another folder now, maybe on another disk, whose space the map reads again. */
  const movedProjects = () =>
    void api.firstRun().then(({ projectsDisk }) => setLookup((l) => (l && !(l instanceof Error) ? { ...l, projectsDisk } : l)), act.failed)

  useEffect(() => setStage((s) => advance(s, { cloud, local, begun })), [cloud, local, begun])

  // While the map is up it says what can run, which the 引擎与平台 icon then does not repeat with its mark.
  useEffect(() => {
    store.set({ firstRun: true })
    return () => store.set({ firstRun: false })
  }, [store])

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
          <h2>双击新建图片</h2>
          <p>
            {stage.via === 'local' ? (server ? '服务器已就绪' : '本机已就绪') : cloudReady ? '云端平台已就绪' : '密钥未验证，可以先试一张'}
            <button className="link" onClick={onFirstPicture}>
              在中间新建
            </button>
          </p>
        </header>
      ) : (
        <header className="first-run-head">
          <h2>怎样开始画第一张图？</h2>
          {!member && <p>可以同时选几种。哪个先准备好，就先用哪个。</p>}
        </header>
      )}
      <div className="first-run-paths">
        <CloudPath store={store} recommended={!member && known && !localFits} />
        {member ? <ServerModels store={store} /> : <LocalPath store={store} lookup={lookup} recheck={recheck} recommended={localFits} />}
        {!member && <FoundPath store={store} lookup={lookup} />}
      </div>
      <div className="first-run-foot">
        {!server && <Folders store={store} lookup={lookup} movedModels={movedModels} movedProjects={movedProjects} />}
        {mayOwn && lookup && !(lookup instanceof Error) && lookup.sampleBoard && (
          <button className="first-run-sample" disabled={sample.opening} onClick={sample.open}>
            <icon.Sheet />
            打开示例项目
          </button>
        )}
      </div>
      {downloading && <p className="first-run-note">下载在后台进行，期间可以继续使用画布。</p>}
    </div>
  )
}
