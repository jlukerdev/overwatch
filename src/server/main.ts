// The OverWatch Server's commands:
//
//   node index.js               run the server
//   node index.js setup-code    print a code that pairs a new Editor, for a server that is running
//   node index.js healthcheck   exit 0 if the server answers, 1 if not
//
// This file owns the process: arguments, environment, terminal, signals and exit codes.
import { createAppLogger, teeConsole } from '../core/logger'
import { createApp, logsDirOf, setupCodeText } from './app'
import { parseServerEnv } from './env'
import { isHealthy } from './healthcheck'
import { createKeyCrypto, readKeyFile } from './keyCrypto'
import { errorText, type ServerLog } from './log'
import { writeSetupCode } from './pairing'
import { StartupError } from './startupError'

const consoleLog: ServerLog = {
  info: (line) => {
    console.info(line)
  },
  warn: (line) => {
    console.warn(line)
  },
  error: (line) => {
    console.error(line)
  },
}

/** Past the app log on purpose: a setup code must not be kept in a file. */
const print = (text: string): void => {
  process.stdout.write(text)
}

async function serve(bundleDir: string): Promise<void> {
  const env = parseServerEnv(process.env, bundleDir)
  const keyText = await readKeyFile(env.keyFile)
  const app = createApp({
    env,
    crypto: createKeyCrypto(keyText),
    appVersion: __APP_VERSION__,
    log: consoleLog,
    print,
  })

  const rawError = console.error.bind(console)
  const appLog = createAppLogger({
    dir: logsDirOf(env.dataDir),
    secrets: () => [keyText, ...app.core.logSecrets()],
    reportError: rawError,
  })
  teeConsole(console, appLog)
  // Monitor only: Node still ends the process, and the container starts it again.
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    console.error(`[process] ${origin}:`, err)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('[process] unhandled promise rejection:', reason)
  })

  let stopping = false
  const stop = (signal: string): void => {
    if (stopping) process.exit(1)
    stopping = true
    console.info(`[app] stopping (${signal})`)
    void app.stop().then(() => {
      console.info('[app] stopped')
      appLog.close()
      process.exit(0)
    })
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      stop(signal)
    })
  }

  console.info(
    `[app] OverWatch Server ${__APP_VERSION__} starting: ${process.platform}/${process.arch}, ` +
      `Node ${process.versions.node}`,
  )
  try {
    await app.start()
  } catch (err) {
    if (stopping as boolean) return
    // The core may be up already; its log lines must not follow the reason.
    await app.stop()
    throw err
  }
}

export async function main(args: readonly string[], bundleDir: string): Promise<void> {
  try {
    const [command, ...rest] = args
    if (rest.length > 0) throw new StartupError('Usage: node index.js [setup-code | healthcheck]')
    switch (command) {
      case undefined:
        await serve(bundleDir)
        return
      case 'setup-code': {
        const env = parseServerEnv(process.env, bundleDir)
        const { code } = await writeSetupCode(env.dataDir)
        print(setupCodeText(code, env))
        return
      }
      case 'healthcheck':
        process.exitCode = (await isHealthy(parseServerEnv(process.env, bundleDir))) ? 0 : 1
        return
      default:
        throw new StartupError(
          `Unknown command ${JSON.stringify(command)}. ` +
            'Usage: node index.js [setup-code | healthcheck]',
        )
    }
  } catch (err) {
    const text = err instanceof StartupError ? err.message : `Could not start: ${errorText(err)}`
    console.error(`OverWatch Server: ${text}`)
    // Not `exitCode`: a half-started server may have timers that keep the process alive.
    process.exit(1)
  }
}
