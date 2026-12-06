/**
 * Each line role's colour, as an oklch hue: the sockets a line lands on and the lines themselves wear it on the page,
 * and the kernel draws lines in it in the schematic view it hands agents, so both read the same. A description's line
 * wears the colour of text.
 */
import type { Socket } from './image'

export const roleHue: Record<Socket, number> = { reference: 265, init: 40, control: 165, first: 330, last: 95, prompt: 125 }
