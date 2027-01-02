/**
 * The app's icons: thin round strokes on a 24-unit grid, in the text colour. Drawn here because the app needs a dozen
 * and a dozen paths are shorter than a dependency.
 */
import type { SectionIcon, StepIcon } from '@picreation/plugin-api'
import type { MouseEvent, ReactNode, Ref } from 'react'

function Icon({ children, size = 18, filled }: { children: ReactNode; size?: number; filled?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

/** An icon drawn on a 16-unit grid, as the picture page's are, its strokes as thick as the others'. */
const fine = (d: string) =>
  function FineIcon() {
    return (
      <svg
        viewBox="0 0 16 16"
        width={18}
        height={18}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d={d} />
      </svg>
    )
  }

export const Menu = () => (
  <Icon>
    <path d="M4 6.5h16M4 12h16M4 17.5h16" />
  </Icon>
)

export const Home = () => (
  <Icon>
    <path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-5v-7h-4v7H5a2 2 0 0 1-2-2Z" />
  </Icon>
)

export const Back = () => (
  <Icon>
    <path d="M14.5 6 8.5 12l6 6" />
  </Icon>
)

/** Back and forward through where the camera has been: arrows, unlike the chevron that leaves a picture's depth. */
export const ArrowBack = () => (
  <Icon>
    <path d="M19 12H5" />
    <path d="m11 6-6 6 6 6" />
  </Icon>
)

export const ArrowForward = () => (
  <Icon>
    <path d="M5 12h14" />
    <path d="m13 6 6 6-6 6" />
  </Icon>
)

export const Folder = () => (
  <Icon>
    <path d="M3.5 7.5a2 2 0 0 1 2-2h3.7l2 2h7.3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
  </Icon>
)

/** A folder opened: a project from another place. */
export const FolderOpen = () => (
  <Icon>
    <path d="M3.5 17.5v-10a2 2 0 0 1 2-2h3.7l2 2h6.3a2 2 0 0 1 2 2v1" />
    <path d="M3.5 17.5 6 11.5a1.5 1.5 0 0 1 1.4-1h12.1a1 1 0 0 1 .9 1.4l-2.2 5.1a2 2 0 0 1-1.8 1.2H5.5a2 2 0 0 1-2-.7z" />
  </Icon>
)

/** A plugin's own command among the app's: a puzzle piece. */
export const Plugin = () => (
  <Icon>
    <path d="M5 8.5h3a2 2 0 1 1 4 0h3v3a2 2 0 1 1 0 4v3.5H5z" />
  </Icon>
)

/** What was done, step by step: a line of marks, each with its words beside it. */
export const Activity = () => (
  <Icon>
    <path d="M6 7.5v9M10.5 5.5H19M10.5 18.5H19M10.5 12H16" />
    <circle cx="6" cy="5.5" r="1.7" />
    <circle cx="6" cy="18.5" r="1.7" />
  </Icon>
)

export const Undo = () => (
  <Icon>
    <path d="M8.5 13.5 4 9l4.5-4.5" />
    <path d="M4 9h10a5.5 5.5 0 0 1 0 11h-2.5" />
  </Icon>
)

export const Redo = () => (
  <Icon>
    <path d="M15.5 13.5 20 9l-4.5-4.5" />
    <path d="M20 9H10a5.5 5.5 0 0 0 0 11h2.5" />
  </Icon>
)

/** A camera's viewfinder: the view, where the camera is and where it can go. The magnifier is the search's. */
export const Viewfinder = () => (
  <Icon>
    <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" />
    <circle cx="12" cy="12" r="1.6" />
  </Icon>
)

/** A spark and a small one beside it: the built-in agent. */
export const Spark = () => (
  <Icon>
    <path d="M10 3.5c.5 4 2.5 6 6.5 6.5-4 .5-6 2.5-6.5 6.5-.5-4-2.5-6-6.5-6.5 4-.5 6-2.5 6.5-6.5Z" />
    <path d="M18.5 15v5M16 17.5h5" />
  </Icon>
)

export const Search = () => (
  <Icon>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="m15 15 5 5" />
  </Icon>
)

/** A folded paper map: the minimap, folded away or open. */
export const Minimap = () => (
  <Icon>
    <path d="M9 4.5 3.5 6.5v13l5.5-2 6 2 5.5-2v-13l-5.5 2-6-2Z" />
    <path d="M9 4.5v13M15 6.5v13" />
  </Icon>
)

export const Queue = () => (
  <Icon>
    <path d="M5 6.5h14M5 12h14M5 17.5h8" />
  </Icon>
)

/** The log: an engine's console, a prompt and a line of output. */
export const Log = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="m7.5 9.5 3 2.5-3 2.5M13 15h3.5" />
  </Icon>
)

export const Models = () => (
  <Icon>
    <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z" />
    <path d="M12 12 20 7.5M12 12v9M12 12 4 7.5" />
  </Icon>
)

/** Engines and platforms, what pictures run on: a chip with its pins. */
export const Engine = () => (
  <Icon>
    <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
    <path d="M10 3.5v3M14 3.5v3M10 17.5v3M14 17.5v3M3.5 10h3M3.5 14h3M17.5 10h3M17.5 14h3" />
  </Icon>
)

/** A desktop computer's screen on its stand: what only the desktop app can do. */
export const Monitor = ({ size }: { size?: number }) => (
  <Icon size={size}>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M12 16v4M8.5 20h7" />
  </Icon>
)

/** A remote machine: a server's two units, each with its light. */
export const Machine = ({ size }: { size?: number }) => (
  <Icon size={size}>
    <rect x="3.5" y="4" width="17" height="7" rx="1.8" />
    <rect x="3.5" y="13" width="17" height="7" rx="1.8" />
    <path d="M7.5 7.5h.01M7.5 16.5h.01" strokeWidth={2.6} />
  </Icon>
)

/** Time: a clock face, as keeping a machine on for longer is. */
export const Clock = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Icon>
)

