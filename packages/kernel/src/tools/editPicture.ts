/**
 * `edit_picture`, the one workflow tool for a picture's edit steps: add steps of the kinds plugins offer, take steps
 * out and run what changed, in one call. Its description and its list of kinds come from the edit-step contributions,
 * so it is made again whenever they change. It runs only through the budget gate, which is why its effect is `run`;
 * `edit_steps` stays the tool for changing steps without running them.
 */
import { assetFields } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Contribution } from '../shared/api'
import { stepChain } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { staleSteps, stepsOf, type Link, type Step, type StepCheck } from '../shared/steps'
import { changedStep, handleOf, kindOf, notRetired, pictureOf, stepWords, write } from './edit'
import { installs, type Act } from './acts'
import { Waits } from './consent'
import { asked } from './asked'
import { handle } from './handles'
import { costText } from './read'
import type { ToolContext, ToolDef, ToolRegistry, ToolResult } from './registry'
import { missingFor, startRuns } from './run'

export interface EditPictureOptions {
  registry: ToolRegistry
  /** The edit steps of the plugins turned on. */
  steps(): Contribution<'editSteps'>[]
  /** Makes ids for edit steps. */
  newId(): string
}

/** How the description names a kind: its agent text, the settings a call may give, and those only the person can. */
function kindLine(c: Contribution<'editSteps'>): string {
  const painted = assetFields(c.data)
  const settable = Object.entries(c.data.settings).flatMap(([key, field]) =>
    painted.includes(key) ? [] : [field.type === 'color' ? `${key} (#RRGGBB)` : key],
  )
  return [
    `- ${kindOf(c)} (${c.data.name}): ${c.data.agent?.description ?? c.data.description ?? 'no description'}`,
    settable.length ? `Settings: ${settable.join(', ')}.` : 'No settings.',
    // A painted area is a file of the project that only the person can make, on the picture, so a call cannot give one.
    ...(painted.length ? [`The person paints ${painted.join(', ')} on the picture, so it is not set here.`] : []),
  ].join(' ')
}

/** The steps of `chain`, picture `item`'s, one line each, with what `checks` say of them. */
function stepsText(
  ctx: ToolContext,
  item: string,
  chain: Link[],
  checks: Map<string, StepCheck>,
  kinds: Contribution<'editSteps'>[],
): string[] {
  if (!chain.length) return [`${handleOf(ctx, item)} has no edit steps.`]
  return [
    `${handleOf(ctx, item)} edit steps, in order:`,
    ...chain.map(({ step, fresh }) => {
      const check = checks.get(step.id)
      const name = kinds.find((c) => kindOf(c) === step.kind)?.data.name
      return [
        `${ctx.handles.of('s', step.id)} ${step.kind}${name === undefined ? '' : ` (${name})`}`,
        step.on ? (fresh ? 'up to date' : 'not run since changed') : 'off',
        ...(check?.blocker !== undefined
          ? [`cannot run: ${check.blocker}`]
          : [
              ...(check?.output ? [`makes ${check.output.width}×${check.output.height}`] : []),
              ...(check?.costs.length || check?.unpriced ? [`costs ${costText(check.costs, check.unpriced)}`] : []),
              ...(check?.waits ? [`waits for an engine first: ${check.waits.why}`] : []),
              ...(check?.runs === undefined ? [] : [`run by ${check.runs.map((r) => `${r.model} on ${r.backend}`).join(', ')}`]),
            ]),
      ].join(' · ')
    }),
  ]
}

