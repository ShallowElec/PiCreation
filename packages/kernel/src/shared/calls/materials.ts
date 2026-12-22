/**
 * Calls on 素材库. The library is the person's own, so every call needs `own`; on a server the gateway keeps each
 * person's, and a project's kernel answers none of these.
 */
import { z } from 'zod'
import {
  collectionSchema,
  materialChangeSchema,
  materialEntrySchema,
  materialQuerySchema,
  type AddedMaterial,
  type MaterialDetail,
  type MaterialProblem,
  type MaterialsPage,
  type MaterialsState,
} from '../materials'
import { call, type CallTable } from '../rpc'

const id = z.uuid()
const ids = z.array(id).min(1).max(1000)

export const materialsCalls = {
  /** For a page that shows the library: catches up with what changed while none did, and answers how it stands. */
  openMaterials: call('own').returns<MaterialsState>(),
  /** Searches one list whole: the page of tiles asked for, with the count of every facet value. */
  queryMaterials: call('own', materialQuerySchema).returns<MaterialsPage>(),
  /** The look of the picture `upload`, a file sent to `POST /materials`, to search for its like, once or again and again. */
  materialLook: call('own', id).returns<string>(),
  /** Those of `ids` that are there, in that order. */
  readMaterials: call('own', ids).returns<MaterialDetail[]>(),
  /** Keeps files, each put into the 合集 if one is named; answers what became of each, in order. */
  addMaterials: call('own', z.array(materialEntrySchema).min(1).max(1000), id.optional()).returns<AddedMaterial[]>(),
  changeMaterials: call('own', ids, materialChangeSchema).returns(),
  /** Puts materials into the 回收站, which deletes them for good after 30 days. */
  deleteMaterials: call('own', ids).returns(),
  restoreMaterials: call('own', ids).returns(),
  /** Deletes for good what is in the 回收站, or those of it named, with their files where the library keeps them. */
  emptyMaterials: call('own', ids.optional()).returns(),
  /** Makes or changes a 合集 or a kept search; answers its id. */
  saveCollection: call('own', collectionSchema).returns<string>(),
  /** Deletes a 合集 with those inside it; what was in them stays in the library. */
  deleteCollection: call('own', id).returns(),
  /** Brings a deleted 合集 back with those that went with it. */
  restoreCollection: call('own', id).returns(),
  /** The files that could not be read, and why. */
  materialProblems: call('own').returns<MaterialProblem[]>(),
  /** Reads files that failed again: all of them, or those of the materials named. */
  retryMaterials: call('own', ids.optional()).returns(),
} satisfies CallTable
