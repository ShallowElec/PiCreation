/**
 * The small pages a browser is shown before it may reach the app: the kernel's pairing page and the gateway's invite,
 * signed-in and notice pages. They share one look and one form for a six-digit code, and work without their script.
 */
import type { ServerResponse } from 'node:http'

const STYLE = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0c0a;color:#e8e2d6;font:15px/1.7 system-ui,sans-serif}
main{width:100%;max-width:360px;padding:24px;box-sizing:border-box}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0 0 20px;color:#a59f94}
input,button{box-sizing:border-box;border:0;border-radius:8px;font:inherit;color:inherit}input{background:#1d1a16}
.code{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:20px}.code input{height:56px;min-width:0;text-align:center;font-size:24px}
label{display:block;font-size:13px;color:#a59f94}#name{width:100%;height:44px;padding:0 12px;margin:4px 0 20px}
button{width:100%;height:44px;background:#e8e2d6;color:#0e0c0a;font-weight:600;cursor:pointer}.note{margin:16px 0 0;font-size:13px}.problem{margin:16px 0 0;color:#e89a84}
button.quiet{background:#1d1a16;color:#e8e2d6;font-weight:400}`

/**
 * Moves between the code's boxes, by typing, Backspace and ←/→, and spreads a pasted or filled-in code over them. A box
 * is selected as it takes the focus, and a digit typed into a box that holds one takes its place even where the caret
 * was put after it: the box's value would be both digits, which would spill the new one into the next box.
 */
const CODE_SCRIPT = `const boxes=[...document.querySelectorAll('.code input')];boxes.forEach((box,i)=>{
box.addEventListener('focus',()=>box.select());
box.addEventListener('input',(e)=>{const typed=e.inputType==='insertText'&&e.data?e.data:box.value;
const digits=typed.replace(/\\D/g,'').slice(0,6-i);if(!digits){box.value=box.value.replace(/\\D/g,'').slice(0,1);return}
[...digits].forEach((d,j)=>{boxes[i+j].value=d});boxes[Math.min(i+digits.length,5)].focus()});
box.addEventListener('keydown',(e)=>{const to=e.key==='ArrowLeft'||(e.key==='Backspace'&&!box.value)?i-1:e.key==='ArrowRight'?i+1:-1;
if(boxes[to]){e.preventDefault();boxes[to].focus()}})})`

/** Names come from the owner and the people they invite; nothing they hold may become markup. */
export const escape = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Sends `main`, which the caller has already escaped, as a page in the shared look. */
export function sendPage(res: ServerResponse, status: number, title: string, main: string, script = ''): void {
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>${STYLE}</style><main>${main}</main>${script && `<script>${script}</script>`}</html>`
  res
    .writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // Another site may not frame a page and have a person type a code into it unawares, and an invite's link may not
      // leave it in a referrer. The page's own form still names where it was posted from: under `no-referrer` a browser
      // sends `Origin: null`, which a server refuses as it would another site's.
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      'referrer-policy': 'same-origin',
    })
    .end(html)
}

/**
 * A page asking for a six-digit code and the device's name: one box to a digit, posted to `action` (the page's own
 * address when absent). `text` and `note` are markup the caller has escaped; the rest is escaped here.
 */
export function codePage(
  res: ServerResponse,
  page: {
    status?: number
    title: string
    heading: string
    text: string
    action?: string
    device: string
    button: string
    note?: string
    problem?: string
  },
): void {
  const boxes = Array.from(
    { length: 6 },
    (_, i) =>
      `<input name="code" inputmode="numeric" pattern="[0-9]" required aria-label="第 ${i + 1} 位"${i ? '' : ' autocomplete="one-time-code" autofocus'}>`,
  ).join('')
  sendPage(
    res,
    page.status ?? 200,
    page.title,
    `<h1>${escape(page.heading)}</h1><p>${page.text}</p>
<form method="post"${page.action ? ` action="${escape(page.action)}"` : ''}><div class="code">${boxes}</div>
<label for="name">设备名称</label><input id="name" name="name" maxlength="40" value="${escape(page.device)}">
<button>${escape(page.button)}</button></form>${page.note ? `<p class="note">${page.note}</p>` : ''}${page.problem ? `<p class="problem" role="alert">${escape(page.problem)}</p>` : ''}`,
    CODE_SCRIPT,
  )
}