/** The tool over the kinds of step `kinds`, those retired only named where a picture has one. */
function toolOf(kinds: Contribution<'editSteps'>[], newId: () => string): ToolDef<z.infer<ReturnType<typeof inputOf>>> {
  const offered = notRetired(kinds)
  return {
    name: 'edit_picture',
    title: '编辑图片',
    description: [
      'Adds edit steps to a picture after its last one, takes steps out, and with run: true runs its steps not run since ' +
        'they changed, all in one call. Settings left out keep the step’s defaults. Lists the picture’s steps afterwards, ' +
        'each with its handle and the size it makes, what it costs and who runs it, or why it cannot run; when one of the ' +
        'steps to run cannot, nothing is run. A run gives a run handle for wait_for_run; a paid run past what the turn ' +
        'may spend asks the person first. Called with the picture alone, it only lists the steps. The kinds of step:',
      ...offered.map(kindLine),
    ].join('\n'),
    effect: 'run',
    input: inputOf(offered),
    source: 'builtin',
    does: ['image.setSteps', 'image.putStep', 'runSteps'],
    words: () => stepWords(offered),
    targets: ({ picture }) => [picture],
    async acts({ picture, add = [], remove = [], run }, ctx) {
      const acts: Act[] = add.length || remove.length ? [{ does: 'image.setSteps' }] : []
      if (run)
        acts.push({
          does: 'runSteps',
          spends: { kind: 'steps', nodes: [picture], ...(add.length ? { later: true } : {}) },
          known: [installs(await missingFor(ctx, [picture]))],
        })
      return acts
    },
    async run({ picture: item, add = [], remove = [], run }, ctx) {
      const steps = stepsOf(pictureOf(ctx, item))
      if (add.length || remove.length) {
        const missing = remove.filter((id) => !steps.some((s) => s.id === id))
        if (missing.length)
          throw new KernelError(
            'invalid',
            `${missing.map((id) => ctx.handles.of('s', id)).join(', ')} is no step of ${handleOf(ctx, item)}. Call edit_picture with the picture alone for its steps.`,
          )
        const kept = steps.filter((s) => !remove.includes(s.id))
        const added = add.map(({ step, settings }, i): Step => {
          const kind = offered.find((c) => kindOf(c) === step)
          if (!kind) throw new Error(`edit_picture was offered ${step} but has no contribution for it`)
          const fresh = { id: newId(), on: true, kind: step, version: kind.data.version, settings: kind.data.defaults }
          return changedStep(fresh, kind, settings, kept.length + i + 1)
        })
        write(ctx, 'image.setSteps', { id: item, steps: [...kept, ...added] }, [item])
      }
      const chain = stepChain(pictureOf(ctx, item))
      const checks = new Map((await ctx.session.checkSteps(item, ctx.account)).map((c) => [c.id, c]))
      const lines = stepsText(ctx, item, chain, checks, kinds)
      if (!run) return { text: lines.join('\n') }
      // A run stops at the first step that cannot run, after paying for the ones before it; none is started instead.
      const blocked = staleSteps(chain)
        .map(({ step }) => checks.get(step.id))
        .find((c) => c?.blocker !== undefined)
      if (blocked) return notRun(lines, `${ctx.handles.of('s', blocked.id)} cannot run: ${blocked.blocker}`)
      try {
        lines.push(...(await startRuns(ctx, [item], 'steps')))
      } catch (error) {
        // The steps changed all the same, which the model must know before it tries again.
        if (error instanceof Waits) return { ...error.answer, text: [...lines, error.answer.text].join('\n') }
        if (error instanceof KernelError) return notRun(lines, error.message)
        throw error
      }
      return { text: lines.join('\n') }
    },
  }
}

const notRun = (lines: string[], why: string): ToolResult => ({ text: [...lines, `Not run: ${why}`].join('\n'), isError: true })

function inputOf(offered: Contribution<'editSteps'>[]) {
  return z.object({
    picture: asked('', handle('p')),
    add: z
      .array(
        z.object({
          step: asked('添加步骤', z.literal(offered.map(kindOf)), { named: true }),
          settings: z.record(z.string(), z.json()).optional().describe('Only the settings that differ from the step’s defaults.'),
        }),
      )
      .optional(),
    remove: asked('移除步骤', z.array(handle('s')).optional().describe('Steps to take out, by the handles this tool lists.'), {
      count: '个',
    }),
    run: asked('运行步骤', z.boolean().default(false)),
  })
}

/**
 * Keeps `edit_picture` in the registry as the edit-step contributions are, and out of it while there are none. A tool
 * whose contributions did not change stays registered as it was, so a call of it under way still finds it when it ends.
 */
export function editPicture({ registry, steps, newId }: EditPictureOptions): { sync(): void } {
  let held: { key: string; name: string } | undefined
  return {
    sync() {
      const kinds = steps()
      const key = JSON.stringify(kinds.map((c) => [c.plugin, c.id, c.data]))
      if (held?.key === key) return
      if (held) registry.unregister(held.name)
      held = undefined
      if (!notRetired(kinds).length) return
      const def = toolOf(kinds, newId)
      registry.register(def)
      held = { key, name: def.name }
    },
  }
}
