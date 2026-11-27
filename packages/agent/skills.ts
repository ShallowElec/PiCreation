import { fileURLToPath } from 'node:url'

/**
 * The folder of the skills this package ships, one folder per skill. Found beside this module, which is where it is
 * both in the source and in the kernel's bundle: there this module is built into a file at the bundle's top, and the
 * kernel's build copies the folder next to it (see packages/kernel/vite.config.ts).
 */
export const SKILLS_DIR = fileURLToPath(new URL('./skills', import.meta.url))
