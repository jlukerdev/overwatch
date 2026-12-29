// Refuses a config.json written by a newer version. The core would move it aside and start with
// defaults, so that a desktop window still opens; on a server that would look like every View and the
// console were lost, with only a log line to say why.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { migrateConfig } from '../core/config/migrations'
import { CONFIG_FILE_NAME } from '../core/config/store'
import { StartupError } from './startupError'

/** Run before anything writes to the data folder. A missing or damaged file is left to the core. */
export async function assertConfigNotNewer(dataDir: string): Promise<void> {
  const path = join(dataDir, CONFIG_FILE_NAME)
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return
  }
  const result = migrateConfig(raw)
  if (!result.ok && result.reason === 'newer-version') {
    throw new StartupError(
      `${path} was written by a newer OverWatch Server, so this version did not start and changed ` +
        'nothing. Run that version, or a newer one, or restore a backup made with this one.',
    )
  }
}
