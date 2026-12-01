import test from 'node:test'
import assert from 'node:assert/strict'
import { launchWithFallback, isMissingBrowser, BrowserUnavailableError } from '../lib/browser.js'

const missing = (channel) => new Error(`Chromium distribution '${channel}' is not found at /fake/path`)

/** A launcher that pretends only some channels are installed. */
function fakeLauncher(installed) {
  return {
    calls: [],
    async launchPersistentContext(profileDir, options) {
      this.calls.push(options.channel)
      if (!installed.includes(options.channel)) throw missing(options.channel)
      return { fake: true, channel: options.channel }
    },
  }
}

test('uses the first installed channel', async () => {
  const launcher = fakeLauncher(['msedge', 'chrome'])
  const result = await launchWithFallback('/tmp/profile', { launcher })
  assert.equal(result.channel, 'msedge')
  assert.deepEqual(result.tried, [])
  assert.deepEqual(launcher.calls, ['msedge'])
})

test('falls back to chrome when edge is missing', async () => {
  const launcher = fakeLauncher(['chrome'])
  const result = await launchWithFallback('/tmp/profile', { launcher })
  assert.equal(result.channel, 'chrome')
  assert.equal(result.tried.length, 1)
  assert.equal(result.tried[0].channel, 'msedge')
  assert.deepEqual(launcher.calls, ['msedge', 'chrome'])
})

test('reports every channel it tried when none is installed', async () => {
  const launcher = fakeLauncher([])
  await assert.rejects(
    () => launchWithFallback('/tmp/profile', { launcher }),
    (error) => {
      assert.ok(error instanceof BrowserUnavailableError)
      assert.equal(error.tried.length, 2)
      assert.match(error.message, /msedge/)
      assert.match(error.message, /chrome/)
      assert.match(error.message, /Install Microsoft Edge or Google Chrome/)
      return true
    },
  )
})

test('a real launch failure is not hidden by the fallback', async () => {
  const launcher = {
    calls: [],
    async launchPersistentContext(profileDir, options) {
      this.calls.push(options.channel)
      throw new Error('EACCES: permission denied, open profile')
    },
  }
  await assert.rejects(() => launchWithFallback('/tmp/profile', { launcher }), /EACCES/)
  assert.deepEqual(launcher.calls, ['msedge'], 'it must not try the next channel')
})

test('recognises the messages Playwright uses for a missing browser', () => {
  assert.equal(isMissingBrowser(missing('chrome')), true)
  assert.equal(isMissingBrowser(new Error("Executable doesn't exist at /x/y")), true)
  assert.equal(isMissingBrowser(new Error('Please run the following command to download new browsers')), true)
  assert.equal(isMissingBrowser(new Error('EACCES: permission denied')), false)
  assert.equal(isMissingBrowser(new Error('Target page, context or browser has been closed')), false)
})
