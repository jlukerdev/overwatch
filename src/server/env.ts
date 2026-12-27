// The server's configuration: environment variables only, checked once at start, so a mistake is one
// clear line in the container's log instead of a failure later.
import { join, resolve } from 'node:path'
import { normalizeHost } from './hosts'
import { StartupError } from './startupError'

export interface ServerEnv {
  readonly dataDir: string
  readonly keyFile: string
  /** Normalized, without duplicates, never empty. The first is the main one. */
  readonly hosts: readonly [string, ...string[]]
  readonly port: number
  /** The port devices use, which Docker maps to `port`. Only for texts that name the address. */
  readonly publicPort: number
  readonly webDir: string
  readonly go2rtc: string
}

export type EnvVars = Readonly<Record<string, string | undefined>>

/** An empty value counts as not set: compose passes `X: ${X:-}` as an empty string. */
function read(env: EnvVars, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === '' ? undefined : value
}

function readHosts(env: EnvVars): readonly [string, ...string[]] {
  const hosts = new Set<string>()
  for (const entry of (read(env, 'OVERWATCH_HOSTS') ?? '').split(',')) {
    if (entry.trim() === '') continue
    const host = normalizeHost(entry)
    if (host === null) {
      throw new StartupError(
        `OVERWATCH_HOSTS: ${JSON.stringify(entry.trim())} is not a host name or an IP address. ` +
          'Leave out https:// and the port.',
      )
    }
    hosts.add(host)
  }
  const [main, ...others] = hosts
  if (main === undefined) {
    throw new StartupError(
      'OVERWATCH_HOSTS is not set. Set it to the name or IP address that devices will open, ' +
        'for example "overwatch.lan,192.168.1.20".',
    )
  }
  return [main, ...others]
}

function readPort(env: EnvVars, name: string, fallback: string): number {
  const raw = read(env, name) ?? fallback
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0
  if (port < 1 || port > 65535) {
    throw new StartupError(`${name}: ${JSON.stringify(raw)} is not a port number from 1 to 65535.`)
  }
  return port
}

/** `bundleDir` is the folder of the running file: `/app/server`, next to `/app/web` and `/app/bin`. */
export function parseServerEnv(env: EnvVars, bundleDir: string): ServerEnv {
  return {
    dataDir: resolve(read(env, 'OVERWATCH_DATA_DIR') ?? '/data'),
    keyFile: resolve(read(env, 'OVERWATCH_KEY_FILE') ?? '/run/secrets/overwatch_key'),
    hosts: readHosts(env),
    port: readPort(env, 'OVERWATCH_PORT', '8443'),
    publicPort: readPort(env, 'OVERWATCH_PUBLIC_PORT', '443'),
    webDir: resolve(read(env, 'OVERWATCH_WEB_DIR') ?? join(bundleDir, '../web')),
    go2rtc: resolve(read(env, 'OVERWATCH_GO2RTC') ?? join(bundleDir, '../bin/go2rtc')),
  }
}