/** A shell on another machine: a prompt and its cursor, as an ssh address is reached. */
export const Terminal = () => (
  <Icon>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <path d="m7 9.5 3 2.5-3 2.5M12.5 15.5h4" />
  </Icon>
)

/** Add one more. */
export const Plus = () => (
  <Icon>
    <path d="M12 5v14M5 12h14" />
  </Icon>
)

/** Take one away: zoom out. */
export const Minus = () => (
  <Icon>
    <path d="M5 12h14" />
  </Icon>
)

/** A chevron pointing down: what opens a menu under or over it. */
export const ChevronUp = () => (
  <Icon size={14}>
    <path d="m7 14 5-5 5 5" />
  </Icon>
)

export const ChevronDown = () => (
  <Icon size={14}>
    <path d="m7 10 5 5 5-5" />
  </Icon>
)

/** One arrow down, one up: the order of a list. */
export const Sort = () => (
  <Icon>
    <path d="M8 5v14M4.8 15.8 8 19l3.2-3.2M16 19V5M12.8 8.2 16 5l3.2 3.2" />
  </Icon>
)

/** The pointer: the tool that selects. */
export const Pointer = () => (
  <Icon>
    <path d="M6 4.5 18.5 11l-5.6 1.6-2.4 5.4L6 4.5Z" />
  </Icon>
)

/** An open hand: the tool that pans. */
export const Hand = () => (
  <Icon>
    <path d="M8 12.5V6.8a1.5 1.5 0 0 1 3 0V11m0-5.5V5a1.5 1.5 0 0 1 3 0v6m0-4.5a1.5 1.5 0 0 1 3 0V13c0 4-2.5 7-6.2 7-2.4 0-3.8-1-5.3-3.2L4.2 13.6a1.5 1.5 0 0 1 2.4-1.7L8 13.5" />
  </Icon>
)

/** Three dots: more. */
export const More = () => (
  <Icon filled>
    <circle cx="6" cy="12" r="1.4" />
    <circle cx="12" cy="12" r="1.4" />
    <circle cx="18" cy="12" r="1.4" />
  </Icon>
)

/** Connect: two links joined. */
export const Link = () => (
  <Icon>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Icon>
)

/**
 * Disconnect: a chain's two links pulled apart, with the break marked between them. Level, so it does not read as the
 * diagonal arrows of expand, which the links drawn on a slant did at a small size.
 */
export const Unlink = () => (
  <Icon>
    <path d="M9 7H7a5 5 0 0 0 0 10h2M15 7h2a5 5 0 0 1 0 10h-2" />
    <path d="M12 4.5v2.5M12 17v2.5" />
  </Icon>
)

