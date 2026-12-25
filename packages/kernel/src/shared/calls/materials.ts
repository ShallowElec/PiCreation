/**
 * Calls on 素材库. The library is the person's own, so every call needs `own`; on a server the gateway keeps each
 * person's, and a project's kernel answers none of these.
 */
import { z } from 'zod'
import {
  collectionSchema,
  materialChangeSchema,
  materialEntrySchema,
  materialId,
  materialQuerySchema,
  type AddedMaterial,
  type MaterialDetail,
  type MaterialProblem,
  type MaterialsPage,
  type MaterialsState,
} from '../materials'
import { absolutePath, call, type CallTable } from '../rpc'

const id = z.uuid()
const ids = z.array(id).min(1).max(1000)
/** Those of results too. */
const anyIds = z.array(materialId).min(1).max(1000)

const library = { scope: 'own', serverBlock: 'materials' } as const

export const materialsCalls = {
  /**
   * For a page that shows the library, when it opens and when a run ended since: catches up with what changed in linked
   * folders and in the person's projects, which the `materials` channel then tells, and answers how it stands.
   */
  openMaterials: call(library).returns<MaterialsState>(),
  /** Searches one list whole: the page of tiles asked for, with the count of every facet value. */
  queryMaterials: call(library, materialQuerySchema).returns<MaterialsPage>(),
  /** The look of the picture `upload`, a file sent to `POST /materials`, to search for its like, once or again and again. */
  materialLook: call(library, id).returns<string>(),
  /** Those of `ids` that are there, in that order. */
  readMaterials: call(library, anyIds).returns<MaterialDetail[]>(),
  /** Keeps files, each put into the 合集 if one is named; answers what became of each, in order. */
  addMaterials: call(library, z.array(materialEntrySchema).min(1).max(1000), id.optional()).returns<AddedMaterial[]>(),
  changeMaterials: call(library, ids, materialChangeSchema).returns(),
  /** Puts materials into the 回收站, which deletes them for good after 30 days. */
  deleteMaterials: call(library, ids).returns(),
  restoreMaterials: call(library, ids).returns(),
  /** Deletes for good what is in the 回收站, or those of it named, with their files but for those of linked folders. */
  emptyMaterials: call(library, ids.optional()).returns(),
  /**
   * Links a folder on the kernel's machine and answers its id, the one it has if it is linked: its pictures, videos and
   * sounds are listed where they lie, and followed.
   */
  linkMaterials: call(library, absolutePath('素材文件夹')).returns<string>(),
  /** Points a linked folder at where it is now. */
  relocateMaterials: call(library, id, absolutePath('素材文件夹')).returns(),
  /** Unlinks a folder: what only it has leaves the library, and its files stay as they are. */
  unlinkMaterials: call(library, id).returns(),
  /**
   * How many each kept search finds, by its id, once nothing has changed for a second, or ten seconds after it was asked:
   * for a page that shows them, which asks again when the `materials` channel tells of a change.
   */
  countSavedSearches: call(library).returns<Record<string, number>>(),
  /** Makes or changes a 合集 or a kept search; answers its id. */
  saveCollection: call(library, collectionSchema).returns<string>(),
  /** Deletes a 合集 with those inside it; what was in them stays in the library. */
  deleteCollection: call(library, id).returns(),
  /** Brings a deleted 合集 back with those that went with it. */
  restoreCollection: call(library, id).returns(),
  /** The files that could not be read, and why. */
  materialProblems: call(library).returns<MaterialProblem[]>(),
  /** Reads files that failed again: all of them, linked folders looked through too, or those of the materials and results named. */
  retryMaterials: call(library, anyIds.optional()).returns(),
} satisfies CallTable
