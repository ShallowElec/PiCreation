import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const SOURCES = fileURLToPath(new URL('.', import.meta.url))
/** Read by a program, an agent's model, or passing on a sentence the app made: a refused key's, a `KernelError`'s. */
const APART = /^(mcp\/|tools\/|backend\.ts|told\.ts)/
/** What a plugin or a program of its own said, which its card shows as it came. */
const OF_PLUGINS = /^(plugin-host\/|editSteps\.ts|processes\.ts)/

const isChinese = (text: string) => /[\p{Script=Han}：]/u.test(text)
const some = (node: ts.Node, test: (inner: ts.Node) => boolean): boolean =>
  test(node) || ts.forEachChild(node, (inner) => some(inner, test) || undefined) === true

/** Whether the `name` seen at `from` is a caught error: any `error`, a `catch`'s, or a parameter named or typed as one. */
function isCaught(name: string, from: ts.Node): boolean {
  if (name === 'error') return true
  for (let node: ts.Node | undefined = from; node; node = node.parent) {
    if (ts.isCatchClause(node) && node.variableDeclaration?.name.getText() === name) return true
    if (!ts.isFunctionLike(node)) continue
    const parameter = node.parameters.find((one) => one.name.getText() === name)
    if (parameter) return /^(e|err|cause|reason|why)$/.test(name) || /Error$|Exception$/.test(parameter.type?.getText() ?? '')
  }
  return false
}

/** What the constant `name` seen at `from` is made of, when a block around it declares it. */
function madeOf(name: string, from: ts.Node): ts.Expression | undefined {
  for (let node: ts.Node | undefined = from; node; node = node.parent)
    if (ts.isBlock(node) || ts.isSourceFile(node))
      for (const statement of node.statements)
        if (ts.isVariableStatement(statement))
          for (const made of statement.declarationList.declarations) if (made.name.getText() === name) return made.initializer
  return undefined
}

/** Whether `node` holds the words of a caught error as they came: its `message`, `String` of it, or `messageOf`. */
const holdsRaw = (node: ts.Node, depth = 0): boolean =>
  some(node, (inner) => {
    if (ts.isPropertyAccessExpression(inner)) {
      let of: ts.Node = inner.expression
      while (ts.isParenthesizedExpression(of) || ts.isAsExpression(of)) of = of.expression
      return inner.name.text === 'message' && ts.isIdentifier(of) && isCaught(of.text, inner)
    }
    if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
      const [first] = inner.arguments
      const { text } = inner.expression
      if (text === 'messageOf') return true
      if (text === 'String') return first !== undefined && ts.isIdentifier(first) && isCaught(first.text, inner)
      const called = depth > 0 ? undefined : madeOf(text, inner)
      return called !== undefined && ts.isArrowFunction(called) && !ts.isBlock(called.body) && holdsRaw(called.body, 1)
    }
    if (!ts.isIdentifier(inner) || depth > 0 || ts.isPropertyAccessExpression(inner.parent)) return false
    const made = madeOf(inner.text, inner)
    return made !== undefined && !ts.isFunctionLike(made) && holdsRaw(made, 1)
  })

/** Where `source` puts a caught error's own words into what a person reads: a sentence in Chinese, or a call's failure. */
function rawSentences(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    const isSentence =
      ts.isTemplateExpression(node) && [node.head, ...node.templateSpans.map((span) => span.literal)].some((part) => isChinese(part.text))
    const text = ts.isNewExpression(node) && node.expression.getText() === 'KernelError' ? node.arguments?.[1] : undefined
    if (
      isSentence ? node.templateSpans.some((span) => holdsRaw(span.expression)) : text && !ts.isTemplateExpression(text) && holdsRaw(text)
    )
      found.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

it.each([
  ['its message in brackets', 'try {} catch (e) { say(`打不开（${e.message}）`) }', 1],
  ['its text from a constant', 'try {} catch (e) { const why = e instanceof Error ? e.message : String(e); say(`打不开：${why}`) }', 1],
  ['all it says', 'run().catch((error: unknown) => say(`打不开：${messageOf(error)}`))', 1],
  ['its message as that of an error', 'try {} catch (e) { say(`打不开：${(e as Error).message}`) }', 1],
  ['its text by a helper', 'const text = (e: unknown) => String(e)\ntry {} catch (e) { say(`打不开：${text(e)}`) }', 1],
  ['its message alone, as the failure of a call', "try {} catch (e) { throw new KernelError('refused', e.message) }", 1],
  ['the words for it', 'try {} catch (e) { say(saying(`打不开「${name}」`, e)) }', 0],
  ['its message in a line of the log', 'try {} catch (e) { log(`could not open it: ${e.message}`) }', 0],
])('finds a sentence with %s', (_, source, times) => {
  expect(rawSentences('one.ts', source)).toHaveLength(times)
})

it('puts no system’s own words, English and with paths in them, into a sentence for a person', async () => {
  const found: string[] = []
  for (const name of await readdir(SOURCES, { recursive: true })) {
    const path = name.replaceAll('\\', '/')
    if (!/(?<!\.test)\.ts$/.test(path) || APART.test(path) || OF_PLUGINS.test(path)) continue
    found.push(...rawSentences(path, await readFile(join(SOURCES, name), 'utf8')))
  }
  expect(found, 'say these with `saying` or `because` (shared/reason.ts)').toEqual([])
})
