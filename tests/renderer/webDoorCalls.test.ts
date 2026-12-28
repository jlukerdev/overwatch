// F2.0.0-5: a browser's door calls (src/web/doorCalls.ts).
import { describe, expect, it, vi } from 'vitest'
import { IPC, IPC_EVENTS, ipcOk } from '@shared/ipc'
import { API_PATHS } from '@shared/server'
import { createDoorCalls, DOOR_TIMEOUT_MS, NOT_SENT_TEXT } from '../../src/web/doorCalls'
import { ServerUnreachableError, SessionEndedError } from '../../src/web/http'

const UNLOCK = IPC.unlockDoor.channel
const WATCH = IPC.watchDoors.channel
const SCREEN = IPC.watchDoorsScreen.channel
const STATES = IPC_EVENTS.doorStates.channel

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

interface Sent {
  readonly body: { channel: string; payload: unknown; connection: string; once?: string }
  readonly timeoutMs: number | undefined
  readonly answer: (value: unknown) => void
  readonly fail: (err: Error) => void
}

function setup() {
  const sent: Sent[] = []
  const timers: (() => void)[] = []
  const emit = vi.fn<(channel: string, payload: unknown) => void>()
  const state = { live: true }
  let ids = 0
  const doors = createDoorCalls({
    post: (path, body, timeoutMs) => {
      expect(path).toBe(API_PATHS.call)
      return new Promise((answer, fail) => {
        sent.push({ body: body as Sent['body'], timeoutMs, answer, fail })
      })
    },
    emit,
    isLive: () => state.live,
    newId: () => `once-${String((ids += 1))}`,
    setTimer: (run) => timers.push(run),
  })
  const at = (index: number): Sent => {
    const call = sent[index]
    if (call === undefined) throw new Error(`call ${String(index)} was not sent`)
    return call
  }
  return { doors, sent, at, timers, emit, state }
}

describe('a call that changes a door', () => {
  it.each([UNLOCK, IPC.doorAction.channel, IPC.setDoorEmergency.channel])(
    '%s is posted once, with its connection and an id of its own',
    async (channel) => {
      const t = setup()
      t.doors.connected('c1')
      const first = t.doors.invoke(channel, { a: 1 })
      void t.doors.invoke(channel, { a: 1 })
      expect(t.at(0).body).toEqual({ channel, payload: { a: 1 }, connection: 'c1', once: 'once-1' })
      expect(t.at(0).timeoutMs).toBe(DOOR_TIMEOUT_MS)
      expect(t.at(1).body.once).toBe('once-2')
      t.at(0).answer(ipcOk('done'))
      expect(await first).toEqual(ipcOk('done'))
    },
  )

  it('is not sent without a working connection, then or later', async () => {
    const t = setup()
    const refused = { ok: false, error: { kind: 'network', message: NOT_SENT_TEXT } }
    expect(await t.doors.invoke(UNLOCK, {})).toMatchObject(refused)
    t.doors.connected('c1')
    t.state.live = false
    expect(await t.doors.invoke(UNLOCK, {})).toMatchObject(refused)
    t.state.live = true
    t.doors.lost()
    expect(await t.doors.invoke(UNLOCK, {})).toMatchObject(refused)
    t.doors.connected('c2')
    await flush()
    expect(t.sent).toHaveLength(0)
    expect(t.timers).toHaveLength(0)
  })

  it('has an unknown outcome when no answer comes, and is never sent again', async () => {
    const t = setup()
    t.doors.connected('c1')
    const result = t.doors.invoke(UNLOCK, {})
    t.at(0).fail(new ServerUnreachableError())
    expect(await result).toMatchObject({
      ok: false,
      error: { kind: 'outcome-unknown', retryable: false },
    })
    t.doors.lost()
    t.doors.connected('c2')
    await flush()
    expect(t.sent).toHaveLength(1)
    expect(t.timers).toHaveLength(0)
  })

  it('leaves an ended session to the transport', async () => {
    const t = setup()
    t.doors.connected('c1')
    const result = t.doors.invoke(UNLOCK, {})
    t.at(0).fail(new SessionEndedError())
    await expect(result).rejects.toThrow(SessionEndedError)
  })
})

