import type { Api } from '../shared/api'

declare global {
  interface Window {
    /** Set by the preload script. */
    picreation: Api
  }
}

export const api: Api = window.picreation
