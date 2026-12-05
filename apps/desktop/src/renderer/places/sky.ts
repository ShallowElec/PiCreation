/** A camera move longer than this is a flight, which the 2D canvas shows the stars for; a shorter one is a nudge. */
const FLIGHT_MS = 300

/**
 * Whether the star field shows behind the stage. The old canvas shows it as the `sky` preference says. The 2D canvas
 * stands on a quiet ground and shows the stars only where they mean something: on an empty canvas, and while the camera
 * flies to a place, into or out of a picture, or to the library; `sky` keeps them always.
 */
export function skyShown(at: { canvas2d: boolean; sky: boolean; empty: boolean; flight: number }): boolean {
  if (!at.canvas2d || at.sky) return at.sky
  return at.empty || at.flight > FLIGHT_MS
}