describe('a door watch', () => {
  const on = { watching: true }
  const off = { watching: false }

  it('goes one after another per channel, and not behind the other channel', async () => {
    const t = setup()
    t.doors.connected('c1')
    void t.doors.invoke(SCREEN, { open: false })
    void t.doors.invoke(SCREEN, { open: true })
    void t.doors.invoke(WATCH, on)
    await flush()
    expect(t.sent.map(({ body }) => body.payload)).toEqual([{ open: false }, on])
    t.at(0).fail(new ServerUnreachableError())
    await flush()
    expect(t.at(2).body.payload).toEqual({ open: true })
  })

  it('fails at once without a connection, and is asked for on the next one', async () => {
    const t = setup()
    expect(await t.doors.invoke(WATCH, on)).toMatchObject({ error: { kind: 'network' } })
    t.doors.connected('c1')
    await flush()
    expect(t.at(0).body).toEqual({ channel: WATCH, payload: on, connection: 'c1' })
    t.at(0).answer(ipcOk({ d1: 'unlocked' }))
    await flush()
    expect(t.emit.mock.calls).toEqual([[STATES, { d1: 'unlocked' }]])
  })

  it('knows nothing once the connection is lost, and does not wait for its calls', async () => {
    const t = setup()
    t.doors.connected('c1')
    const hung = t.doors.invoke(WATCH, on)
    void t.doors.invoke(SCREEN, { open: false })
    await flush()
    t.doors.lost()
    expect(await hung).toMatchObject({ error: { kind: 'network' } })
    expect(t.emit.mock.calls).toEqual([[STATES, {}]])
    t.doors.connected('c2')
    await flush()
    expect(t.sent.map(({ body }) => body.connection)).toEqual(['c1', 'c1', 'c2'])
    expect(t.at(2).body.payload).toEqual(on)
  })

  it('keeps a push that is newer than the answer', async () => {
    const t = setup()
    void t.doors.invoke(WATCH, on)
    t.doors.connected('c1')
    await flush()
    t.doors.pushed(STATES)
    t.at(0).answer(ipcOk({ d1: 'locked' }))
    await flush()
    expect(t.emit).not.toHaveBeenCalled()
  })

  it('drops the answer when the page has stopped watching meanwhile', async () => {
    const t = setup()
    void t.doors.invoke(WATCH, on)
    t.doors.connected('c1')
    await flush()
    void t.doors.invoke(WATCH, off)
    t.at(0).answer(ipcOk({ d1: 'locked' }))
    await flush()
    expect(t.emit).not.toHaveBeenCalled()
    expect(t.at(1).body.payload).toEqual(off)
    t.doors.lost()
    t.doors.connected('c2')
    await flush()
    expect(t.sent).toHaveLength(2)
  })

  it('asks again later when the server could not start it, but only for this connection', async () => {
    const t = setup()
    void t.doors.invoke(WATCH, on)
    t.doors.connected('c1')
    await flush()
    t.at(0).fail(new ServerUnreachableError())
    await flush()
    expect(t.timers).toHaveLength(1)
    t.timers[0]?.()
    await flush()
    expect(t.sent).toHaveLength(2)
    t.at(1).fail(new ServerUnreachableError())
    await flush()
    t.doors.connected('c2')
    t.timers[1]?.()
    await flush()
    expect(t.sent).toHaveLength(3)
  })

  it('repeats a stop that got lost, until the page watches again or the connection ends', async () => {
    const t = setup()
    t.doors.connected('c1')
    void t.doors.invoke(SCREEN, { open: false })
    await flush()
    t.at(0).fail(new ServerUnreachableError())
    await flush()
    t.timers[0]?.()
    await flush()
    expect(t.at(1).body.payload).toEqual({ open: false })
    t.at(1).fail(new ServerUnreachableError())
    await flush()
    void t.doors.invoke(SCREEN, { open: true })
    t.timers[1]?.()
    await flush()
    expect(t.sent.map(({ body }) => body.payload)).toEqual([
      { open: false },
      { open: false },
      { open: true },
    ])
    expect(t.emit).not.toHaveBeenCalled()
  })
})
