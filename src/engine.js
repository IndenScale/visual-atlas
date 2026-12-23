import { access, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename } from 'node:path'

// Resolve exactly the shell bundled with the pinned Playwright dependency. The
// registry is version-specific. If it changes, refuse to select another browser.
export async function resolveShell() {
  const { registry } = await import('playwright-core/lib/coreBundle')
  const shell = registry?.registry?.findExecutable('chromium-headless-shell')
  const path = shell?.executablePath()
  const expected = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  try {
    if (!path || !shell.browserVersion || basename(await realpath(path)) !== expected)
      throw Error('Unexpected engine')
    await access(path, constants.X_OK)
  } catch (cause) {
    throw Error('Visual Atlas requires Google Chrome Headless Shell. Run bun run install:engine in the framework repository.', { cause })
  }
  return { path, revision: shell.revision, browserVersion: shell.browserVersion }
}
