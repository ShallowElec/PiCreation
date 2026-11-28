import { expect, it } from 'vitest'
import { licenceLink } from './licence'

const model = { name: 'FLUX.1 schnell', page: 'https://huggingface.co/black-forest-labs/FLUX.1-schnell' }

it.each([
  ['an SPDX licence to its text on spdx.org', 'Apache-2.0', 'https://spdx.org/licenses/Apache-2.0.html'],
  ['a licence SPDX does not list to the model page', 'LicenseRef-CreativeML-OpenRAIL-M', model.page],
])('a plan links %s', (_, id, link) => {
  expect(licenceLink({ licence: { id, name: id, commercial: true }, model })).toBe(link)
})