/** Revoke a link given out: the link struck through, which `Unlink`'s parted ends at this size do not read as. */
export const Revoke = () => (
  <Icon>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    <path d="M4 4l16 16" />
  </Icon>
)

/** Done, or checked and fine. */
export const Check = () => (
  <Icon>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Icon>
)

/** The model sites: a globe. */
export const Globe = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17" />
    <path d="M12 3.5c-2.6 2.4-3.8 5.2-3.8 8.5s1.2 6.1 3.8 8.5c2.6-2.4 3.8-5.2 3.8-8.5S14.6 5.9 12 3.5Z" />
  </Icon>
)

/** Who else has the project open. */
export const People = ({ size }: { size?: number } = {}) => (
  <Icon size={size}>
    <circle cx="9" cy="8.5" r="3" />
    <path d="M3.5 19c.6-3.2 2.7-5 5.5-5s4.9 1.8 5.5 5" />
    <path d="M15.5 5.8a3 3 0 0 1 0 5.4M17.5 14.4c1.6.7 2.6 2.3 3 4.6" />
  </Icon>
)

export const Settings = () => (
  <Icon>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2" />
    <circle cx="9" cy="17" r="2" />
  </Icon>
)

/** Another picture from the same recipe with another seed: crossing arrows, as a shuffle deals another hand. */
export const Variant = () => (
  <Icon>
    <path d="M4 7.5h2.6c1.7 0 2.7.7 3.6 2.1l3.6 4.8c.9 1.4 1.9 2.1 3.6 2.1H20" />
    <path d="M4 16.5h2.6c1.3 0 2.2-.4 3-1.2M13.8 8.7c.8-.8 1.7-1.2 3-1.2H20" />
    <path d="m17.5 5 2.5 2.5-2.5 2.5M17.5 14l2.5 2.5-2.5 2.5" />
  </Icon>
)

/** A frame's fold toggle: down to open a folded frame, up to fold an open one. */
export const Fold = ({ folded }: { folded: boolean }) => (
  <Icon>
    <path d={folded ? 'm7 10 5 5 5-5' : 'm7 14 5-5 5 5'} />
  </Icon>
)

/** A page's right side, closed (chrome/SidePanel.tsx). */
export const SidePanel = () => (
  <Icon>
    <rect x="4" y="5" width="16" height="14" rx="2.5" />
    <path d="M14.5 5v14" />
  </Icon>
)

/** The picture's detail layers. */
export const Layers = () => (
  <Icon>
    <path d="m12 3.5 8.5 4.5-8.5 4.5L3.5 8z" />
    <path d="m3.5 12.5 8.5 4.5 8.5-4.5" />
    <path d="m3.5 16.5 8.5 4.5 8.5-4.5" />
  </Icon>
)

/** Make the picture: a four-point star with rounded tips. */
export const Generate = () => (
  <Icon size={16} filled>
    <path d="M12 2.5C12.7 8 16 11.3 21.5 12 16 12.7 12.7 16 12 21.5 11.3 16 8 12.7 2.5 12 8 11.3 11.3 8 12 2.5Z" />
  </Icon>
)

/** Make it again, or once more. */
export const Again = () => (
  <Icon size={16}>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M19.5 4.5v4.5H15" />
  </Icon>
)

/** Newer versions: an arrow rising in a ring. */
export const Updates = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 16.5v-9M8.5 11 12 7.5l3.5 3.5" />
  </Icon>
)

/** A warning triangle: what went wrong. */
export const Alert = () => (
  <Icon>
    <path d="M12 4 3 19.5h18z" />
    <path d="M12 10v4.5M12 17v.01" />
  </Icon>
)

export const Close = ({ size }: { size?: number }) => (
  <Icon size={size}>
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </Icon>
)

/** A rounded square, as on a player: stop what is under way. */
export const Stop = () => (
  <Icon filled>
    <rect x="7" y="7" width="10" height="10" rx="2" />
  </Icon>
)

/** Line pictures up: a guide line and two bars against it, one icon per edge and middle. */
const align = {
  left: 'M4 4v16M8 7h11M8 13h7',
  center: 'M12 4v16M6 7h12M8.5 13h7',
  right: 'M20 4v16M5 7h11M9 13h7',
  top: 'M4 4h16M7 8v11M13 8v7',
  middle: 'M4 12h16M7 6v12M13 8.5v7',
  bottom: 'M4 20h16M7 5v11M13 9v7',
} as const

