import type { FeedbackCommand, FeedbackView } from '@picreation/kernel/shared/calls/feedback'
import { kernel, pairing, type Pairing } from './kernel'

const notice =
  '感谢你帮助改进 PiCreation。确认开启后，扩展会通过配对的内核向 shitfind.com 发送故障摘要。不会上传网页地址、模型、登录信息等敏感数据。可随时在扩展选项中关闭。'

function button(text: string, click: () => void) {
  const element = document.createElement('button')
  element.textContent = text
  element.onclick = click
  return element
}
function choice(root: HTMLElement, text: string, checked = false) {
  const label = document.createElement('label')
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.checked = checked
  label.append(input, text)
  root.append(label)
  return input
}

function consent(root: HTMLElement, view: FeedbackView, change: (value: boolean) => void) {
  root.append(notice)
  const enabled = choice(root, '自动发送扩展故障诊断', view.enabled ?? true)
  root.append(
    button('确认选择', () => change(enabled.checked)),
    button(view.enabled ? '关闭诊断' : '不分享', () => change(false)),
  )
}

/** Read the grant in parallel with the lookup. A choice made later cannot retroactively authorise this lookup. */
export function sharing(paired: Pairing, root?: HTMLElement, kind: 'extension_failed' | 'extension_queue_failed' = 'extension_failed') {
  const { feedback } = kernel(paired)
  function show(view: FeedbackView) {
    if (!root) return
    const link = document.createElement('a')
    link.href = 'options.html'
    link.target = '_blank'
    link.textContent = '反馈问题与诊断设置'
    root.replaceChildren()
    if (view.configured && view.enabled === null)
      consent(root, view, (enabled) => {
        void feedback({ action: 'consent', enabled }).then(show, () => root.prepend('未能保存，请重新打开扩展。'))
      })
    root.append(link)
  }
  const grant = feedback({ action: 'info' }).then(
    (view) => {
      show(view)
      return view.lease
    },
    () => undefined,
  )
  return () =>
    void grant.then((lease) => {
      if (lease) void feedback({ action: 'failure', kind, lease }).catch(() => undefined)
    })
}

export async function feedbackSettings(root: HTMLElement) {
  const paired = await pairing()
  const github = document.createElement('a')
  github.textContent = '在 GitHub 公开反馈'
  github.href = 'https://github.com/ShallowElec/PiCreation/issues/new/choose'
  github.target = '_blank'
  github.rel = 'noreferrer'
  if (!paired) return root.replaceChildren('配对后可使用应用内反馈。', github)
  const { feedback } = kernel(paired)
  const note = document.createElement('p')
  note.setAttribute('role', 'status')
  let busy = false
  async function run(command: FeedbackCommand) {
    if (busy) return
    busy = true
    root.inert = true
    try {
      const view = await feedback(command)
      if (!view.configured) return root.replaceChildren('无法读取反馈设置，扩展不会收集或发送诊断。请重启 PiCreation 后重试。', github)
      draw(view)
      note.textContent = command.action === 'send' ? '已提交，感谢你的反馈。' : command.action === 'consent' ? '已保存诊断选择。' : ''
    } catch (error) {
      note.textContent = error instanceof Error ? error.message : '无法完成操作，请重试。'
    } finally {
      root.inert = false
      busy = false
    }
  }

  const message = document.createElement('textarea')
  message.placeholder = '描述遇到的问题或建议，请勿填写敏感信息'
  const category = document.createElement('select')
  category.setAttribute('aria-label', '反馈类型')
  for (const [name, value] of [
    ['问题', 'bug'],
    ['建议', 'idea'],
    ['其他', 'other'],
  ] as const)
    category.add(new Option(name, value))
  const extra = document.createElement('div')
  const logs = choice(extra, '故障摘要')
  const system = choice(extra, '运行环境')
  const incident = choice(extra, '最近失败的操作')
  const preview = document.createElement('div')
  function draw(view: FeedbackView) {
    const title = document.createElement('h1')
    title.textContent = '帮助与反馈'
    root.replaceChildren(title)
    consent(root, view, (enabled) => void run({ action: 'consent', enabled }))
    root.append(
      category,
      message,
      extra,
      button(
        '预览发送内容',
        () =>
          void run({
            action: 'preview',
            type: category.value === 'idea' ? 'idea' : category.value === 'other' ? 'other' : 'bug',
            message: message.value,
            logs: logs.checked,
            system: system.checked,
            incident: incident.checked,
          }),
      ),
      preview,
      note,
      github,
    )
    preview.replaceChildren()
    const draft = view.preview
    if (draft) {
      const text = document.createElement('pre')
      text.textContent = draft.json
      preview.append(
        text,
        button('确认提交', () => void run({ action: 'send', draft: draft.draft })),
        button('取消', () => void run({ action: 'discard', draft: draft.draft })),
      )
    }
    for (const receipt of view.receipts) {
      const line = document.createElement('p')
      const status = { open: '已收到', triaged: '已分类', in_progress: '处理中', resolved: '已解决', ignored: '不再处理' }
      line.textContent = [new Date(receipt.at).toLocaleString(), status[receipt.status], receipt.reply].join(' · ')
      line.append(button('刷新回复', () => void run({ action: 'refresh', id: receipt.id })))
      root.append(line)
    }
  }
  root.addEventListener('input', () => preview.replaceChildren())
  root.append(note, github)
  await run({ action: 'info' })
}
