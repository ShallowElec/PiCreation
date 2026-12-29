import { z } from 'zod'
import { editReviewSchema, type EditReview } from '../editReview'
import { productionSchema, type ProductionPlan, type ProductionResult } from '../production'
import { absolutePath, call, type CallTable } from '../rpc'
import { saved } from './film'

const task = saved.extend({ rev: z.int().nonnegative(), operation: productionSchema })
export const productionCalls = {
  agentEditReview: call('own', editReviewSchema).returns<EditReview>({
    plumbing: 'Inspects changes to a particular saved cut for the review panel',
  }),
  productionPlan: call('own', task).returns<ProductionPlan>({
    plumbing: 'Binds the repair plan and its prices to the page that will confirm them',
  }),
  produceFilm: call(
    { scope: 'own', spending: '运行' },
    task.extend({ folder: absolutePath('保存位置').optional(), approval: z.string().uuid().optional() }),
    z.string().min(1).max(128),
  ).returns<ProductionResult>({
    plumbing: 'Runs a production operation for the cut editor or its dedicated, approval-aware tools',
  }),
} satisfies CallTable
