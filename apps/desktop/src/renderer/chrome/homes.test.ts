import { expect, it } from 'vitest'
import { homeOf } from './homes'

it.each([
  ['a plugin’s entry', 'acme.palette', 'more'],
  ['an app entry with no home of its own', 'importRecipes', 'more'],
  ['the update waiting to be installed', 'update', 'places'],
  ['a place', 'settings', 'places'],
  ['undo', 'undo', 'history'],
  ['the queue', 'queue', 'find'],
  ['the library', 'library', 'project'],
  ['who is here', 'presence', 'people'],
  ['the view, which the zoom pill holds', 'zoomMenu', 'none'],
  ['the log, which 引擎与平台 holds', 'logs', 'none'],
])('puts %s of the ✦ row in its 2D home', (_, key, home) => {
  expect(homeOf(key)).toBe(home)
})
