/** Messages between the main process and the plugin host process. */

/** main → host: activate these plugins, in order. */
export interface ActivateRequest {
  type: 'activate'
  plugins: { id: string; entry: string }[]
}

/** host → main. `activating` comes before a plugin's other messages, so main knows which plugin a crash happened in. */
export type HostMessage =
  | { type: 'activating'; id: string }
  | { type: 'log'; id: string; message: string }
  | { type: 'activated'; id: string }
  | { type: 'failed'; id: string; reason: string }
