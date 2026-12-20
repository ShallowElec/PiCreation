/**
 * 数据位置: where the person's projects are and, for whoever manages the machine, where the models the app downloads go,
 * each with the way to change it, then the open project's folder. Once the projects folder changed, the projects left
 * in the one before can be brought along, except on a server, whose gateway knows each person's projects by folder.
 */
import { useState } from 'react'
import { api } from '../../bridge'
import * as act from '../../actions'
import { shownPath } from '../../labels'
import { Reveal } from '../Reveal'
import { holds, useStore, type Store } from '../../store'
import { Group, Row, Setting } from './primitives'

/** The projects the folder before still holds, which 移过来 brings into the new one. */
interface Left {
  from: string
  to: string
  dirs: string[]
}

export function Storage({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const project = useStore(store, (s) => s.project)
  const root = useStore(store, (s) => s.principal.root)
  const onServer = useStore(store, (s) => s.server !== undefined)
  // The app's own models folder is the machine's, which only whoever manages it sees and moves.
  const models = useStore(store, (s) => (holds(s, 'admin') ? s.models.folders.find((f) => f.own)?.path : undefined))
  const [left, setLeft] = useState<Left | null>(null)
  const [moving, setMoving] = useState(false)
  const change = async () => {
    // Listed before the change: a project of the folder before that was never opened is not listed once it changed.
    const before = onServer ? [] : await api.listProjects()
    const dir = await act.moveProjects()
    if (!dir || dir === app.projects) return
    store.set({ app: { ...app, projects: dir } })
    const dirs = before.filter((p) => !p.elsewhere && !p.open && !p.missing).map((p) => p.dir)
    setLeft(dirs.length ? { from: app.projects, to: dir, dirs } : null)
  }
  // The row stays, busy, while its projects move, which across disks takes as long as copying them, so a second press
  // moves nothing twice. It goes once they moved, unless the folder changed again meanwhile, and stays to try again when
  // moving failed.
  const bring = (them: Left) => {
    setMoving(true)
    act
      .bringProjects(them.dirs, them.from, them.to)
      .then(() => setLeft((now) => (now === them ? null : now)), act.failed)
      .finally(() => setMoving(false))
  }
  return (
    <Group title="数据位置">
      <Setting
        store={store}
        id="projects"
        {...(onServer && { note: '更改后，已有项目保留在原位置。' })}
        detail={<span className="path">{shownPath(app.projects, root)}</span>}
      >
        <button className="link" onClick={() => void change().catch(act.failed)}>
          更改…
        </button>
      </Setting>
      {left && (
        <Row
          label="原位置的项目"
          note={`原来的文件夹里还有 ${left.dirs.length} 个项目。`}
          detail={<span className="path">{shownPath(left.from, root)}</span>}
        >
          {moving ? (
            <span className="quiet">正在移动…</span>
          ) : (
            <button className="link" onClick={() => bring(left)}>
              移过来
            </button>
          )}
        </Row>
      )}
      {models !== undefined && (
        <Setting store={store} id="modelsFolder" detail={<span className="path">{shownPath(models, root)}</span>}>
          <button className="link" onClick={() => void act.models.downloadInto()}>
            更改…
          </button>
        </Setting>
      )}
      <Row
        label="当前项目"
        note="项目即此文件夹，包含 project.json 与 assets/ 中的图片。"
        detail={<span className="path">{shownPath(project.dir, root)}</span>}
      >
        <Reveal path={project.dir} link="link" />
      </Row>
    </Group>
  )
}
