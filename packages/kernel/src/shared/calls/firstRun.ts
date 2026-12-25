/** Calls of the first run: what this machine offers to start with, and starting the plan picked. */
import { z } from 'zod'
import type { ImportReport } from '../api'
import type { FirstRunInfo } from '../firstRun'
import { call, type CallTable } from '../rpc'

const ownerView = { scope: 'view', worker: 'owner' } as const

export const firstRunCalls = {
  /**
   * The plugins' starter plans that fit this machine, the other tools' folders found here, and the free space: what
   * the machine and the plugins tell, so nothing waits for a model site.
   */
  firstRun: call(ownerView).returns<FirstRunInfo>({ plumbing: 'What the first picture’s page draws its offers from', of: 'startStarter' }),
  /**
   * The bytes of what starting plan `id` queues, as its model's site tells it now; absent while the site does not
   * give every file's size. Fails, saying why, when the files cannot be read, and then the plan cannot start either.
   */
  starterSize: call(ownerView, z.string()).returns<{ bytes?: number }>({
    plumbing: 'Shows the size of an offer before it starts',
    of: 'startStarter',
  }),
  /**
   * Starts starter plan `id` (`<plugin>/<plan id>`): queues its model's diffusers folder and builds its engine's
   * environment in the background, unless it is ready; resolves once the files are queued.
   */
  startStarter: call({ scope: 'admin', worker: 'machine' }, z.string()).returns({
    title: '下载推荐模型',
    at: 'models',
    risks: ['code'],
    undo: 'none',
    note: '下载模型，并安装它的引擎',
  }),
  /**
   * Opens the sample board the app came with as a new project of the projects folder, a copy each time, so the board
   * itself never changes. The project it is opened from is deleted while it is empty and was never named, unless the
   * caller asks to keep it, as a page does that holds words written for it. Fails with `unavailable` when the app came
   * without one.
   */
  openSampleBoard: call('own', z.boolean().optional()).returns<ImportReport>({
    title: '打开示例',
    at: 'projects',
    risks: ['interrupt'],
    undo: 'none',
    note: '当前项目随即关闭；没有内容、也没起过名的空项目会直接删除',
  }),
} satisfies CallTable
