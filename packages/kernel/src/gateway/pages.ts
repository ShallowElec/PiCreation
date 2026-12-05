/**
 * The pages the gateway itself serves, before a person reaches a project: an invite, signed in, and why a request was
 * turned away. They share the kernel's pairing page's look and code form (`codePage.ts`).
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

/** What a signed-in device sees at the server's root. */
export function signedInPage(res: ServerResponse, person: string, server: string): void {
  sendPage(res, 200, server, `<h1>已登录</h1><p>${escape(person)}，这台设备已经登录 ${escape(server)}。</p>`)
}

/** Why a request was turned away, for a person who opened it in a browser. */
export function noticePage(res: ServerResponse, status: number, title: string, text: string): void {
  sendPage(res, status, title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`)
}
