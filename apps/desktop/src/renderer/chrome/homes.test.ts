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
  ['importing a project, which the library offers', 'importProject', 'tools'],
  ['who is here', 'presence', 'people'],
])('puts %s of the ✦ row in its home', (_, key, home) => {
  expect(homeOf(key)).toBe(home)
})
