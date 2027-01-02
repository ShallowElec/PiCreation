import type { ModelSheet } from '@picreation/plugin-api'
import type { BackendModel, Contribution } from './api'
import type { LibraryEntry } from './models'

type Sheet = Contribution<'modelSheets'>
type Fact = ModelSheet['facts'][number]

export const sheetTopic: Record<Fact['topic'], string> = {
  writing: '提示词写法',
  parameters: '推荐参数',
  strength: '擅长',
  weakness: '不擅长',
  input: '输入',
  licence: '许可证',
  terms: '使用条款',
  price: '价格',
  retirement: '下线日期',
}
export const sheetSource: Record<Fact['source'], string> = { official: '官方', measured: '实测', community: '社区' }

const repoPage = /^https:\/\/huggingface\.co\/([\w-]+(?:\.[\w-]+)*\/[\w-]+(?:\.[\w-]+)*)\/?$/i

/** Some downloads kept only the repository page. A file name or a download URL is not a model identity. */
export function modelRepo(file?: Pick<LibraryEntry, 'source'>): string | undefined {
  const source = file?.source
  return source?.ref?.repo ?? source?.page?.match(repoPage)?.[1]
}

function preferred(current: Sheet | undefined, candidate: Sheet): Sheet {
  if (!current) return candidate
  if (candidate.builtIn !== current.builtIn) return candidate.builtIn ? candidate : current
  return candidate.plugin < current.plugin ? candidate : current
}

/** Pick one enabled sheet, independently of which engine runs the model. Never splice another plugin's claims into it. */
export function modelSheet(
  entries: readonly Contribution[],
  model: Pick<BackendModel, 'identity' | 'family' | 'repo'>,
  file?: LibraryEntry,
): Sheet | undefined {
  const repo = modelRepo(file) ?? model.repo
  const family = file?.architecture ?? model.family
  let exact: Sheet | undefined
  let general: Sheet | undefined
  for (const entry of entries) {
    if (entry.kind !== 'modelSheets' || !entry.enabled) continue
    for (const target of entry.data.of) {
      if ('family' in target) {
        if (target.family === family) general = preferred(general, entry)
      } else if ('repo' in target ? target.repo === repo : target.identity === model.identity) {
        exact = preferred(exact, entry)
        break
      }
    }
  }
  return exact ?? general
}

/** `checked` names a UTC date, so the entire ninetieth day still counts as current. */
export function reviewDue(checked: string, now: number): boolean {
  return Math.floor((now - Date.parse(checked)) / 86_400_000) > 90
}

export function factExpired({ topic, checked }: Fact, now = Date.now()): boolean {
  return (topic === 'price' || topic === 'retirement' || topic === 'licence' || topic === 'terms') && reviewDue(checked, now)
}
