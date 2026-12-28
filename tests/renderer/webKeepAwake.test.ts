// NFR-8, NFR-7: the web client's wake lock (src/web/keepAwake.ts) and its return to the screen
// (src/web/comeBack.ts).
import { describe, expect, it, vi } from 'vitest'
import { HEARTBEAT_MS } from '@shared/server'
import { pageHasFullScreen } from '../../src/renderer/src/features/window/fullScreenOffered'
import { replaceOnReturn } from '../../src/web/comeBack'
import { createKeepAwake, type WakeLockLike } from '../../src/web/keepAwake'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

class FakeLock implements WakeLockLike {
  released = false
  private readonly listeners: (() => void)[] = []
  release(): Promise<void> {
    this.released = true
    for (const listener of this.listeners) listener()
    return Promise.resolve()
  }
  addEventListener(_type: 'release', listener: () => void): void {
    this.listeners.push(listener)
  }
}

function setup() {
  const locks: FakeLock[] = []
  const page = { visible: true, refuse: false }
  const listeners: Record<'visible' | 'tap', () => void> = {
    visible: () => undefined,
    tap: () => undefined,
  }
  const request = vi.fn((): Promise<WakeLockLike> => {
    if (page.refuse) return Promise.reject(new Error('NotAllowedError'))
    const lock = new FakeLock()
    locks.push(lock)
    return Promise.resolve(lock)
  })
  const keepAwake = createKeepAwake({
    request,
    isVisible: () => page.visible,
    onVisible: (listener) => (listeners.visible = listener),
    onTap: (listener) => (listeners.tap = listener),
  })
  return { keepAwake, request, locks, page, listeners }
}

describe('createKeepAwake', () => {
  it('holds one lock while a View is shown and releases it after', async () => {
    const t = setup()
    expect(await t.keepAwake.set(true)).toBe(true)
    expect(await t.keepAwake.set(true)).toBe(true)
    expect(t.request).toHaveBeenCalledTimes(1)
    expect(await t.keepAwake.set(false)).toBe(false)
    expect(t.locks[0]?.released).toBe(true)
    t.listeners.tap()
    t.listeners.visible()
    expect(t.request).toHaveBeenCalledTimes(1)
  })

  it('asks again on return after the browser took the lock', async () => {
    const t = setup()
    await t.keepAwake.set(true)
    t.page.visible = false
    await t.locks[0]?.release()
    t.listeners.tap()
    expect(t.request).toHaveBeenCalledTimes(1)
    t.page.visible = true
    t.listeners.visible()
    await flush()
    expect(t.locks[1]?.released).toBe(false)
  })

  it('tries a refused request again at the next tap', async () => {
    const t = setup()
    t.page.refuse = true
    expect(await t.keepAwake.set(true)).toBe(false)
    t.page.refuse = false
    t.listeners.tap()
    await flush()
    expect(t.locks).toHaveLength(1)
    expect(await t.keepAwake.set(true)).toBe(true)
    expect(t.request).toHaveBeenCalledTimes(2)
  })

  it('releases a lock that arrives when it is no longer wanted', async () => {
    const t = setup()
    const asked = t.keepAwake.set(true)
    await t.keepAwake.set(false)
    expect(await asked).toBe(false)
    expect(t.locks[0]?.released).toBe(true)
  })

  it('asks once more when the page came back while a refusal was on its way', async () => {
    const t = setup()
    t.page.refuse = true
    const asked = t.keepAwake.set(true)
    t.page.refuse = false
    t.listeners.visible()
    expect(await asked).toBe(true)
    expect(t.request).toHaveBeenCalledTimes(2)
  })

  it('does nothing where there is no wake lock', async () => {
    const none = createKeepAwake({
      request: null,
      isVisible: () => true,
      onVisible: () => undefined,
      onTap: () => undefined,
    })
    expect(await none.set(true)).toBe(false)
  })
})

describe('replaceOnReturn', () => {
  it('trusts the connection only after a short time away', () => {
    expect(replaceOnReturn(null, 5)).toBe(false)
    expect(replaceOnReturn(1000, 1000 + HEARTBEAT_MS)).toBe(false)
    expect(replaceOnReturn(1000, 1001 + HEARTBEAT_MS)).toBe(true)
    expect(replaceOnReturn(1000, 0)).toBe(true)
  })
})

describe('pageHasFullScreen', () => {
  it('knows both names and a browser with neither', () => {
    expect(pageHasFullScreen({ fullscreenEnabled: true })).toBe(true)
    expect(pageHasFullScreen({ webkitFullscreenEnabled: true })).toBe(true)
    expect(pageHasFullScreen({ fullscreenEnabled: false })).toBe(false)
    expect(pageHasFullScreen({})).toBe(false)
  })
})