export const Align = ({ how }: { how: keyof typeof align }) => (
  <Icon>
    <path d={align[how]} strokeWidth={2.2} />
  </Icon>
)

/** Even out the gaps: three bars with equal space between them, across or down. */
export const Distribute = ({ axis }: { axis: 'x' | 'y' }) => (
  <Icon>
    <path d={axis === 'x' ? 'M5 6v12M12 8v8M19 6v12' : 'M6 5h12M8 12h8M6 19h12'} strokeWidth={2.2} />
  </Icon>
)

export const Trash = () => (
  <Icon>
    <path d="M4.5 7h15M10 7V5h4v2M6.5 7l1 13h9l1-13" />
  </Icon>
)

/** An eye: a step that only looks. */
export const Eye = () => (
  <Icon>
    <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </Icon>
)

/** An eye struck through: what cannot be seen. */
export const EyeOff = () => (
  <Icon>
    <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
    <path d="M5 5l14 14" />
  </Icon>
)

/** A circle struck through: what is turned off. */
export const Off = () => (
  <Icon>
    <circle cx="12" cy="12" r="8" />
    <path d="M6.5 6.5l11 11" />
  </Icon>
)

/** The power symbol: turn a machine off. */
export const Power = () => (
  <Icon>
    <path d="M12 4v7.5" />
    <path d="M7.4 7a7 7 0 1 0 9.2 0" />
  </Icon>
)

/** A padlock: what stays as it is, such as a key the shortcuts cannot change. */
export const Lock = () => (
  <Icon>
    <rect x="5.5" y="10.5" width="13" height="9.5" rx="2" />
    <path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />
  </Icon>
)

/** A key: a platform's API key, to replace. */
export const Key = () => (
  <Icon>
    <circle cx="8" cy="15" r="4.5" />
    <path d="M11.2 11.8L20 3M16.5 6.5l2.5 2.5M14 9l2 2" />
  </Icon>
)

/** A pencil: a step that changes the canvas. */
export const Pencil = () => (
  <Icon>
    <path d="M15.5 4.5l4 4L8.5 19.5H4.5v-4z" />
    <path d="M13 7l4 4" />
  </Icon>
)

/** A loop drawn freehand with its tail: select what it goes round. */
export const Lasso = () => (
  <Icon>
    <path d="M7.5 16.5C4.5 15 3.5 12.5 4.5 10c1.4-3.6 6.6-5.3 11-4.2 4 1 5.6 4.2 3.8 6.9-1.7 2.6-6.2 3.8-10.3 3.3" />
    <path d="M8.5 15.5c-1.5.8-1.7 2.5-.5 3.3 1 .7 2.4.2 2.6-1" />
  </Icon>
)

/** A pointer on a dashed outline: click an object to select it. */
export const ObjectSelect = () => (
  <Icon>
    <path d="M12.5 4.5a7.5 7.5 0 0 0-7.9 9" strokeDasharray="2.5 2.5" />
    <path d="M10 10l9.5 3.5-4 1.5-1.5 4z" />
  </Icon>
)

/** A frame around things: put them in a group. */
export const Frame = () => (
  <Icon>
    <rect x="4" y="6" width="16" height="13" rx="2.5" strokeDasharray="3 2.5" />
    <path d="M4 3.5h6" />
  </Icon>
)

/** A letter T: a description, the words a picture is made from. */
export const Text = () => (
  <Icon>
    <path d="M5.5 6.5V5h13v1.5M12 5v14M9.5 19h5" />
  </Icon>
)

/** A sticky note with its corner turned: words left on the canvas for people. */
export const Note = () => (
  <Icon>
    <path d="M5 5h14v9l-5 5H5Z" />
    <path d="M19 14h-5v5" />
  </Icon>
)

/** A die showing five: the seed a run draws. */
export const Dice = () => (
  <Icon>
    <rect x="4" y="4" width="16" height="16" rx="3.5" />
    <circle cx="8.5" cy="8.5" r="0.6" fill="currentColor" />
    <circle cx="15.5" cy="8.5" r="0.6" fill="currentColor" />
    <circle cx="12" cy="12" r="0.6" fill="currentColor" />
    <circle cx="8.5" cy="15.5" r="0.6" fill="currentColor" />
    <circle cx="15.5" cy="15.5" r="0.6" fill="currentColor" />
  </Icon>
)

