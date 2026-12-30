import { expect, it } from 'vitest'
import { homeOf } from './homes'

it.each([
  ['a plugin’s entry', 'acme.palette', 'more'],
  ['an app entry with no home of its own', 'importRecipes', 'more'],
  ['a place', 'settings', 'places'],
  ['undo', 'undo', 'header'],
  ['the search', 'search', 'rail'],
])('puts %s in its home', (_, key, home) => {
  expect(homeOf(key)).toBe(home)
})
