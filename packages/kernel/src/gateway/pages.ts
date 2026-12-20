/**
 * The pages the gateway itself serves, before a person reaches a project: an invite, a new device joining an account,
 * a project being readied or that did not open, and why a request was turned away. They share the kernel's pairing
 * page's look and code form (`codePage.ts`). Also the cookies a browser is signed in and waits to join with.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { codePage, escape, sendPage } from '../codePage'
import { JOINED_COOKIE, SIGNED_OUT, type SignedOutWhy } from '../shared/gateway'
import { PAUSED_CODE, STATUS, type ErrorCode } from '../shared/rpc'
import { LAPSE_MS } from './devices'

/** Signs a browser in with `token`, kept in cookie `name`, as long as a device lasts unseen; `secure` marks it HTTPS-only. */
export const deviceCookie = (name: string, token: string, secure: boolean): string =>
  `${name}=${token}; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Lax; Path=/; Max-Age=${LAPSE_MS / 1000}`

/**
 * Keeps a join's id and secret (`value`) in cookie `name` for the join page alone, or forgets it when `value` is empty;
 * `secure` marks it HTTPS-only.
 */
export const joinCookie = (name: string, value: string, secure: boolean): string =>
  `${name}=${value}; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Strict; Path=/join; Max-Age=${value ? 600 : 0}`

/** Marks the page a device just signed in goes to (`JOINED_COOKIE`), for a minute at most, which its script reads. */
export const joinedCookie = (secure: boolean): string => `${JOINED_COOKIE}=1;${secure ? ' Secure;' : ''} SameSite=Lax; Path=/; Max-Age=60`

/** The value of cookie `name` that `req` sent, if any. */
export const cookieOf = (header: string | undefined, name: string): string | undefined =>
  header
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1)

/**
 * An invite for `person` to the server named `server`: its code in six boxes and a name for the device; it posts to its
 * own address.
 */
export function invitePage(
  res: ServerResponse,
  {
    status = 200,
    server,
    person,
    expiresAt,
    device,
    problem,
  }: { status?: number; server: string; person: string; expiresAt: number; device: string; problem?: string },
): void {
  const hours = Math.max(1, Math.ceil((expiresAt - Date.now()) / 3_600_000))
  codePage(res, {
    status,
    title: `加入「${server}」`,
    heading: `加入「${server}」`,
    text: `这是给 ${escape(person)} 的邀请，${hours} 小时后失效。输入邀请里的 6 位邀请码。`,
    device,
    button: '加入',
    note: '服务器的所有者能看到服务器上的所有文件。',
    problem,
  })
}

/** A new device of a person who has an account: the code a signed-in device of theirs made, and the device's name. */
export function joinPage(
  res: ServerResponse,
  { status = 200, device, problem }: { status?: number; device: string; problem?: string },
): void {
  codePage(res, {
    status,
    title: '用已有账号登录',
    heading: '用已有账号登录',
    text: '在已经登录的设备上打开「设置 › 我的设备」，生成配对码，5 分钟内在这里输入。',
    action: '/join',
    device,
    button: '请求加入',
    problem,
  })
}

/**
 * A device waiting for its person to let it in; the page asks again every 2 s. Cancelling gives the join up, for a code
 * typed wrong into the wrong account or a device no one is there to approve, which would otherwise wait 5 minutes.
 */
export function waitingPage(res: ServerResponse, device: string): void {
  sendPage(
    res,
    200,
    '等待批准',
    `<h1>等待批准</h1><p>在已经登录的设备上批准「${escape(device)}」加入。</p>
<form method="post" action="/join?cancel"><button class="quiet">取消，重新输入</button></form>`,
    'setTimeout(()=>location.reload(),2000)',
  )
}

/** A project whose kernel is starting: the page asks again every 2 s, and is the project once it is ready. */
export function preparingPage(res: ServerResponse, project: string): void {
  res.setHeader('retry-after', '2')
  sendPage(res, 503, project, `<h1>正在准备这个项目</h1><p>「${escape(project)}」马上就好。</p>`, 'setTimeout(()=>location.reload(),2000)')
}

/** A project whose kernel did not start, with why and a button that starts it again at `retry`. */
export function failedPage(res: ServerResponse, project: string, why: string, retry: string): void {
  sendPage(
    res,
    503,
    project,
    `<h1>无法打开项目</h1><p>${escape(why)}</p><form action="${escape(retry)}"><input type="hidden" name="retry"><button>重试</button></form>`,
  )
}

/** Why a request was turned away, for a person who opened it in a browser, with a way on if there is one. */
function noticePage(res: ServerResponse, status: number, title: string, text: string, link?: { href: string; text: string }): void {
  const on = link ? `<p><a href="${escape(link.href)}" style="color:inherit">${escape(link.text)}</a></p>` : ''
  sendPage(res, status, title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>${on}`)
}

/** Answers `value` as JSON, never kept by a cache. */
export const json = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value))

/**
 * Turns a request away: a person in a browser reads why on a page, with `link` as a way on, and a program gets
 * `{ error, code }`. A device the server signed out (`signedOut`) is told why, which heads the page and which a
 * program's answer carries for the app to say the same.
 */
export function turnAway(
  req: IncomingMessage,
  res: ServerResponse,
  code: ErrorCode | 'unauthorized' | 'busy' | typeof PAUSED_CODE,
  text: string,
  link?: { href: string; text: string },
  signedOut?: SignedOutWhy,
): void {
  const status = code === 'unauthorized' ? 401 : code === 'busy' ? 429 : code === PAUSED_CODE ? 503 : STATUS[code]
  if (req.headers.accept?.includes('text/html'))
    return noticePage(res, status, signedOut ? SIGNED_OUT[signedOut] : status === 401 ? '需要邀请' : '无法继续', text, link)
  json(res, status, {
    error: text,
    code: code === 'unauthorized' ? 'forbidden' : code === 'busy' ? 'refused' : code,
    ...(signedOut && { signedOut }),
  })
}