/** Two corner brackets crossing: keep a part of the picture. */
const Crop = () => (
  <Icon>
    <path d="M7 3.5V17h13.5M3.5 7H17v13.5" />
  </Icon>
)

/** A wide frame, an upright one over it and an arrow turning between them: swap a crop's width and height. */
export const Orientation = () => (
  <Icon>
    <rect x="3.5" y="10" width="12" height="8.5" rx="1.5" />
    <rect x="11" y="3.5" width="8.5" height="12" rx="1.5" />
    <path d="M4 7a3.5 3.5 0 0 1 3.5-3.5M6 1.8 7.5 3.5 6 5.2" />
  </Icon>
)

/** A frame with arrows out of it: extend the picture past its edges. */
const Expand = () => (
  <Icon>
    <rect x="8" y="8" width="8" height="8" rx="1.5" />
    <path d="M12 2.5v3M10.5 4 12 2.5 13.5 4M12 21.5v-3M10.5 20l1.5 1.5 1.5-1.5M2.5 12h3M4 10.5 2.5 12 4 13.5M21.5 12h-3M20 10.5l1.5 1.5-1.5 1.5" />
  </Icon>
)

/** Scissors: cut a video down to a part of it. */
export const Scissors = () => (
  <Icon>
    <circle cx="6.5" cy="7" r="2.5" />
    <circle cx="6.5" cy="17" r="2.5" />
    <path d="M8.6 8.4 20 17M8.6 15.6 20 7" />
  </Icon>
)

/** Four tiles in a grid: lay things out again in order. */
export const Tidy = () => (
  <Icon>
    <rect x="4" y="4" width="7" height="7" rx="1.6" />
    <rect x="13" y="4" width="7" height="7" rx="1.6" />
    <rect x="4" y="13" width="7" height="7" rx="1.6" />
    <rect x="13" y="13" width="7" height="7" rx="1.6" />
  </Icon>
)

/** A ruled grid: every result at once, in rows. */
export const Grid = () => (
  <Icon>
    <rect x="4" y="4" width="16" height="16" rx="2" />
    <path d="M9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16" />
  </Icon>
)

/** A heart: liked, filled; not, an outline. */
export const Heart = ({ filled }: { filled?: boolean }) => (
  <Icon>
    <path d="M12 19.5s-7-4.4-7-9.6A3.9 3.9 0 0 1 12 7.6a3.9 3.9 0 0 1 7 2.3c0 5.2-7 9.6-7 9.6z" fill={filled ? 'currentColor' : 'none'} />
  </Icon>
)

/** A five-point star: a favourite, filled; not, an outline. */
export const Favourite = ({ filled }: { filled?: boolean }) => (
  <Icon filled={filled}>
    <path d="m12 4 2.4 5.1 5.6.7-4.1 3.8 1.1 5.6-5-2.8-5 2.8 1.1-5.6L4 9.8l5.6-.7z" />
  </Icon>
)

/** Filter lines beside a small heart: show only the liked; filled while on. */
export const LikedOnly = ({ filled }: { filled?: boolean }) => (
  <Icon>
    <path d="M3.5 7h16M3.5 12h6.5M3.5 17h4.5" />
    <path d="M16.5 19.5s-4-2.5-4-5.5a2.2 2.2 0 0 1 4-1.3 2.2 2.2 0 0 1 4 1.3c0 3-4 5.5-4 5.5z" fill={filled ? 'currentColor' : 'none'} />
  </Icon>
)

/** A landscape in a frame: a picture. */
export const Picture = () => (
  <Icon>
    <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
    <path d="M3.5 16l5-4.5 4 3.5 2.5-2 5.5 4.5" />
    <circle cx="15.5" cy="9.5" r="1.5" />
  </Icon>
)

/** A frame with a play mark: a video. */
export const Film = () => (
  <Icon>
    <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
    <path d="M10.5 9.3v5.4l4.5-2.7z" />
  </Icon>
)

