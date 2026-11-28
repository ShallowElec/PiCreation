/** How the GPU's memory and the programs holding it are named to the user, by the kernel and the pages alike. */

/** Video memory is sold and read in binary gigabytes: a "16 GB" card reports 16 376 MiB, which decimal units call 17.2. */
export const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

/**
 * A program's name, from what the driver says started it: the path of its executable on Windows, its whole command line
 * on Linux. The folder and the arguments go: a browser's arguments run past a thousand characters, tell the user
 * nothing and may be private.
 */
export function programName(started: string): string {
  const text = started.trim()
  // A Windows path may hold spaces, so it ends at its extension rather than at the first space.
  const executable = /^.*?\.exe\b/i.exec(text)?.[0] ?? text.split(/\s/, 1)[0] ?? text
  return executable.split(/[\\/]/).pop() || executable
}
