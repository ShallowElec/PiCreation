/**
 * How 小派 looks in each state. A redrawn picture takes the place of its file in `pia/`: a face is 72 px square, a figure
 * 240 px high and the run 120, each twice as large as it is shown, as WebP.
 */
import { motionOff } from '../motion'
import type { State } from '../store'
import { asksPerson, runningTurn } from './conversation'
import ask from './pia/face-ask.webp'
import blink from './pia/face-blink.webp'
import calm from './pia/face-calm.webp'
import draw from './pia/face-draw.webp'
import happy from './pia/face-happy.webp'
import sleep from './pia/face-sleep.webp'
import stuckFace from './pia/face-stuck.webp'
import think from './pia/face-think.webp'
import hello from './pia/hello.webp'
import run from './pia/run.webp'
import stuck from './pia/stuck.webp'
import './pia.css'

const FACES = { calm, think, draw, happy, ask, stuck: stuckFace, sleep }
export type Mood = keyof typeof FACES
/** `hello` before it can be asked anything, `run` while a long task goes on, `stuck` where something could not be read. */
const FIGURES = { hello, run, stuck }

/** Its face; the words beside it say what it means. At rest it blinks now and then, unless nothing is to move. */
export const Face = ({ mood }: { mood: Mood }) => (
  <span className="pia-face" data-mood={mood}>
    <img src={FACES[mood]} alt="" draggable={false} />
    {mood === 'calm' && !motionOff() && <img className="pia-blink" src={blink} alt="" draggable={false} />}
  </span>
)

/** All of it. The run is nothing but movement, so with none there is no picture. */
export const Figure = ({ pose }: { pose: keyof typeof FIGURES }) =>
  pose === 'run' && motionOff() ? null : <img className="pia-figure" data-pose={pose} src={FIGURES[pose]} alt="" draggable={false} />

/** How it is now, for its button. */
export function moodOf(state: State): Mood {
  if (!state.online) return 'sleep'
  if (asksPerson(state)) return 'ask'
  const turn = runningTurn(state)
  return turn ? (turn.activePicture ? 'draw' : 'think') : 'calm'
}
