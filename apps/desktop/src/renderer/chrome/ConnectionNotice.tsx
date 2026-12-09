import type { ReactNode } from 'react'
import { backToLocal } from '../shell'

/**
 * The page's link to its kernel when it is not whole, at the top of the page: lost while the page tries again, with
 * the way to try at once (`reconnect`), or paused, when a server stopped the project's kernel and only opening the page
 * again starts it.
 */
export function ConnectionNotice({ online, paused, reconnect }: { online: boolean; paused: boolean; reconnect(): void }) {
  if (paused)
    return (
      <p className="offline" role="alert">
        这个项目已暂停
        <button type="button" onClick={() => location.reload()}>
          重新打开
        </button>
      </p>
    )
  if (!online)
    return (
      <p className="offline" role="status">
        连接已断开，正在重连…
        <button type="button" onClick={reconnect}>
          立即重连
        </button>
      </p>
    )
  return null
}

/** What stands in for the whole page once it cannot go on: the sentence saying why, and the one way on. */
const PageGone = ({ reason, children }: { reason: string; children: ReactNode }) => (
  <main className="page-gone" role="alert">
    <p>{reason}</p>
    {children}
  </main>
)

/**
 * The page once its project went from under it (`closed`), such as trashed by its owner on a server, and the way back
 * to the person's projects. The link is to the server's root, which opens the project they were in last; a relative
 * one would stay in the project that is gone.
 */
export const ProjectClosed = ({ reason }: { reason: string }) => (
  <PageGone reason={reason}>
    <a className="pill primary" href="/">
      回到我的项目
    </a>
  </PageGone>
)

/**
 * The page once its device was signed out, as by removing it in 我的设备. In a browser the root is where a device signs
 * in: a server's asks for an invite or a code from another device, a desktop's kernel for a pairing code. A desktop
 * window on a server goes back to 本机 instead: it sends the server's token, now revoked, with every request, so no
 * sign-in at the server's root would let it back.
 */
export function SignedOut() {
  const back = backToLocal
  return (
    <PageGone reason="此设备已退出登录">
      {back ? (
        <button type="button" className="pill primary" onClick={() => void back()}>
          回到本机
        </button>
      ) : (
        <a className="pill primary" href="/">
          重新登录
        </a>
      )}
    </PageGone>
  )
}

/** The page when it could not reach its kernel to start, with why: trying again is loading it again. */
export const StartFailed = ({ reason }: { reason: string }) => (
  <PageGone reason={reason}>
    <button type="button" className="pill primary" onClick={() => location.reload()}>
      重试
    </button>
  </PageGone>
)
