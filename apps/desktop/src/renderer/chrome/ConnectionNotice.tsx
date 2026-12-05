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