/** A book: what a film's people, places and things are settled as. */
export const Book = () => (
  <Icon>
    <path d="M5 17.8V6a2 2 0 0 1 2-2h12v16H7.2A2.2 2.2 0 0 1 5 17.8z" />
    <path d="M5 17.8a2.2 2.2 0 0 1 2.2-2.2H19" />
  </Icon>
)

/** A strip of film with its holes: shots. */
export const Shots = () => (
  <Icon>
    <rect x="3.5" y="5" width="17" height="14" rx="2" />
    <path d="M8 5v14M16 5v14M3.5 9.7H8M3.5 14.3H8M16 9.7h4.5M16 14.3h4.5" />
  </Icon>
)

/** Pictures side by side: compare them. */
export const Compare = () => (
  <Icon>
    <rect x="3.5" y="6" width="7.5" height="12" rx="1.8" />
    <rect x="13" y="6" width="7.5" height="12" rx="1.8" />
  </Icon>
)

/** Bring to the front: the card in front, whole and filled, over one behind it. */
export const ToFront = () => (
  <Icon>
    <path d="M9.5 14.5h-4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v4" />
    <rect x="9.5" y="9.5" width="11" height="11" rx="2" fill="currentColor" />
  </Icon>
)

/** Send to the back: the card behind filled, where the outlined one in front leaves it showing. */
export const ToBack = () => (
  <Icon>
    <path d="M14.5 9.5v-4a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h4v-5z" fill="currentColor" />
    <rect x="9.5" y="9.5" width="11" height="11" rx="2" />
  </Icon>
)

/** A tick: make this the one. */
export const Pick = () => (
  <Icon>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Icon>
)

/** A crosshair: aim at something on the canvas to pick it. */
export const Crosshair = () => (
  <Icon>
    <circle cx="12" cy="12" r="7" />
    <path d="M12 2.5v5M12 16.5v5M2.5 12h5M16.5 12h5" />
  </Icon>
)

/** Before and after: one picture split down the middle, one half as it was. */
export const BeforeAfter = () => (
  <Icon>
    <rect x="4" y="5" width="16" height="14" rx="2" />
    <path d="M12 5v14M12 5h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6z" fill="currentColor" />
  </Icon>
)

/** Playing part of a video; while it plays, two bars that stop it. */
export const Play = ({ playing }: { playing: boolean }) => (
  <Icon filled>{playing ? <path d="M7.5 6h2.5v12H7.5zM14 6h2.5v12H14z" /> : <path d="M8.5 5.8v12.4L18.5 12z" />}</Icon>
)

/** Sound: a speaker, with waves while it plays out loud, struck out while it is silent. */
export const Sound = ({ on }: { on: boolean }) => (
  <Icon>
    <path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3z" />
    {on ? <path d="M15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10" /> : <path d="m16 10 4 4M20 10l-4 4" />}
  </Icon>
)

/** One track heard alone: headphones, their band ending in the cups. */
export const Headphones = () => (
  <Icon>
    <path d="M4.5 14.5V12a7.5 7.5 0 0 1 15 0v2.5" />
    <path d="M4.5 14.5h2a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 6.5 19.5H6A1.5 1.5 0 0 1 4.5 18zM19.5 14.5h-2A1.5 1.5 0 0 0 16 16v2a1.5 1.5 0 0 0 1.5 1.5h.5a1.5 1.5 0 0 0 1.5-1.5z" />
  </Icon>
)

/** Out of the app: an arrow rising out of a tray. */
export const Export = () => (
  <Icon>
    <path d="M12 14.5V4M8 7.5 12 3.8l4 3.7" />
    <path d="M5 13.5v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
  </Icon>
)

/** Into the app: an arrow sinking into a tray. */
export const Import = () => (
  <Icon>
    <path d="M12 3.8v10.5M8 10.8l4 3.7 4-3.7" />
    <path d="M5 13.5v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
  </Icon>
)

/** Downloads: an arrow coming down onto a line. */
export const Download = () => (
  <Icon>
    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" />
    <path d="M5 19.5h14" />
  </Icon>
)

/** Ahead of the rest: an arrow rising to a line, the download's turning upside down. */
export const First = () => (
  <Icon>
    <path d="M12 20V9M7.5 13.5 12 9l4.5 4.5" />
    <path d="M5 4.5h14" />
  </Icon>
)

