import { z } from 'zod'
import type { CancelSignal } from '../backend'
import type { Json } from '../provider'
import { defineKind } from './kind'

type JsonSchema = z.core.JSONSchema.JSONSchema

/**
 * A tool's input as JSON Schema: an object at the top, in a form the app can check arguments against. A string field
 * with `"x-picreation-handle": "p"` takes a picture handle such as `p12`, which the model is shown instead of an id; the
 * plugin gets the picture's id. `f` stands for frames, `r` for runs and `t` for tasks. A field with `"format": "password"`
 * or `"writeOnly": true` holds a secret: 活动 shows neither it nor where an error repeats it.
 */
const inputSchema = z.record(z.string(), z.json()).superRefine((schema, ctx) => {
  if (schema['type'] !== 'object') {
    ctx.addIssue({ code: 'custom', message: 'a tool takes an object: its input needs "type": "object" at the top' })
    return
  }
  try {
    z.fromJSONSchema(schema as JsonSchema)
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      message: `the app cannot check arguments against it: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
})

/**
 * Tools the plugin offers agents, the built-in one and external ones over MCP, beside the app's own. Each runs the
 * handler the plugin's host code registers under its name (`context.agentTools.register`); agents know it as
 * `<plugin>_<name>`, the plugin part being the last part of the plugin's id with `-` as `_`. Its effect is held to
 * what the agent may do, as for the app's tools: a delete is asked about first, naming the pictures its arguments
 * name, and a run needs a connection that may spend. The commands its handler runs are held to it too.
 */
export const agentTools = defineKind({
  schema: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_]{2,40}$/, 'a tool name is 3 to 41 lower case letters, digits and _, starting with a letter'),
        /** Chinese: what the person reads in questions and receipts. */
        title: z.string().min(1),
        /** English: what the model reads to choose the tool. */
        description: z.string().min(1),
        effect: z.enum(['read', 'edit', 'run', 'destructive']),
        input: inputSchema,
      }),
    )
    .refine((tools) => new Set(tools.map((t) => t.name)).size === tools.length, 'each tool needs a name of its own'),
  entries: (tools) => tools.map(({ name, ...data }) => ({ id: name, data })),
})

/** What a tool's handler is given besides its arguments. */
export interface AgentToolContext {
  /** Aborted when the agent's turn is stopped. */
  signal: CancelSignal
  /** Tells the person what the tool is doing while it runs. */
  progress(text: string): void
  readonly document: {
    /**
     * Runs a command on the open project's document as part of the agent's turn, so undoing the turn takes it back with
     * the rest; it needs `project.access: write`. A command beyond the tool's effect is refused: a `read` tool writes
     * nothing, and only a `destructive` tool deletes, once approved, and only pictures its arguments name.
     */
    execute(command: string, args: unknown): Promise<unknown>
  }
}

/** What a tool tells the model: in English, short, and with what to do next when it failed. */
export interface AgentToolResult {
  text: string
  isError?: boolean
}

/** Runs a tool with arguments that were checked against its input schema; the app gives up on it after 60 s. */
export type AgentToolHandler = (args: Json, context: AgentToolContext) => Promise<AgentToolResult>
