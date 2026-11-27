/** How the GPU's memory and the programs holding it are named to the user, by the kernel and the pages alike. */

/** Video memory is sold and read in binary gigabytes: a "16 GB" card reports 16 376 MiB, which decimal units call 17.2. */
export const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

/** A program's name without its folder, as the driver gives the path it was started from. */
export const programName = (path: string) => path.split(/[\\/]/).pop() || path
