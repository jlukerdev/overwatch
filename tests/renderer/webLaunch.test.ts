// VIEW-9, WIN-3: what a browser does on opening OverWatch, before the app starts (src/web/launch.ts).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ipcFail, type AppState, type IpcResult } from '@shared/ipc'
import { SettingsSchema } from '@shared/models'
import { useAppStore } from '../../src/renderer/src/state/appStore'
import { applyLaunch, type LaunchDeps } from '../../src/web/launch'

function setup(options: { defaultViewId?: string | null; focus?: boolean } = {}) {
  const views = ['a', 'b'].map((id) => ({
    id,
    name: id,
    cols: 1,
    rows: 1,
    cells: [{ col: 0, row: 0 }],
  }))
  const settings = SettingsSchema.parse({
    console: { host: '' },
    views,
    lastViewId: 'a',
    defaultViewId: options.defaultViewId ?? null,
    ui: { launchFullScreen: options.focus ?? false },
  })
  const answer = { ok: true, value: { settings } } as IpcResult<AppState>
  const values = new Map<string, string>()
  return {
    api: {
      getState: vi.fn(() => Promise.resolve(answer)),
      setLastView: vi.fn(() => Promise.resolve(answer)),
    },
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    },
    wait: () => new Promise<void>(() => undefined),
    requestFocusMode: vi.fn(),
  } satisfies LaunchDeps
}

describe('applyLaunch', () => {
  it('asks for focus mode on every load, and shows the default View once per browser session', async () => {
    const t = setup({ defaultViewId: 'b', focus: true })
    await applyLaunch(t)
    await applyLaunch(t)
    expect(t.api.setLastView).toHaveBeenCalledExactlyOnceWith({ viewId: 'b', mode: 'protect' })
    expect(t.requestFocusMode).toHaveBeenCalledTimes(2)
  })

  it('sends nothing without a default, or for the View already showing or gone', async () => {
    for (const defaultViewId of [null, 'a', 'gone']) {
      const t = setup({ defaultViewId })
      await applyLaunch(t)
      expect(t.api.setLastView).not.toHaveBeenCalled()
      expect(t.requestFocusMode).not.toHaveBeenCalled()
    }
  })

  it('never stops the app: a refusal or a throw', async () => {
    const refused = setup({ defaultViewId: 'b' })
    refused.api.getState.mockResolvedValue(ipcFail('network', 'no'))
    await applyLaunch(refused)
    const thrown = setup({ defaultViewId: 'b' })
    thrown.api.setLastView.mockRejectedValue(new Error('no'))
    await applyLaunch(thrown)
  })

  it('keeps focus mode, without the default View, when storage is blocked', async () => {
    const throwing = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => undefined,
    }
    for (const storage of [null, throwing]) {
      const t = setup({ defaultViewId: 'b', focus: true })
      await applyLaunch({ ...t, storage })
      expect(t.requestFocusMode).toHaveBeenCalledTimes(1)
      expect(t.api.setLastView).not.toHaveBeenCalled()
    }
  })

  it('stops waiting for a slow server, and then switches nothing', async () => {
    const t = setup({ defaultViewId: 'b', focus: true })
    let reply: (() => void) | undefined
    const answer = await t.api.getState()
    t.api.getState.mockReturnValue(
      new Promise((resolve) => {
        reply = () => {
          resolve(answer)
        }
      }),
    )
    await applyLaunch({ ...t, wait: () => Promise.resolve() })
    reply?.()
    await new Promise((resolve) => setTimeout(resolve))
    expect(t.api.setLastView).not.toHaveBeenCalled()
    expect(t.requestFocusMode).not.toHaveBeenCalled()
  })

  it('leaves the default View to the next load after a failure, a slow answer or a refusal', async () => {
    const no = ipcFail('network', 'no')
    const t = setup({ defaultViewId: 'b' })
    t.api.getState.mockResolvedValueOnce(no)
    await applyLaunch(t)
    t.api.getState.mockReturnValueOnce(new Promise(() => undefined))
    await applyLaunch({ ...t, wait: () => Promise.resolve() })
    t.api.setLastView.mockResolvedValueOnce(no)
    await applyLaunch(t)
    expect(t.api.setLastView).toHaveBeenCalledTimes(1)
    await applyLaunch(t)
    expect(t.api.setLastView).toHaveBeenCalledTimes(2)
    await applyLaunch(t)
    expect(t.api.setLastView).toHaveBeenCalledTimes(2)
  })

  it('does not come back later in the session when it was not needed at first', async () => {
    const t = setup()
    await applyLaunch(t)
    const later = setup({ defaultViewId: 'b' })
    await applyLaunch({ ...later, storage: t.storage })
    expect(later.api.setLastView).not.toHaveBeenCalled()
  })
})

describe('a default View that is stored only after the app has started', () => {
  const initial = useAppStore.getState()
  afterEach(() => {
    vi.unstubAllGlobals()
    useAppStore.setState(initial, true)
  })

  it('does not move the wall on screen', async () => {
    const t = setup({ defaultViewId: 'b' })
    const answer = await t.api.getState()
    if (!answer.ok) throw new Error('no state')
    let last = 'a'
    const state = (): Promise<IpcResult<AppState>> => {
      const settings = { ...answer.value.settings, lastViewId: last }
      return Promise.resolve({
        ok: true,
        value: { ...answer.value, settings, personalViewIds: [], revisions: { doorLinks: 'd' } },
      })
    }
    t.api.getState.mockImplementation(state)
    let land: (() => void) | undefined
    t.api.setLastView.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        land = resolve
      })
      last = 'b'
      return state()
    })
    vi.stubGlobal('window', { viewProtect: t.api })
    await applyLaunch({ ...t, wait: () => new Promise((resolve) => setTimeout(resolve)) })
    await useAppStore.getState().load()
    land?.()
    await new Promise((resolve) => setTimeout(resolve))
    await useAppStore.getState().refresh()
    expect(last).toBe('b')
    expect(useAppStore.getState().settings?.lastViewId).toBe('a')
  })
})
