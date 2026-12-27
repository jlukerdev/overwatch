// `node index.js healthcheck`, for the container: is the server answering on its own port? It checks
// the certificate like any client, against the authority in the data folder.
import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { caCertificatePath } from './certificates'
import type { ServerEnv } from './env'

const TIMEOUT_MS = 4_000

export async function isHealthy(
  env: Pick<ServerEnv, 'dataDir' | 'hosts' | 'port'>,
): Promise<boolean> {
  try {
    const ca = await readFile(caCertificatePath(env.dataDir))
    return await new Promise<boolean>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: env.port,
          path: '/healthz',
          ca,
          // The certificate is for the configured names, not for loopback.
          checkServerIdentity: (_host, cert) => checkServerIdentity(env.hosts[0], cert),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        (res) => {
          res.resume()
          resolve(res.statusCode === 200)
        },
      )
      req.on('error', reject)
      req.end()
    })
  } catch {
    return false
  }
}
