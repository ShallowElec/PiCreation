/**
 * 数据位置: where the person's projects are and, for whoever manages the machine, where the models the app downloads go,
 * each with the way to change it, then the open project's folder. Once the projects folder changed, the projects left
 * in the one before can be brought along, except on a server, whose gateway knows each person's projects by folder.
 */
import { useEffect, useState } from 'react'
import { api } from '../../bridge'
import * as act from '../../actions'
import { Close, IconButton } from '../../icons'
import { shownPath } from '../../labels'
import { Reveal } from '../Reveal'
import { holds, useStore, type Store } from '../../store'
import { Group, Row, Setting } from './primitives'

export function Storage({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const project = useStore(store, (s) => s.project)
  const root = useStore(store, (s) => s.principal.root)
  const onServer = useStore(store, (s) => s.server !== undefined)
  // The projects folder before the last change, kept in the preferences so its row outlasts 设置 and a restart.
  const former = useStore(store, (s) => (s.server === undefined ? s.preferences.formerProjects : ''))
  // The app's own models folder is the machine's, which only whoever manages it sees and moves.
  const models = useStore(store, (s) => (holds(s, 'admin') ? s.models.folders.find((f) => f.own)?.path : undefined))
  // The projects the folder before holds, looked for each time 设置 shows it and once some moved; a folder that holds
  // none is forgotten. The open project stays where it is, so it is not counted.
  const [left, setLeft] = useState<{ folder: string; dirs: string[] } | null>(null)
  const [looks, setLooks] = useState(0)
  const [moving, setMoving] = useState(false)
  useEffect(() => {
    if (!former) return
    let live = true
    api.projectsIn(former).then((found) => {
      if (!live) return
      if (found.length === 0) act.savePreferences(store, { formerProjects: '' })
      setLeft({ folder: former, dirs: found })
    }, act.failed)
    return () => {
      live = false
    }
  }, [store, former, looks])
  const dirs = former && left?.folder === former ? left.dirs.filter((dir) => dir !== project.dir) : []
  const change = async () => {
    const dir = await act.moveProjects()
    if (!dir || dir === app.projects) return
    store.set({ app: { ...app, projects: dir } })
    if (!onServer) act.savePreferences(store, { formerProjects: app.projects })
  }
  // The row stays, busy, while its projects move, which across disks takes as long as copying them, so a second press
  // moves nothing twice; then it shows what is left there, if anything.
  const bring = () => {
    setMoving(true)
    act
      .bringProjects(dirs, former, app.projects)
      .catch(act.failed)
      .finally(() => {
        setMoving(false)
        setLooks((n) => n + 1)
      })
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
      {dirs.length > 0 && (
        <Row
          label="原位置的项目"
          note={`原来的文件夹里还有 ${dirs.length} 个项目。`}
          detail={<span className="path">{shownPath(former, root)}</span>}
        >
          {moving ? (
            <span className="quiet">正在移动…</span>
          ) : (
            <>
              <button className="link" onClick={bring}>
                移过来
              </button>
              <IconButton label="忽略" small onClick={() => act.savePreferences(store, { formerProjects: '' })}>
                <Close size={16} />
              </IconButton>
            </>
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
