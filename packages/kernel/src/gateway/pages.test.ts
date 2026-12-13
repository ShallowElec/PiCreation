import type { ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { deviceCookie, joinCookie, preparingPage } from './pages'

describe('the gateway cookies', () => {
  it.each([
    [true, '__Host-picreation', /; HttpOnly; Secure; SameSite=Lax; Path=\//],
    [false, 'picreation', /; HttpOnly; SameSite=Lax; Path=\//],
  ])('marks the device cookie Secure only over HTTPS (%s)', (secure, name, attributes) => {
    const cookie = deviceCookie(name, 'token', secure)
    expect(cookie).toMatch(new RegExp(`^${name}=token`))
    expect(cookie).toMatch(attributes)
  })

  it.each([
    [true, '__Secure-picreation-join', /; HttpOnly; Secure; SameSite=Strict; Path=\/join; Max-Age=600$/],
    [false, 'picreation-join', /; HttpOnly; SameSite=Strict; Path=\/join; Max-Age=600$/],
  ])('keeps a join in a cookie to /join that is Secure only over HTTPS (%s)', (secure, name, attributes) => {
    expect(joinCookie(name, 'id_secret', secure)).toMatch(attributes)
  })

  it('forgets a join with an expired cookie', () => {
    expect(joinCookie('picreation-join', '', false)).toContain('Max-Age=0')
  })
})

it('a project whose kernel is starting is named in quotes, as a title the person gave it', () => {
  let body = ''
  const res = {
    setHeader: () => res,
    writeHead: () => res,
    end: (html: string) => {
      body = html
    },
  }
  preparingPage(res as unknown as ServerResponse, '未命名项目')
  expect(body).toContain('「未命名项目」马上就好')
})
