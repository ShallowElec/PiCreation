import { expect, it } from 'vitest'
import { statusProblem } from './http'

it.each([
  [401, 'hub.test 拒绝访问：填写访问令牌（状态码 401）'],
  [403, 'hub.test 拒绝访问：填写访问令牌（状态码 403）'],
  [404, 'hub.test 上找不到这个页面或文件（状态码 404）'],
  [410, 'hub.test 上找不到这个页面或文件（状态码 410）'],
  [429, 'hub.test 限制了访问次数：稍后重试（状态码 429）'],
  [503, 'hub.test 暂时出错：稍后重试（状态码 503）'],
  [418, 'hub.test 出错（状态码 418）'],
])('words an answer of status %i by what happened, with the refusal’s hint only on a refusal', (status, said) => {
  expect(statusProblem('hub.test', status, '：填写访问令牌')).toBe(said)
})
