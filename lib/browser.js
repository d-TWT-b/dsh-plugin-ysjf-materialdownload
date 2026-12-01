/**
 * Browser selection.
 *
 * The bundle drives a browser the user already has instead of downloading one,
 * so it tries a small ordered list of Chromium-based channels. Edge ships with
 * Windows, which covers most installs; Chrome is the fallback for machines
 * that do not have it.
 *
 * Firefox is deliberately unsupported: Playwright drives its own Firefox
 * build, not a system Firefox, and shipping one would mean downloading a
 * browser — against the whole point of reusing what is installed.
 */
import { chromium } from 'playwright-core'

export const DEFAULT_CHANNELS = ['msedge', 'chrome']

const VIEWPORT = { width: 1440, height: 950 }

/** Missing-installation errors are the only ones worth falling back on. */
export function isMissingBrowser(error) {
  const message = String(error?.message ?? error)
  return /is not found|Executable doesn't exist|Please run the following command|not installed|ENOENT/i.test(message)
}

export class BrowserUnavailableError extends Error {
  constructor(tried) {
    const detail = tried.map((t) => `${t.channel}: ${t.reason}`).join('; ')
    super(
      `No usable browser found (${detail}). Install Microsoft Edge or Google Chrome, `
      + 'or pass a different channel list.',
    )
    this.name = 'BrowserUnavailableError'
    this.tried = tried
  }
}

/**
 * Launch the first channel that actually works.
 *
 * @param {string} profileDir
 * @param {object} options
 * @param {boolean} [options.headless]
 * @param {string[]} [options.channels]
 * @param {object} [options.launcher] injection point for tests
 */
export async function launchWithFallback(profileDir, options = {}) {
  const { headless = true, channels = DEFAULT_CHANNELS, launcher = chromium } = options
  const tried = []

  for (const channel of channels) {
    try {
      const context = await launcher.launchPersistentContext(profileDir, {
        channel,
        headless,
        viewport: VIEWPORT,
        locale: 'zh-CN',
      })
      return { context, channel, tried }
    } catch (error) {
      if (!isMissingBrowser(error)) throw error
      tried.push({ channel, reason: String(error.message).split('\n')[0].slice(0, 120) })
    }
  }

  throw new BrowserUnavailableError(tried)
}
