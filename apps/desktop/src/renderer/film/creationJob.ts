import { pageTurn } from '../agent/follow'
import { holds, type State } from '../store'
import { finishModel } from './finishJob'

export function modelBlock(state: State) {
  if (!holds(state, 'edit')) return '当前账号没有编辑权限'
  if (!state.agent) return '正在读取小派账户…'
  if (!finishModel(state)) return '请先在 Agent 设置中登录并选择模型。'
  if (state.agentSending || pageTurn(state)) return '请等待小派完成当前任务'
  return ''
}
