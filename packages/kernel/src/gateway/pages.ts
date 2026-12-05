/**
 * The pages the gateway itself serves, before a person reaches a project: an invite, a project being readied or that
 * did not open, and why a request was turned away. They share the kernel's pairing page's look and code form (`codePage.ts`).
 */
import type { ServerResponse } from 'node:http'
import { codePage, escape, sendPage } from '../codePage'

/** An invite for `person`: its code in six boxes and a name for the device; it posts to its own address. */
export function invitePage(
  res: ServerResponse,
  {
    status = 200,
    person,
    expiresAt,
    device,
    problem,
  }: { status?: number; person: string; expiresAt: number; device: string; problem?: string },
): void {
  const hours = Math.max(1, Math.ceil((expiresAt - Date.now()) / 3_600_000))
  codePage(res, {
    status,
    title: '加入 PiCreation 服务器',
    heading: '加入 PiCreation 服务器',
    text: `这是给 ${escape(person)} 的邀请，${hours} 小时后失效。输入邀请里的六位验证码。`,
    device,
    button: '加入',
    note: '服务器的所有者能看到服务器上的所有文件。',
    problem,
  })
}

/** A project whose kernel is starting: the page asks again every 2 s, and is the project once it is ready. */
export function preparingPage(res: ServerResponse, project: string): void {
  res.setHeader('retry-after', '2')
  sendPage(res, 503, project, `<h1>正在准备这个项目</h1><p>${escape(project)} 马上就好。</p>`, 'setTimeout(()=>location.reload(),2000)')
}

/** A project whose kernel did not start, with why and a button that starts it again at `retry`. */
export function failedPage(res: ServerResponse, project: string, why: string, retry: string): void {
  sendPage(
    res,
    503,
    project,
    `<h1>项目没能打开</h1><p>${escape(why)}</p><form action="${escape(retry)}"><input type="hidden" name="retry"><button>重试</button></form>`,
  )
}

/** Why a request was turned away, for a person who opened it in a browser. */
export function noticePage(res: ServerResponse, status: number, title: string, text: string): void {
  sendPage(res, status, title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`)
}
