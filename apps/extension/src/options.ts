/**
 * The options page: the sites the user decided about handing the login over for, each with 撤回, which forgets the
 * decision and gives back the access to the site's cookies, so the question comes again at the next download there.
 */
import { decisions, revoke } from './consent'
import { feedbackSettings } from './feedback'

export async function mount(root: HTMLElement, feedback?: HTMLElement): Promise<void> {
  if (feedback) void feedbackSettings(feedback)
  const rows = Object.values(await decisions()).map((decision) => {
    const row = document.createElement('li')
    const said = document.createElement('span')
    said.textContent = `${decision.name}（${decision.hosts.join('、')}）：登录信息${decision.give ? '交给' : '不交给'} ${decision.kernel}`
    const undo = document.createElement('button')
    undo.textContent = '撤回'
    undo.addEventListener('click', () => void revoke(decision.site).then(() => mount(root)))
    row.append(said, undo)
    return row
  })
  const empty = document.createElement('p')
  empty.textContent = '还没有记住任何网站的选择'
  const list = document.createElement('ul')
  list.append(...rows)
  root.replaceChildren(rows.length ? list : empty)
}
