/** How the GPU's memory is named to the user, by the kernel and the pages alike. */

/** Video memory is sold and read in binary gigabytes: a "16 GB" card reports 16 376 MiB, which decimal units call 17.2. */
export const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`
