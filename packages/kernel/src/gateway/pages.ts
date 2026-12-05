/**
 * The pages the gateway itself serves, before a person reaches a project: an invite, signed in, and why a request was
 * turned away. They look like the kernel's pairing page (`http.ts`) and, like it, work without their script.
 */
import type { ServerResponse } from 'node:http'

const STYLE = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0c0a;color:#e8e2d6;font:15px/1.7 system-ui,sans-serif}
main{width:100%;max-width:360px;padding:24px;box-sizing:border-box}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0 0 20px;color:#a59f94}
input,button{box-sizing:border-box;border:0;border-radius:8px;font:inherit;color:inherit}input{background:#1d1a16}
.code{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:20px}.code input{height:56px;min-width:0;text-align:center;font-size:24px}
label{display:block;font-size:13px;color:#a59f94}#name{width:100%;height:44px;padding:0 12px;margin:4px 0 20px}
button{width:100%;height:44px;background:#e8e2d6;color:#0e0c0a;font-weight:600;cursor:pointer}.note{margin:16px 0 0;font-size:13px}.problem{margin:16px 0 0;color:#e89a84}`

/** Moves between the code's boxes and spreads a pasted code over them. */
const CODE_SCRIPT = `const boxes=[...document.querySelectorAll('.code input')];boxes.forEach((box,i)=>{
box.addEventListener('input',()=>{const digits=box.value.replace(/\\D/g,'').slice(0,6-i);box.value='';
[...digits].forEach((d,j)=>{boxes[i+j].value=d});if(digits)boxes[Math.min(i+digits.length,5)].focus()});
box.addEventListener('keydown',(e)=>{if(e.key==='Backspace'&&!box.value&&i)boxes[i-1].focus()})})`

/** Names come from the owner and the people they invite; nothing they hold may become markup. */
const escape = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

function send(res: ServerResponse, status: number, title: string, main: string, script = ''): void {
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>${STYLE}</style><main>${main}</main>${script && `<script>${script}</script>`}</html>`
  res
    .writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // Another site may not frame a page and have a person type a code into it unawares, and the invite's link may not
      // leave it in a referrer.
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
    })
    .end(html)
}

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
  const boxes = Array.from(
    { length: 6 },
    (_, i) =>
      `<input name="code" inputmode="numeric" pattern="[0-9]" required aria-label="第 ${i + 1} 位"${i ? '' : ' autocomplete="one-time-code" autofocus'}>`,
  ).join('')
  send(
    res,
    status,
    '加入 PiCreation 服务器',
    `<h1>加入 PiCreation 服务器</h1><p>这是给 ${escape(person)} 的邀请，${hours} 小时后失效。输入邀请里的六位验证码。</p>
<form method="post"><div class="code">${boxes}</div>
<label for="name">设备名称</label><input id="name" name="name" maxlength="40" value="${escape(device)}">
<button>加入</button></form><p class="note">服务器的所有者能看到服务器上的所有文件。</p>${problem ? `<p class="problem" role="alert">${escape(problem)}</p>` : ''}`,
    CODE_SCRIPT,
  )
}

/** What a signed-in device sees at the server's root. */
export function signedInPage(res: ServerResponse, person: string, server: string): void {
  send(res, 200, server, `<h1>已登录</h1><p>${escape(person)}，这台设备已经登录 ${escape(server)}。</p>`)
}

/** Why a request was turned away, for a person who opened it in a browser. */
export function noticePage(res: ServerResponse, status: number, title: string, text: string): void {
  send(res, status, title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`)
}
