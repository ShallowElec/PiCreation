/**
 * The first run, as a star map in the middle of the empty canvas: three ways to start side by side, each under its
 * star, and where pictures and models go. Several ways can be under way at once; once one can make a picture the map
 * asks for the double-click that makes one, and once anything is on the canvas the stars drift up into the sky with
 * the camera. Downloads go on in the background and the canvas stays usable throughout. Beside the folders, the sample
 * board the app came with opens as a project of its own, to look at and play with before anything can run.
 *
 * A member of a server is asked neither about this machine nor where things go: the server's engines, models and
 * folders are its owner's, and the member's projects have their place on it. The server leads their map, with what it
 * runs and what its owner charges, and their own cloud keys are the other way. The owner is asked about the server's
 * engines and finds, but not where things go: its folders are kept per account, and 设置 › 通用 moves them.
 *
 * A start downloaded from the map is waited on by a new picture in the middle of the canvas, whose card shows it come
 * in and runs once it can (`awaitingStart`).
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import * as icon from '../icons'
import { duration } from '../motion'
import { sparkle } from '../sparkle'
import { holds, useStore, type Store } from '../store'
import { CloudPath, Folders, FoundPath, LocalPath, ServerPath, useLookup } from './paths'
import { useOpenSample } from './sample'
import { advance, CHOOSE, cloudVerdict, factsOf, type Stage } from './stage'
import { awaitStart } from './start'

/** How long the stars take to drift into the sky. */
const DRIFT_MS = 1200

export function FirstRun({
  store,
  onFirstPicture,
  onDone,
  onImport,
}: {
  store: Store
  onFirstPicture(): void
  onDone(): void
  onImport?(): void
}) {
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const downloading = useStore(store, (s) => s.downloads.downloads.some((d) => d.state === 'running'))
  const server = useStore(store, (s) => s.server?.role)
  const member = server === 'member'
  // The sample board opens as a project of one's own, which an editor of someone else's projects may not make.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const { lookup, setLookup, recheck } = useLookup()
  const [stage, setStage] = useState<Stage>(CHOOSE)
  const [setup, setSetup] = useState(false)
  const sample = useOpenSample()
  const { cloud, local, begun } = factsOf(backend, doc)
  const cloudReady = cloudVerdict(backend) === 'ready'
  // 推荐 goes to this machine only where a plan fits it or a model runs here already; elsewhere it can do little, and
  // the cloud is the way to take. Neither is named until the machine has been looked at, so the tag does not move.
  const known = lookup !== undefined && !(lookup instanceof Error)
  const localFits = local || (known && lookup.plans.length > 0)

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
          <h2>开始创作</h2>
          <p>先做内容；图片生成可稍后配置。</p>
        </header>
      )}
      <div className="first-run-actions" aria-label="创作方式">
        <button onClick={() => store.set({ workspace: 'script' })}>写剧本</button>
        <button onClick={() => store.set({ workspace: 'board' })}>从分镜开始</button>
        <button disabled={!onImport} onClick={onImport}>
          导入图片或视频
        </button>
        <button onClick={() => store.set({ workspace: 'edit' })}>开始剪辑</button>
        <button onClick={onFirstPicture}>生成图片</button>
      </div>
      <p className="first-run-note">剧本、分镜、素材和剪辑不需要模型。</p>
      <button className="first-run-more" aria-expanded={setup} onClick={() => setSetup((shown) => !shown)}>
        配置图片生成
      </button>
      <div hidden={!setup} className="first-run-setup">
        <div className="first-run-paths">
          {member && <ServerPath store={store} />}
          <CloudPath store={store} recommended={!member && known && !localFits} />
          {!member && (
            <LocalPath
              store={store}
              lookup={lookup}
              recheck={recheck}
              recommended={localFits}
              started={(ask) => {
                onFirstPicture()
                awaitStart(store, ask)
              }}
            />
          )}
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
      </div>
      {downloading && <p className="first-run-note">下载在后台进行，期间可以继续使用画布。</p>}
    </div>
  )
}
