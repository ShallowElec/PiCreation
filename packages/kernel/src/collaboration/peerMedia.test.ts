import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from '../session'
import type { FilmSource } from '../shared/timeline'
import { Project } from '../project'

const approved = vi.hoisted(() => vi.fn<(session: Session) => readonly FilmSource[]>())
vi.mock('./document', () => ({ peerMedia: approved }))

import { PeerFiles } from './peerMedia'

let root: string
let ownerProject: Project
let memberProject: Project
let owner: Session
let member: Session
let currentOwner: Session
let currentMember: Session

const sourceFor = (asset: string): FilmSource => ({ asset, kind: 'video', name: '潮汐来信' })

function sessionFor(project: Project): Session {
  const session = Object.create(Session.prototype)
  Object.defineProperties(session, {
    project: { value: project },
    bus: { value: { rev: 0 } },
    documentId: { value: '8be0a2e1-d802-4683-a3e0-9044e7d7f9e0' },
  })
  return session
}

async function media(bytes: number) {
  const file = join(root, 'source.mp4')
  const body = Buffer.alloc(bytes, 7)
  Buffer.from('ftyp').copy(body, 4)
  await writeFile(file, body)
  return ownerProject.putFile(file)
}

async function deliver(from: PeerFiles, to: PeerFiles) {
  for (const text of await from.poll()) await to.receive(text)
}

