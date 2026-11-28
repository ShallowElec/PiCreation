import * as act from '../../actions'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { Group, Row, Setting } from './primitives'

export function Storage({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const project = useStore(store, (s) => s.project)
  return (
    <Group title="存储">
      <Setting store={store} id="projects" detail={<span className="path">{app.projects}</span>}>
        <button
          className="link"
          onClick={() => void act.moveProjects().then((dir) => dir && store.set({ app: { ...app, projects: dir } }), act.failed)}
        >
          更改…
        </button>
      </Setting>
      <Row
        label="当前项目"
        note="项目即此文件夹，包含 project.json 与 assets/ 中的图片。"
        detail={<span className="path">{project.dir}</span>}
      >
        {shell && (
          <button className="link" onClick={() => void shell?.reveal(project.dir).catch(act.failed)}>
            在文件夹中显示
          </button>
        )}
      </Row>
    </Group>
  )
}
