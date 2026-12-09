/** A camera move longer than this is a flight, which the stars show for; a shorter one is a nudge. */
const FLIGHT_MS = 300

/**
 * Whether the star field shows behind the stage. The canvas stands on a quiet ground and shows the stars only where they
 * mean something: on an empty canvas, and while the camera flies to a place, into or out of a picture, or to the
 * library; the `sky` preference keeps them always. A place at rest, `away` from the canvas, has slid the canvas out of
 * sight, so an empty one behind it calls no stars in.
 */
export const skyShown = (at: { sky: boolean; away: boolean; empty: boolean; flight: number }): boolean =>
  at.sky || (at.empty && !at.away) || at.flight > FLIGHT_MS