async function finish(ownerFiles: PeerFiles, memberFiles: PeerFiles) {
  for (let turns = 0; turns < 32 && memberFiles.status?.state === 'loading'; turns++) {
    await deliver(ownerFiles, memberFiles)
    await deliver(memberFiles, ownerFiles)
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-peer-media-test-'))
  ownerProject = await Project.open(join(root, 'owner'), '主项目', '0.1.0')
  memberProject = await Project.open(join(root, 'member'), '成员项目', '0.1.0')
  owner = sessionFor(ownerProject)
  member = sessionFor(memberProject)
  currentOwner = owner
  currentMember = member
  approved.mockReset()
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('PeerFiles', () => {
  it('copies only an approved requested timeline source in acknowledged bounded batches', async () => {
    const asset = await media(9 * 40 * 1024 + 17)
    approved.mockReturnValue([sourceFor(asset)])
    const host = new PeerFiles({ owner: { current: () => currentOwner, opened: () => ({ cuts: {} }) } })
    const guest = new PeerFiles({ member: () => currentMember })

    await guest.request(asset, [sourceFor(asset)])
    await deliver(guest, host)
    const first = await host.poll()
    expect(first).toHaveLength(8)
    expect(first.every((text) => text.startsWith('media:') && Buffer.byteLength(text) < 64 * 1024)).toBe(true)
    for (const text of first) await guest.receive(text)
    await deliver(guest, host)
    await finish(host, guest)

    expect(guest.status).toMatchObject({ asset, state: 'ready', done: 9 * 40 * 1024 + 17 })
    await expect(readFile(memberProject.assetPath(asset)!)).resolves.toEqual(await readFile(ownerProject.assetPath(asset)!))
  })

  it('refuses media omitted by either member document or owner approval', async () => {
    const asset = await media(128)
    approved.mockReturnValue([])
    const host = new PeerFiles({ owner: { current: () => currentOwner, opened: () => ({ cuts: {} }) } })
    const guest = new PeerFiles({ member: () => currentMember })

    await expect(guest.request(asset, [])).rejects.toThrow('媒体不在此项目中')
    await expect(host.receive(`media:${JSON.stringify({ type: 'request', asset, offset: 0 })}`)).rejects.toThrow('媒体未获批准')
  })

  it('stops before sending another batch when a cut switch withdraws the source without a revision', async () => {
    const asset = await media(10 * 40 * 1024)
    approved.mockReturnValue([sourceFor(asset)])
    let cut = 'first'
    const host = new PeerFiles({ owner: { current: () => owner, opened: () => ({ cuts: { episode: cut } }) } })
    const guest = new PeerFiles({ member: () => member })
    await guest.request(asset, [sourceFor(asset)])
    await deliver(guest, host)
    await deliver(host, guest)
    await deliver(guest, host)
    cut = 'other'
    approved.mockReturnValue([])
    await expect(host.poll()).rejects.toThrow('媒体未获批准')
    expect(await host.poll()).toEqual([])
    expect(memberProject.peekAsset(asset)).toBeNull()
    await guest.close()
  })

  it('repeats a manual request from the last confirmed batch offset', async () => {
    const asset = await media(10 * 40 * 1024)
    approved.mockReturnValue([sourceFor(asset)])
    const host = new PeerFiles({ owner: { current: () => currentOwner, opened: () => ({ cuts: {} }) } })
    const guest = new PeerFiles({ member: () => currentMember })

    await guest.request(asset, [sourceFor(asset)])
    await deliver(guest, host)
    for (const frame of await host.poll()) await guest.receive(frame)
    await guest.request(asset, [sourceFor(asset)])
    const retry = (await guest.poll()).find((text) => JSON.parse(text.slice('media:'.length)).type === 'request')!

    expect(JSON.parse(retry.slice('media:'.length))).toMatchObject({ type: 'request', asset, offset: 8 * 40 * 1024 })
  })

  it('does not commit media after the member project changes', async () => {
    const asset = await media(64)
    approved.mockReturnValue([sourceFor(asset)])
    const host = new PeerFiles({ owner: { current: () => currentOwner, opened: () => ({ cuts: {} }) } })
    const guest = new PeerFiles({ member: () => currentMember })

    await guest.request(asset, [sourceFor(asset)])
    await deliver(guest, host)
    const frames = await host.poll()
    currentMember = sessionFor(await Project.open(join(root, 'other'), '其他项目', '0.1.0'))

    await expect(guest.receive(frames[0]!)).rejects.toThrow('项目已切换')
    expect(guest.status).toMatchObject({ asset, state: 'failed', error: '项目已切换' })
    await expect(lstat(currentMember.project.assetPath(asset)!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('restores only hash-verified media from the member project after reconnecting', async () => {
    const asset = await media(64)
    approved.mockReturnValue([sourceFor(asset)])
    const host = new PeerFiles({ owner: { current: () => currentOwner, opened: () => ({ cuts: {} }) } })
    const guest = new PeerFiles({ member: () => currentMember })

    await guest.request(asset, [sourceFor(asset)])
    await deliver(guest, host)
    await finish(host, guest)
    expect(await guest.available([sourceFor(asset)])).toEqual([asset])

    await guest.close()
    const path = memberProject.assetPath(asset)!
    await writeFile(path, Buffer.alloc(64, 1))
    const reconnected = new PeerFiles({ member: () => currentMember })
    expect(await reconnected.available([sourceFor(asset)])).toEqual([])
    await reconnected.request(asset, [sourceFor(asset)])
    await deliver(reconnected, host)
    await finish(host, reconnected)
    expect(reconnected.status).toMatchObject({ asset, state: 'ready' })
    expect(await readFile(path)).toEqual(await readFile(ownerProject.assetPath(asset)!))
    await reconnected.close()
    const reopened = new PeerFiles({ member: () => currentMember })
    expect(await reopened.available([sourceFor(asset)])).toEqual([asset])

    currentMember = sessionFor(await Project.open(join(root, 'other'), '其他项目', '0.1.0'))
    const otherProject = new PeerFiles({ member: () => currentMember })
    expect(await otherProject.available([sourceFor(asset)])).toEqual([])
  })

  it('removes the private temporary download when closed', async () => {
    const asset = await media(64)
    const guest = new PeerFiles({ member: () => currentMember })
    await guest.request(asset, [sourceFor(asset)])

    await guest.close()

    expect(guest.status).toBeUndefined()
  })
})
