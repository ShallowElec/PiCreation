import { z } from 'zod'

/**
 * Has zod word its messages in Chinese, for the people who read them. The locale is global to a process, so each
 * process that shows them calls this once as it starts; a message for a model is parsed with `IN_ENGLISH` instead.
 */
export function chineseIssues(): void {
  z.config(z.locales.zhCN())
}

/** Parse options whose messages stay in English whatever the process's locale, for the text a model reads. */
export const IN_ENGLISH: z.core.ParseContext<z.core.$ZodIssue> = { error: z.locales.en().localeError }

/** What people call the fields of a value: a field's title, or its title and those of the fields inside it. */
export interface FieldTitles {
  readonly [key: string]: string | { readonly title: string; readonly fields: FieldTitles }
}

/**
 * The issues of `error` as one sentence, each the field by its title and zod's message: 「旋转：无效选项：…」. A nested
 * field names each field on its path, `›` between them; a key without a title is named by itself, a place in a list
 * by its number, and the fields of a list's items are titled as the list's own.
 */
export function explainIssues(error: Pick<z.ZodError, 'issues'>, titles: FieldTitles = {}): string {
  return error.issues
    .map((issue) => {
      const at = fieldPath(issue.path, titles)
      return at ? `${at}：${issue.message}` : issue.message
    })
    .join('；')
}

function fieldPath(path: readonly PropertyKey[], titles: FieldTitles): string {
  const names: string[] = []
  let level: FieldTitles | undefined = titles
  for (const key of path) {
    if (typeof key === 'number') {
      names.push(`第 ${key + 1} 项`)
      continue
    }
    const name = String(key)
    const entry: FieldTitles[string] | undefined = level && Object.hasOwn(level, name) ? level[name] : undefined
    names.push(typeof entry === 'string' ? entry : (entry?.title ?? name))
    level = typeof entry === 'object' ? entry.fields : undefined
  }
  return names.join(' › ')
}
