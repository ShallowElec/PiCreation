/**
 * How a document names a node's type. The app's own types are bare (`image`, `frame`); a plugin's carry its id before a
 * slash (`someone.thing/box`), so a node whose plugin is missing still says which plugin it needs.
 */
import type { Contribution } from './api'
import { VIEW } from './savedView'
import { STORY } from './story'

export const FILM = 'film'

/** Project records that do not occupy space must not be selected or moved with the cards. */
export const onCanvas = (type: string): boolean => type !== VIEW && type !== STORY && type !== FILM

/** The app's id in the contributions index. */
export const APP = 'picreation.app'

/** The type a document stores for a declared node type. */
export const typeOf = (entry: Pick<Contribution<'nodeTypes'>, 'plugin' | 'id'>): string =>
  entry.plugin === APP ? entry.id : `${entry.plugin}/${entry.id}`

/** The plugin a type belongs to: what comes before its slash, or the whole type when it has none. */
export const pluginOf = (type: string): string => type.split('/')[0] ?? type

/** Why a node's params cannot be stored, in the words the page shows as they are: its type's name and the first issue. */
export const invalidParams = (name: string, why: string): string => `${name}参数无效：${why}`
