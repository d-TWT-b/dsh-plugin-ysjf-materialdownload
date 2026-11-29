/**
 * YSJF (影视飓风) stock-footage cart logic.
 *
 * The site is an SPA behind a cookie session, so plain HTTP is not enough: we
 * open a persistent Edge profile (already signed in) and issue the site's own
 * API calls from inside the page, where the session cookies apply.
 */
// playwright-core, not playwright: we drive the Edge already installed on the
// machine, so the package must not pull a downloadable browser behind it.
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const API = 'https://api.ysjf.com'
export const CART_LIMIT = 100

export const LICENSES = [
  { id: 'personal_learning', label: '个人学习' },
  { id: 'personal_commercial', label: '个人商用' },
  { id: 'enterprise_commercial', label: '企业商用' },
]

export const LICENSE_IDS = LICENSES.map((l) => l.id)

export function licenseLabel(id) {
  return LICENSES.find((l) => l.id === id)?.label ?? id
}

/** Accept a collection URL (or a bare collection id) and return the id. */
export function parseCollectionId(input) {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('empty url')
  // Collection ids come in both flavours: c-000317771171742748672 and c_ABjJSJqwEBpc.
  const idOnly = /^c[-_][0-9A-Za-z]+$/.exec(text)
  if (idOnly) return idOnly[0]
  const m = /\/collection\/(c[-_][0-9A-Za-z]+)/.exec(text)
  if (m) return m[1]
  throw new Error(`not a collection url: ${text}`)
}

/**
 * Progress file for the pipeline. Deliberately independent of the ambient
 * environment: the agent tool runs inside DSH (no DSH_PROFILE_DIR) while a
 * standalone runner runs from a shell (which does have it), and the two must
 * see the same progress instead of drifting into two separate files.
 */
export function stateFile() {
  const explicit = process.env.YSJF_STATE_FILE
  if (explicit) return explicit
  return path.join(os.homedir(), '.dsh', 'ysjf-cart-state.json')
}

export function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { version: 1, collections: {} }
  }
}

export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8')
}

/** Open the persistent profile, creating it on first use. */
export async function openContext({ profileDir, headless = true }) {
  if (!profileDir) throw new Error('profileDir is not configured')
  fs.mkdirSync(profileDir, { recursive: true })
  return chromium.launchPersistentContext(profileDir, {
    channel: 'msedge',
    headless,
    viewport: { width: 1440, height: 950 },
    locale: 'zh-CN',
  })
}

/** Session entry point. Always close the browser, even when a call throws. */
export async function withPage(options, fn) {
  const ctx = await openContext(options)
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage())
    await page.goto(options.startUrl ?? 'https://www.ysjf.com/index', { waitUntil: 'domcontentloaded', timeout: 60000 })
    await page.waitForTimeout(options.startUrl === undefined ? 1500 : 3000)
    return await fn(page)
  } finally {
    await ctx.close().catch(() => {})
  }
}

export const LOGIN_URL = 'https://security.ysjf.com/login'

/**
 * Fill the account site's password form and submit it. The slider captcha, if
 * the site raises one, is left to the human: the window stays open.
 */
export async function submitPasswordLogin(page, phone, password) {
  await page.fill('input[type="tel"]', phone)
  await page.fill('input[type="password"]', password)
  return page.evaluate(() => {
    const candidates = [...document.querySelectorAll('div,button,span,a')]
      .filter((e) => (e.textContent || '').trim() === '登录')
      .filter((e) => e.getBoundingClientRect().width > 0)
    const target = candidates[candidates.length - 1]
    if (!target) return false
    target.click()
    return true
  })
}

/** Poll until the page session can see a signed-in account, or the deadline passes. */
export async function waitForLogin(page, timeoutMs, intervalMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const user = await currentUser(page)
    if (user) return user
    if (Date.now() >= deadline) return null
    await page.waitForTimeout(intervalMs)
  }
}

/** One API call executed inside the page, so the session cookie applies. */
function call(page, apiPath, { method = 'GET', body } = {}) {
  return page.evaluate(
    async ({ API, apiPath, method, body }) => {
      const res = await fetch(API + apiPath, {
        method,
        credentials: 'include',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      let json = null
      try {
        json = await res.json()
      } catch {
        /* non-JSON error body */
      }
      return { status: res.status, json }
    },
    { API, apiPath, method, body },
  )
}

export async function currentUser(page) {
  const r = await call(page, '/auth/account/v2/users/action/get_simple_info', { method: 'POST', body: {} })
  if (r.json?.code === 200) return r.json.data ?? {}
  return null
}

export async function getCollection(page, collectionId) {
  const r = await call(page, `/mediastorm/resource/v2/collections/${collectionId}`)
  if (r.json?.code !== 200) throw new Error(`collection fetch failed: HTTP ${r.status} code ${r.json?.code} ${r.json?.msg ?? ''}`)
  return r.json.data
}

export async function getMaterial(page, materialId) {
  const r = await call(page, `/mediastorm/resource/v2/materials/${materialId}`)
  if (r.json?.code !== 200) throw new Error(`material ${materialId} fetch failed: HTTP ${r.status}`)
  return r.json.data
}

export async function getCart(page) {  const r = await call(page, '/transaction/shopping_cart/v2/items')
  if (r.json?.code !== 200) throw new Error(`cart fetch failed: HTTP ${r.status} code ${r.json?.code}`)
  return Array.isArray(r.json.data) ? r.json.data : []
}

/**
 * Contracts the account already owns ("我的素材"). Each entry carries the
 * material id and the license it was bought under, which is what lets a
 * purchase skip materials the account already has.
 */
export async function getOwnedContracts(page) {
  const r = await call(page, '/mediastorm/commerce/v2/contracts')
  if (r.json?.code !== 200) throw new Error(`owned materials fetch failed: HTTP ${r.status} code ${r.json?.code}`)
  const data = r.json.data
  if (Array.isArray(data)) return data
  return data?.items ?? data?.list ?? data?.records ?? []
}

/**
 * The share link behind one contract, straight from the API the download
 * dialog calls. About 200 ms per material, so a whole collection is cheap.
 */
export async function getDownloadLink(page, contractId) {
  const r = await call(page, `/mediastorm/commerce/v3/contracts/${contractId}/action/download_material`, {
    method: 'POST',
    body: {},
  })
  const list = r.json?.data
  const hit = Array.isArray(list) ? list.find((entry) => typeof entry?.url === 'string') : null
  return hit?.url ?? null
}

/** Material ids already owned under one license. */export function ownedIdsFor(contracts, license) {
  const ids = new Set()
  for (const c of contracts) {
    const id = c?.material?.id ?? c?.materialId
    if (id && (!c.license || c.license === license)) ids.add(id)
  }
  return ids
}

export async function addItem(page, spuId, skuId) {
  return call(page, '/transaction/shopping_cart/v2/items', {
    method: 'POST',
    body: { spuId, skuId, count: 1 },
  })
}

/** spu-<digits> and m-<digits> share the numeric part. */
export function materialIdOf(spuId) {
  return typeof spuId === 'string' ? spuId.replace(/^spu-/, 'm-') : undefined
}

export function pickSpec(material, license) {
  return (material.specifications || []).find((s) => s.license === license)
}

export function money(amount) {
  const n = Number(amount?.amount ?? amount ?? 0)
  return Number.isFinite(n) ? n : 0
}
