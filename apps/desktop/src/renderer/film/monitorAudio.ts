import { voiceEQ, type Master } from '@picreation/kernel/shared/finish'
import type { Spatial } from '@picreation/kernel/shared/productionFields'
import { spatialAt, spatialGain } from '@picreation/kernel/shared/soundSync'
import { mediaVolume } from './playback'

type Media = HTMLMediaElement

interface Route {
  source: MediaElementAudioSourceNode
  gain: GainNode
  effects: AudioNode[]
  panner?: StereoPannerNode
  denoise?: boolean
  enhance?: boolean
}

const rectify = new Float32Array([1, 0, 1])
const openGate = new Float32Array([0, 0, 0.85])

/** Reconnect only on an effect change, never per frame: the filters and gate need their history. */
function connect(context: AudioContext, route: Route, master?: Master) {
  const denoise = !!master?.denoise
  const enhance = !!master?.enhance
  if (route.denoise === denoise && route.enhance === enhance) return
  if (route.denoise !== undefined) {
    route.source.disconnect()
    for (const node of route.effects) node.disconnect()
    route.effects.length = 0
  }
  const filter = (type: BiquadFilterType, hz: number, q: number) => {
    const node = context.createBiquadFilter()
    node.type = type
    node.frequency.value = hz
    node.Q.value = q
    route.effects.push(node)
    return node
  }
  let last: AudioNode = route.source
  if (denoise) {
    // Web Audio takes low/high-pass Q in dB. -3 dB gives the same Butterworth response as the export.
    last = last.connect(filter('highpass', voiceEQ.low, -3)).connect(filter('lowpass', voiceEQ.high, -3))
    // Web Audio has no agate. Follow the rectified voice envelope, not individual waveform zero crossings.
    const rectifier = context.createWaveShaper()
    rectifier.curve = rectify
    const threshold = context.createGain()
    threshold.gain.value = 1 / 0.004
    const opening = context.createWaveShaper()
    opening.curve = openGate
    const gate = context.createGain()
    gate.gain.value = 0.15
    last
      .connect(rectifier)
      .connect(filter('lowpass', 12, -6))
      .connect(threshold)
      .connect(opening)
      .connect(gate.gain)
    last = last.connect(gate)
    route.effects.push(rectifier, threshold, opening, gate)
  }
  if (enhance) {
    const presence = filter('peaking', voiceEQ.presence, 1)
    presence.gain.value = voiceEQ.boost
    last = last.connect(presence)
  }
  last.connect(route.gain)
  route.denoise = denoise
  route.enhance = enhance
}

/** The master precedes the independent 0–4 editor fader, so their product can exceed four. */
export class MonitorAudio {
  private context: AudioContext | null | undefined
  private readonly routes = new Map<Media, Route>()
  private resuming: Promise<void> | null = null
  private readonly createContext: () => AudioContext | null

  constructor(createContext: () => AudioContext | null = () => (typeof AudioContext === 'undefined' ? null : new AudioContext())) {
    this.createContext = createContext
  }

  set(media: Media, gain: number, activate = true, master?: Master, spatial?: Spatial, local = 0): boolean {
    const position = spatial && spatialAt(spatial, local)
    const level = Math.min(4, Math.max(0, gain)) * (master?.gain ?? 1)
    const flat = () => level * (position ? spatialGain({ pan: 0, distance: position.distance }) : 1)
    try {
      const context = this.context ?? (activate ? (this.context = this.createContext()) : null)
      if (!context) {
        media.volume = mediaVolume(flat())
        return false
      }
      let route = this.routes.get(media)
      if (!route) {
        route = { source: context.createMediaElementSource(media), gain: context.createGain(), effects: [] }
        route.gain.connect(context.destination)
        this.routes.set(media, route)
      }
      connect(context, route, master)
      if (position?.pan && !route.panner && typeof context.createStereoPanner === 'function') {
        // Match the stereo export even when the source is mono. The native mono pan law is different.
        route.gain.channelCount = 2
        route.gain.channelCountMode = 'explicit'
        const panner = context.createStereoPanner()
        panner.connect(context.destination)
        route.gain.disconnect()
        route.gain.connect(panner)
        route.panner = panner
      }
      if (route.panner) route.panner.pan.value = position?.pan ?? 0
      route.gain.gain.value = position && route.panner ? level * spatialGain(position) : flat()
      media.volume = 1
      if (activate) this.resume()
      return !position?.pan || !!route.panner
    } catch {
      media.volume = mediaVolume(flat())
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
    for (const node of route.effects) node.disconnect()
    route.gain.disconnect()
    route.panner?.disconnect()
    this.routes.delete(media)
  }

  close(): void {
    for (const media of this.routes.keys()) this.release(media)
    const context = this.context
    this.context = null
    if (context && context.state !== 'closed') void context.close().catch(() => undefined)
  }
}