/** A contact sheet: pictures in a grid. */
export const Sheet = () => (
  <Icon>
    <rect x="4" y="4" width="7" height="7" rx="1.6" />
    <rect x="13" y="4" width="7" height="7" rx="1.6" />
    <rect x="4" y="13" width="7" height="7" rx="1.6" />
    <rect x="13" y="13" width="7" height="7" rx="1.6" />
  </Icon>
)

/** A link to share: two rings holding each other. */
export const Share = () => (
  <Icon>
    <path d="M10.2 13.8a3.6 3.6 0 0 0 5.1 0l3-3a3.6 3.6 0 0 0-5.1-5.1l-1.2 1.2" />
    <path d="M13.8 10.2a3.6 3.6 0 0 0-5.1 0l-3 3a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2" />
  </Icon>
)

/** Out to another app's page: an arrow leaving a box by its corner. */
export const ExternalLink = () => (
  <Icon>
    <path d="M13.5 4.5h6v6M19.5 4.5l-8 8" />
    <path d="M17.5 13.5v4a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h4" />
  </Icon>
)

/** A recipe: a page of lines. */
export const Recipe = () => (
  <Icon>
    <path d="M7 3.5h7l4 4v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z" />
    <path d="M14 3.5v4h4M8.5 12h7M8.5 15.5h5" />
  </Icon>
)

/** Copy: two pages, one over the other. */
export const Copy = () => (
  <Icon size={16}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2.2" />
    <path d="M15.5 8.5V6.7a2.2 2.2 0 0 0-2.2-2.2H6.7a2.2 2.2 0 0 0-2.2 2.2v6.6a2.2 2.2 0 0 0 2.2 2.2h1.8" />
  </Icon>
)

/** A broom: sweep away what nothing uses. */
export const Sweep = () => (
  <Icon>
    <path d="M19.5 4.5l-7 7" />
    <path d="M12.5 11.5l-6 1.5L4 20l7-2.5 1.5-6" />
    <path d="M7.5 16.5l2-2" />
  </Icon>
)

/** Source code: a pair of angle brackets, for where a plugin's source is. */
export const Code = () => (
  <Icon>
    <path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5" />
  </Icon>
)

/** An icon file of a plugin's, by its address on the kernel (`pluginIconUrl`), drawn the size of the app's icons. */
export const PluginImage = ({ src }: { src: string }) => <img className="plugin-image" src={src} alt="" width={18} height={18} />

/** The icons a plugin's settings section may name (plugin-api's SECTION_ICONS), each the app's own. */
export const SECTION_ICON: Record<SectionIcon, () => ReactNode> = {
  download: Download,
  engine: Engine,
  eye: Eye,
  folder: Folder,
  globe: Globe,
  layers: Layers,
  log: Log,
  models: Models,
  people: People,
  plugin: Plugin,
  queue: Queue,
  recipe: Recipe,
  search: Search,
  settings: Settings,
  share: Share,
  spark: Spark,
}

/** The two ways a picture's page shows it: flat, and in depth. */
export const Cube = fine('M8 1.9l5.3 3v6.2L8 14.1l-5.3-3V4.9zM2.7 4.9L8 8l5.3-3.1M8 8v6.1')

