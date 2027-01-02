import { ASK_OWNER, SIGNED_OUT } from '@picreation/kernel/shared/gateway'
import { useState, type ReactNode } from 'react'
import type { Worded } from '@picreation/kernel/shared/reason'
import { wordsOf } from '../../shared/failure'
import type { SignedOutFor } from '../bridge'
import { Said } from '../said'
import { signOut } from '../shell'
import { reopen, useUnsavedWords } from '../unsaved'
import { CopyWords } from './CopyWords'
import { LeaveQuestion } from './LeaveQuestion'

/** The error boundary has no toast host, so keep recovery beside the button that failed. */
function Reopen({ paused = false }: { paused?: boolean }) {
  const [problem, setProblem] = useState('')
  const open = () => {
    setProblem('')
    void reopen().catch((error: unknown) => {
      const name = error instanceof Error || error instanceof DOMException ? error.name : ''
      if (name === 'SecurityError') setProblem('浏览器已阻止暂存，请允许站点存储后重试')
      else if (name === 'QuotaExceededError') setProblem('浏览器存储空间不足，请释放空间后重试')
      else setProblem(`${wordsOf(error, '无法暂存改动').message}，请检查浏览器存储后重试`)
    })
  }
  return (
    <>
      {problem ? <span>{problem}</span> : paused && '这个项目已暂停'}
      <button type="button" className={paused ? undefined : 'pill primary'} onClick={open}>
        {paused ? '重新打开' : '重新载入'}
      </button>
      {paused && problem && <CopyWords className="pill" />}
    </>
  )
}

/**
 * The page's link to its kernel when it is not whole, at the top of the page: lost while the page tries again, with
 * the way to try at once (`reconnect`), or paused, when a server stopped the project's kernel and only opening the page
 * again starts it.
 */
export function ConnectionNotice({ online, paused, reconnect }: { online: boolean; paused: boolean; reconnect(): void }) {
  if (paused)
    return (
      <p className="offline" role="alert">
        <Reopen paused />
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

/**
 * What stands in for the whole page once it cannot go on: the sentence saying why, and the one way on. The words typed
 * that are not saved can be taken along.
 */
function PageGone({ reason, children }: { reason: string; children: ReactNode }) {
  const isUnsaved = useUnsavedWords() !== ''
  return (
    <main className="page-gone" role="alert">
      <p>
        {reason}
        {isUnsaved && '，有修改没有保存'}
      </p>
      {children}
      <CopyWords className="pill" />
    </main>
  )
}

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
 * The page once its device was signed out (`why`), as by removing it in 我的设备 or the owner removing it or disabling
 * or deleting its person in 成员. A browser on a server (`server`) pairs again at the gateway's join page, from a device
 * of the person's still signed in; with none left, or the account disabled or deleted, only the owner can let them back.
 * One on a desktop's kernel signs in at the root, which asks for a pairing code. A desktop window on a server goes back
 * to 本机 instead, forgetting the server as 移除 does: it sends the server's token, now revoked, with every request, so
 * no sign-in at the server would let it back, and kept in 服务器 the server would only show this again.
 */
export function SignedOut({ server, why: said }: { server: boolean; why: SignedOutFor }) {
  const why = said === 'unsaid' ? 'removed' : said
  const leave = signOut
  if (leave)
    return (
      <PageGone reason={SIGNED_OUT[why]}>
        <button type="button" className="pill primary" onClick={() => void leave()}>
          回到本机
        </button>
      </PageGone>
    )
  if (!server)
    return (
      <PageGone reason="此设备已退出登录">
        <a className="pill primary" href="/">
          重新登录
        </a>
      </PageGone>
    )
  return why === 'removed' ? (
    <PageGone reason={SIGNED_OUT.removed}>
      <a className="pill primary" href="/join">
        重新配对
      </a>
    </PageGone>
  ) : (
    <PageGone reason={SIGNED_OUT[why]}>
      <p>{ASK_OWNER}</p>
    </PageGone>
  )
}

/** The page when it could not reach its kernel to start, with why: trying again is loading it again. */
export const StartFailed = ({ why }: { why: Worded }) => (
  <PageGone reason={why.message}>
    <button type="button" className="pill primary" onClick={() => location.reload()}>
      重试
    </button>
    <Said text={why.detail} />
  </PageGone>
)

/** The page once an error took all of it, `error` its own words. What waits to be saved is kept, and goes on once loaded. */
export const PageFailed = ({ error }: { error: string }) => (
  <>
    <PageGone reason="PiCreation 出错了">
      <Reopen />
      <Said text={error} />
    </PageGone>
    <LeaveQuestion />
  </>
)
