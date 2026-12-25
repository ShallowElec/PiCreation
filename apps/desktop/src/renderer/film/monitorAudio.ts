import { mediaVolume } from './playback'

type Media = HTMLMediaElement

interface Route {
  source: MediaElementAudioSourceNode
  gain: GainNode
}

/** Web Audio keeps preview gain consistent with the 0–4 gain that render uses. */
export class MonitorAudio {
  private context: AudioContext | null | undefined
  private readonly routes = new Map<Media, Route>()
  private resuming: Promise<void> | null = null
  private readonly createContext: () => AudioContext | null

  constructor(createContext: () => AudioContext | null = () => (typeof AudioContext === 'undefined' ? null : new AudioContext())) {
    this.createContext = createContext
  }

  set(media: Media, gain: number, activate = true): boolean {
    try {
      const context = this.context ?? (activate ? (this.context = this.createContext()) : null)
      if (!context) throw new Error('Web Audio unavailable')
      let route = this.routes.get(media)
      if (!route) {
        route = { source: context.createMediaElementSource(media), gain: context.createGain() }
        route.source.connect(route.gain)
        route.gain.connect(context.destination)
        this.routes.set(media, route)
      }
      route.gain.gain.value = Math.min(4, Math.max(0, gain))
      media.volume = 1
      if (activate) this.resume()
      return true
    } catch {
      media.volume = mediaVolume(gain)
      return false
    }
  }

  silence(media: Media): void {
    const route = this.routes.get(media)
    if (route) route.gain.gain.value = 0
  }

  resume(): void {
    if (!this.context || this.context.state === 'running' || this.resuming) return
    this.resuming = this.context
      .resume()
      .catch(() => undefined)
      .then(() => undefined)
    void this.resuming.finally(() => {
      this.resuming = null
    })
  }

  release(media: Media): void {
    const route = this.routes.get(media)
    if (!route) return
    route.source.disconnect()
    route.gain.disconnect()
    this.routes.delete(media)
  }

  close(): void {
    for (const media of this.routes.keys()) this.release(media)
    const context = this.context
    this.context = null
    if (context && context.state !== 'closed') void context.close().catch(() => undefined)
  }
}
