/** Messages between the main process and the plugin host process. */

/** main → host: activate these plugins, in order. */
export interface ActivateRequest {
  type: 'activate'
  plugins: { id: string; entry: string }[]
}

/** host → main. */
export type HostMessage =
  { type: 'log'; id: string; message: string } | { type: 'activated'; id: string } | { type: 'failed'; id: string; reason: string }