/** The icons an edit step may name (plugin-api's STEP_ICONS), each the app's own. */
export const STEP_ICON: Record<StepIcon, () => ReactNode> = {
  adjust: fine(
    'M2.3 4.7h6.5M12.3 4.7h1.4M2.3 11.3h1.4M7.2 11.3h6.5M10.5 3a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4zM5.4 9.6a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4z',
  ),
  crop: Crop,
  cutout: fine('M8 4a2.1 2.1 0 1 1 0 4.2A2.1 2.1 0 0 1 8 4zM4 13.7c.2-2.3 1.7-3.5 4-3.5s3.8 1.2 4 3.5M1.9 4.6V1.9h2.7M14.1 4.6V1.9h-2.7'),
  enlarge: fine('M2.3 9.3h4.4v4.4H2.3zM2.3 6.6V2.3h11.4v11.4H9.4M7.9 8.1l3.1-3.1M8.5 4.9h2.6v2.6'),
  erase: fine('M6.3 13.2 2.7 9.6a1 1 0 0 1 0-1.4l5.5-5.5a1 1 0 0 1 1.4 0l3.7 3.7a1 1 0 0 1 0 1.4l-5.4 5.4zM5.5 5.4l5.1 5.1M6.3 13.2h7.4'),
  expand: Expand,
  extend: fine('M2.2 4.5h6v7h-6zM10.4 8h3.4M12 6.3 13.8 8 12 9.7'),
  frames: fine('M2.2 4.5h3.2v7H2.2zM10.6 4.5h3.2v7h-3.2zM8 4v1.6M8 7.2v1.6M8 10.4V12'),
  instruct: fine('M2.8 13.2l.6-2.8L9.8 4 12 6.2l-6.4 6.4zM12.3 8.9l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z'),
  redraw: fine(
    'M13.7 2.3 8.3 7.7M8.3 7.6c-1.6-.4-2.9.7-3.1 2.2-.1.9-.6 1.4-1.5 1.6 2 1.1 5.2.7 5.5-1.9.1-.8-.3-1.5-.9-1.9zM2.3 5.2V2.3h2.9M13.7 10.8v2.9h-2.9',
  ),
  sound: () => <Sound on />,
  trim: Scissors,
  voice: fine('M8 2.2a2 2 0 0 1 2 2v3.2a2 2 0 0 1-4 0V4.2a2 2 0 0 1 2-2zM4 7.4a4 4 0 0 0 8 0M8 11.4v2.4M6 13.8h4'),
}

/** A dashed frame: the part of the picture that changes. */
export const Area = fine('M2.5 5.2V2.5h2.7M10.8 2.5h2.7v2.7M13.5 10.8v2.7h-2.7M5.2 13.5H2.5v-2.7M7 2.5h2M7 13.5h2M2.5 7v2M13.5 7v2')

/** A quarter turn and the two mirrors of a picture. */
export const QuarterRight = fine('M3 9.5h6.5V14H3zM5 6.5C5.3 4 7.5 2.5 10 2.9c1.7.3 3 1.5 3.5 3.1M13.9 3.3l-.3 2.9-2.8-.6')
export const QuarterLeft = fine('M13 9.5H6.5V14H13zM11 6.5C10.7 4 8.5 2.5 6 2.9c-1.7.3-3 1.5-3.5 3.1M2.1 3.3l.3 2.9 2.8-.6')
export const FlipAcross = fine('M8 2v12M6 4.5 2.3 11.5H6zM10 4.5l3.7 7H10z')
export const FlipDown = fine('M2 8h12M4.5 6 11.5 2.3V6zM4.5 10l7 3.7V10z')

/** A round button showing only an icon; its name is read out and shown as a tip on hover. */
export function IconButton({
  label,
  primary,
  small,
  pressed,
  expanded,
  disabled,
  unavailable,
  name,
  onClick,
  ref,
  children,
}: {
  label: string
  primary?: boolean
  small?: boolean
  /** A switch's state: shown on and read out as pressed while true. */
  pressed?: boolean
  /** Whether what it unfolds is open: shown on while it is, and read out as expanded or collapsed. */
  expanded?: boolean
  /** Greyed out, with `label` saying why. */
  disabled?: boolean
  /** The same, but as `Unavailable` (ui/labels.tsx) it keeps its place in the tab order, and so its tip for the keyboard. */
  unavailable?: boolean
  /** Shown beside the icon, for an action that starts a task, which a newcomer should find without hovering for it. */
  name?: string
  onClick(event: MouseEvent<HTMLButtonElement>): void
  ref?: Ref<HTMLButtonElement>
  children: ReactNode
}) {
  return (
    <button
      ref={ref}
      className={`icon-button${name ? ' named' : ''}${primary ? ' primary' : ''}${small ? ' small' : ''}${pressed || expanded ? ' on' : ''}${unavailable ? ' unavailable' : ''}`}
      aria-label={label}
      aria-disabled={unavailable ? 'true' : undefined}
      data-tip={label === name ? undefined : label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={unavailable ? undefined : onClick}
    >
      {children}
      {name && <span className="button-name">{name}</span>}
    </button>
  )
}

export const CancelButton = ({
  label = '取消',
  small,
  onClick,
}: {
  label?: string
  small?: boolean
  onClick(event: MouseEvent<HTMLButtonElement>): void
}) => (
  <IconButton label={label} small={small} onClick={onClick}>
    <Close size={16} />
  </IconButton>
)
