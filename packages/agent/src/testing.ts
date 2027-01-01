/**
 * The agent's models on pi's faux provider, for the tests of code that runs the agent: the kernel has no pi of its own
 * to script responses with.
 */
import { createModels } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import type { LoginProvider } from '@picreation/plugin-api'
import type { AgentModels } from './providers'

export { fauxAssistantMessage, fauxToolCall, type FauxResponseStep }

/**
 * One provider `faux`, logged in with an API key, whose model answers with `responses` in order, each answer costing
 * `cost` USD (the faux provider prices nothing); it sees pictures unless `sees` is false. It offers no login or logout.
 */
export function fauxAgentModels(
  responses: FauxResponseStep[],
  o: { cost?: number; billing?: NonNullable<LoginProvider['billing']>; sees?: boolean } = {},
): AgentModels {
  const faux = fauxProvider({ models: [{ id: 'faux-opus', reasoning: true, input: o.sees === false ? ['text'] : ['text', 'image'] }] })
  const pi = createModels()
  pi.setProvider(faux.provider)
  faux.setResponses(responses)
  const billing = o.billing ?? 'metered'
  const none = () => Promise.reject(new Error('the faux provider has no login'))
  return {
    skipped: [],
    status: async () => [
      {
        id: 'faux',
        name: 'Faux',
        auth: ['api_key'],
        billing,
        loggedIn: 'api_key',
        models: ['faux-opus'],
        ...(o.sees === false && { blind: ['faux-opus'] }),
        latest: 'faux-opus',
      },
    ],
    login: none,
    logout: none,
    resolve: async () => faux.getModel(),
    billing: async () => billing,
    stream: (model, context, options) => {
      const stream = pi.streamSimple(model, context, options)
      const result = stream.result.bind(stream)
      stream.result = async () => {
        const message = await result()
        // A request stopped before its answer came was never answered, so it costs nothing.
        if (message.stopReason !== 'aborted') message.usage.cost.total = o.cost ?? 0
        return message
      }
      return stream
    },
  }
}
