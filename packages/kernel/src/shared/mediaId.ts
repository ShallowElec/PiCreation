/**
 * A picture, video or sound in the project's assets/ folder: the SHA-256 of its bytes and its format. What a card shows,
 * takes as an input or hands out, as on a share link, is one of these and never another file of the folder. It stands by
 * itself because a card reads its film (`image.ts`, `film.ts`), and the records of both name files by it.
 */
export const MEDIA_ID = /^[0-9a-f]{64}\.(png|jpg|webp|mp4|webm|wav|mp3)$/
