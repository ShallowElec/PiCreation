import { duplexPair } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { receiveDirect } from './easyTier'

it('preserves the order and UTF-8 content of split or coalesced frames without forwarding heartbeats', async () => {
  const [socket, peer] = duplexPair()
  const frames: string[] = []
  const received = receiveDirect(socket, async (frame) => {
    frames.push(frame)
  })
  const bytes = Buffer.from('海边\n\nmedia:one\n')
  peer.write(bytes.subarray(0, 1))
  peer.end(bytes.subarray(1))
  await received
  expect(frames).toEqual(['海边', 'media:one'])
})

it('rejects an oversized direct frame before receiving its delimiter', async () => {
  const [socket, peer] = duplexPair()
  const received = receiveDirect(socket, vi.fn())
  peer.write('帧'.repeat(22_000))
  await expect(received).rejects.toThrow('协作消息过大')
  peer.destroy()
})

it('keeps sending heartbeats during a slow sync and only counts idle time after reading resumes', async () => {
  vi.useFakeTimers()
  const [socket, peer] = duplexPair()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  try {
    const frames: string[] = []
    const reading = receiveDirect(socket, async (frame) => {
      frames.push(frame)
      if (frame === 'first') {
        started.resolve()
        await resume.promise
      }
    })
    const received = Promise.allSettled([reading])
    let pulses = ''
    peer.setEncoding('utf8').on('data', (text: string) => (pulses += text))
    peer.write('first\n')
    await started.promise
    peer.write('\nsecond\n')
    await vi.advanceTimersByTimeAsync(25_000)
    expect(pulses).toBe('\n\n\n\n\n')
    expect(frames).toEqual(['first'])
    expect(socket.destroyed).toBe(false)

    resume.resolve()
    await vi.advanceTimersByTimeAsync(19_999)
    expect(frames).toEqual(['first', 'second'])
    expect(socket.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(socket.destroyed).toBe(true)
    await received
  } finally {
    resume.resolve()
    peer.destroy()
    socket.destroy()
    vi.useRealTimers()
  }
})

it('closes a silent forward even if the local end is still accepting heartbeats', async () => {
  vi.useFakeTimers()
  const [socket, peer] = duplexPair()
  try {
    const received = Promise.allSettled([receiveDirect(socket, vi.fn())])
    let pulses = ''
    peer.setEncoding('utf8').on('data', (text: string) => (pulses += text))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(pulses).toBe('\n\n\n')
    peer.write('\n')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(socket.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    await received
    expect(socket.destroyed).toBe(true)
  } finally {
    peer.destroy()
    socket.destroy()
    vi.useRealTimers()
  }
})
