import type { ProductionOp, ProductionResult } from '../shared/production'
import type { ProductionInput } from './productionInput'
import { alignWords } from './alignWords'
import { auditProgram } from './auditProgram'
import { breakdown } from './breakdown'
import { chapters } from './chapters'
import { directionPlan } from './directionPlan'
import { director } from './director'
import { enhance } from './enhance'
import { exchange } from './exchange'
import { foley } from './foley'
import { followMotion } from './followMotion'
import { frameFiles } from './frameFiles'
import { lipSync } from './lipSync'
import { matchStyle } from './matchStyle'
import { matte } from './matte'
import { performanceVoice } from './performanceVoice'
import { repairLoop } from './repairLoop'
import { rework } from './rework'
import { selectTakes } from './selectTakes'
import { separate } from './separate'
import { soundSync } from './soundSync'
import { templates } from './templates'

export async function produce(input: ProductionInput, op: ProductionOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  switch (op.type) {
    case 'director':
      return director(input, op)
    case 'directionPlan':
      return directionPlan(input, op)
    case 'rework':
      return rework(input, op)
    case 'selectTakes':
      return selectTakes(input, op)
    case 'matchStyle':
      return matchStyle(input, op)
    case 'breakdown':
      return breakdown(input, op)
    case 'auditProgram':
      return auditProgram(input, op.range)
    case 'repairLoop':
      return repairLoop(input, op)
    case 'enhance':
      return enhance(input, op)
    case 'matte':
      return matte(input, op)
    case 'followMotion':
      return followMotion(input, op)
    case 'lipSync':
      return lipSync(input, op)
    case 'performanceVoice':
      return performanceVoice(input, op)
    case 'alignWords':
      return alignWords(input, op)
    case 'soundSync':
      return soundSync(input, op)
    case 'separate':
      return separate(input, op)
    case 'foley':
      return foley(input, op)
    case 'chapters':
      return chapters(input, op)
    case 'templates':
      return templates(input, op)
    case 'exchange':
      return exchange(input, op)
    case 'frameFiles':
      return frameFiles(input, op)
  }
}
