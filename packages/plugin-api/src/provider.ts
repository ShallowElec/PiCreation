/**
 * What a plugin adds to a provider definition in code. The definition format, a cloud image or video API described as
 * JSON, is `@picreation/provider-kit`'s; the app turns a definition into a backend (`PluginContext.providers.define`).
 */
import type { GenerateRequest } from './backend'

/** JSON, as a request's template or a provider's answer. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

/** Code for the odd step a definition cannot say. Each hook gets what the definition made and returns it changed. */
export interface ProviderHooks {
  /** The variables a request's templates see, before any call is written. */
  variables?(variables: Record<string, unknown>, request: GenerateRequest): Record<string, unknown>
  /** An answer, before outputs, status, seed or cost are read from it. */
  response?(operation: string, answer: Json): Json
}
