// A real OverWatch Server for the tests: real certificates, HTTPS and WebSockets on a free port, and
// the real core on a temp folder. Only go2rtc is a stand-in, and nothing reaches a network.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import type { IpcResult } from '@shared/ipc'
import type { DeviceRole } from '@shared/server'
import { wireParse, wireStringify } from '@shared/wire'
import { createCore, type Core } from '../../src/core/core'
import { createCalls } from '../../src/server/calls'
import { openCertificates } from '../../src/server/certificates'
import { openDeviceStore, type DeviceRecord } from '../../src/server/devices'
import { createHttpServer, SESSION_COOKIE } from '../../src/server/httpServer'
import { createKeyCrypto } from '../../src/server/keyCrypto'
import type { ServerLog } from '../../src/server/log'
import { createPairing } from '../../src/server/pairing'
import { loadStaticFiles } from '../../src/server/staticFiles'

export const HOST = 'overwatch.test'
export const TEST_KEY = 'a-test-key-of-more-than-32-characters'

export type Gateway = NonNullable<ReturnType<Core['go2rtc']>>

export interface Reply {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly text: string
  readonly json: IpcResult<unknown>
}

export interface Paired {
  readonly device: DeviceRecord
  readonly cookie: string
}

export function testLog(): ServerLog & { readonly lines: string[] } {
  const lines: string[] = []
  const add = (line: string): void => {
    lines.push(line)
  }
  return { lines, info: add, warn: add, error: add }
}

export async function startHarness(options: { gateway?: () => Gateway | null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ow-server-'))
  const dataDir = join(dir, 'data')
  const webDir = join(dir, 'web')
  await mkdir(join(webDir, 'assets'), { recursive: true })
  await writeFile(join(webDir, 'index.html'), '<!doctype html><title>OverWatch</title>')
  await writeFile(join(webDir, 'assets/app-abc123.js'), 'export {}')
  await writeFile(join(dir, 'outside.txt'), 'NOT-FOR-THE-WEB')

  const clock = { offset: 0 }
  const now = (): number => Date.now() + clock.offset
  const elapsed = (): number => performance.now() + clock.offset
  const log = testLog()
  const crypto = createKeyCrypto(TEST_KEY)
  const core = createCore({
    dataDir,
    logsDir: join(dataDir, 'logs'),
    prepareCrypto: () => ({ crypto, keystorePlainText: false }),
    emit: () => undefined,
    go2rtcBinary: () => '/nonexistent/go2rtc',
    onStreamRuntime: () => undefined,
    storeDefaultViews: false,
  })
  await core.start()
  const certificates = await openCertificates({ dataDir, hosts: [HOST], crypto, log })
  const devices = await openDeviceStore({ dataDir, log, now, elapsed })
  const pairing = createPairing({ dataDir, log, now, elapsed })
  const server = createHttpServer({
    core: {
      connection: () => core.connection(),
      go2rtc: () => (options.gateway === undefined ? core.go2rtc() : options.gateway()),
      streamRuntime: () => core.streamRuntime(),
    },
    calls: createCalls({ core, devices, appVersion: '0.0.0-test', log }),
    devices,
    pairing,
    certificates,
    files: await loadStaticFiles(webDir),
    hosts: [HOST],
    publicUrl: `https://${HOST}`,
    log,
  })
  const port = await server.listen(0)
  const authority = `${HOST}:${String(port)}`
  const origin = `https://${authority}`
  const ca = toPem(certificates.authority().der)
  const sockets: WebSocket[] = []

  function send(
    method: string,
    path: string,
    headers: Record<string, string | undefined>,
    body?: string | Buffer,
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const all: Record<string, string | undefined> = { Host: authority, ...headers }
      const given = Object.entries(all).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      )
      const req = request(
        {
          host: '127.0.0.1',
          port,
          servername: HOST,
          ca,
          method,
          path,
          agent: false,
          headers: Object.fromEntries(given),
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text,
              get json() {
                return wireParse(text) as IpcResult<unknown>
              },
            })
          })
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }

  return {
    dir,
    dataDir,
    core,
    clock,
    log,
    devices,
    pairing,
    server,
    certificates,
    port,
    origin,
    authority,
    ca,
    send,
    get: (path: string, headers: Record<string, string | undefined> = {}) =>
      send('GET', path, headers),
    /** `undefined` for a header leaves it out. */
    post: (
      path: string,
      body: unknown,
      cookie?: string,
      headers: Record<string, string | undefined> = {},
    ) =>
      send(
        'POST',
        path,
        { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, ...headers },
        wireStringify(body),
      ),
    async pair(role: DeviceRole, name: string = role): Promise<Paired> {
      const { device, token } = await devices.add({ name, role })
      return { device, cookie: `${SESSION_COOKIE}=${token}` }
    },
    /** A WebSocket as a browser opens it, with everything it received and how it ended. */
    open(path: string, cookie?: string, headers: Record<string, string> = {}) {
      const socket = new WebSocket(`wss://${authority}${path}`, {
        ca,
        lookup: (_host, lookupOptions, done) => {
          if (typeof lookupOptions === 'object' && lookupOptions.all === true) {
            done(null, [{ address: '127.0.0.1', family: 4 }])
          } else done(null, '127.0.0.1', 4)
        },
        headers: {
          Origin: origin,
          ...(cookie === undefined ? {} : { Cookie: cookie }),
          ...headers,
        },
      })
      sockets.push(socket)
      const received: string[] = []
      socket.on('message', (data: Buffer) => received.push(data.toString('utf8')))
      const refused = new Promise<number>((resolve) => {
        socket.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0)
          socket.terminate()
        })
      })
      socket.on('error', () => undefined)
      const closed = new Promise<number>((resolve) => {
        socket.on('close', resolve)
      })
      const opened = new Promise<void>((resolve) => {
        socket.on('open', resolve)
      })
      return { socket, received, refused, closed, opened }
    },
    async stop() {
      for (const socket of sockets) socket.terminate()
      core.shutdown()
      await server.close()
      await devices.settled()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export type Harness = Awaited<ReturnType<typeof startHarness>>

export function toPem(der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}
