import { expect, it } from 'vitest'
import type { Account } from './accounts'
import { scopesIn, type ProjectEntry } from './projects'

const project: ProjectEntry = {
  id: '0123456789abcdef',
  name: '海边',
  owner: 'a',
  folder: 'people/a/projects/海边',
  members: [
    { account: 'b', role: 'edit' },
    { account: 'c', role: 'view' },
  ],
}
const member = (id: string): Account => ({ id, name: id, role: 'member', disabled: false, createdAt: 0 })

it.each([
  ['its owner everything their role gives', 'a', ['view', 'edit', 'run', 'own']],
  ['someone it is shared with to edit what editing takes', 'b', ['view', 'edit', 'run', 'own']],
  ['someone it is shared with to look only looking', 'c', ['view', 'own']],
  ['anyone else nothing', 'd', []],
])('gives %s in a project', (_, account, scopes) => {
  expect(scopesIn(project, member(account))).toEqual(scopes)
})
