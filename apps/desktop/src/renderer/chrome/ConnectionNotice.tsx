/**
 * The page's link to its kernel when it is not whole, at the top of the page: lost while the page tries again, or
 * paused, when a server stopped the project's kernel and only opening the page again starts it.
 */
export function ConnectionNotice({ online, paused }: { online: boolean; paused: boolean }) {
  if (paused)
    return (
      <p className="offline paused" role="alert">
        这个项目已暂停
        <button type="button" onClick={() => location.reload()}>
          重新打开
        </button>
      </p>
    )
  if (!online) return <p className="offline">与内核的连接断开了，正在重连…</p>
  return null
}

/**
 * What stands in for the whole page once its project went from under it (`closed`), such as trashed by its owner on a
 * server: the sentence saying who did what, and the way back to the person's projects. The link is to the server's
 * root, which opens the project they were in last; a relative one would stay in the project that is gone.
 */
export const ProjectClosed = ({ reason }: { reason: string }) => (
  <main className="project-closed" role="alert">
    <p>{reason}</p>
    <a className="pill primary" href="/">
      回到我的项目
    </a>
  </main>
)
