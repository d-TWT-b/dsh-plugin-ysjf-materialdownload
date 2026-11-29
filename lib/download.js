/**
 * Purchase-and-transfer pipeline for one collection.
 *
 * Every phase is resumable: progress lives in the download state, each item is
 * committed as soon as it succeeds, and a transient failure is retried before
 * it is recorded. Risk-control challenges stop the run instead of being fought.
 */
import { CART_LIMIT, addItem, getCart, getCollection, getMaterial, money, pickSpec } from './ysjf.js'

export const MATERIALS_URL = 'https://www.ysjf.com/home?location=material'
export const CART_URL = 'https://www.ysjf.com/home?location=cart'
export const PAN_MAIN = 'https://pan.baidu.com/disk/main'

const RISK_RE = /安全验证|拖动下方拼图|请完成验证|操作过于频繁|异常操作|当前环境异常/
const MAX_ATTEMPTS = 3

const sleep = (page, ms) => page.waitForTimeout(ms)

/**
 * Baidu keeps hidden template nodes with the same text off-screen at large
 * negative coordinates; they still report a non-zero box, so "width > 0" is
 * not enough. A real control must sit inside the viewport.
 */
/**
 * Click by visible text through Playwright's own locators. They scroll the
 * element into view and verify it is actionable, so behaviour does not depend
 * on the window size, zoom or the user's resolution — a raw coordinate click
 * does, and that is exactly what broke on a longer folder list.
 */
async function clickVisibleText(page, text, timeoutMs = 15000) {
  await page.getByText(text, { exact: true }).filter({ visible: true }).first().click({ timeout: timeoutMs })
}

const rectOf = (page, text) => page.evaluate((t) => {
  const el = [...document.querySelectorAll('button,div,span,a,label')]
    .filter((e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 0)
    .pop()
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
}, text)

const clickText = (page, text) => page.evaluate((t) => {
  const el = [...document.querySelectorAll('div,button,span,a,label')]
    .filter((e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 0)
    .pop()
  if (!el) return false
  el.click()
  return true
}, text)

const hasLeaf = (page, text) => page.evaluate((t) =>
  [...document.querySelectorAll('*')].some((e) => e.children.length === 0 && (e.textContent || '').trim() === t), text)

const bodyText = (page) => page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | '))

export function newRecord(collection) {
  return {
    folder: collection.name ?? 'YSJF',
    folderReady: false,
    orderIds: [],
    purchased: [],
    links: {},
    transferred: [],
    failed: {},
    updatedAt: new Date().toISOString(),
  }
}

/** Create the destination folder once; later calls reuse it. */
export async function ensurePanFolder(page, folder) {
  await page.goto(PAN_MAIN, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(page, 7000)
  if (await hasLeaf(page, folder)) return true
  try {
    await clickVisibleText(page, '新建文件夹', 10000)
  } catch {
    return false
  }
  await sleep(page, 2000)
  const area = page.locator('textarea.u-textarea__inner').first()
  await area.fill(folder).catch(() => {})
  await page.keyboard.press('Enter')
  await sleep(page, 3000)
  return hasLeaf(page, folder)
}

/** Buy the given materials in one order. Returns the order id when it succeeds. */
export async function purchaseBatch(page, materials, license) {
  const cart = await getCart(page)
  if (cart.length > 0) {
    return { ok: false, reason: `cart not empty (${cart.length} items); clear it before running` }
  }
  const added = []
  for (const material of materials) {
    const detail = await getMaterial(page, material.id)
    const spec = pickSpec(detail, license)
    if (!spec) continue
    const res = await addItem(page, detail.spuId, spec.skuId)
    if (res.status === 200 && res.json?.code === 200) added.push(material)
  }
  if (!added.length) return { ok: false, reason: 'no material could be added to the cart' }

  await page.goto(CART_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(page, 6000)
  await clickText(page, '全选')
  await sleep(page, 2000)
  if (!(await clickText(page, '提交订单'))) return { ok: false, reason: 'cart submit button missing' }
  await sleep(page, 7000)

  const confirm = await bodyText(page)
  if (/实名/.test(confirm) && /无法执行授权/.test(confirm)) {
    return { ok: false, reason: 'real-name verification required; the human must finish it in the visible window', needsHuman: true }
  }
  if (!/订单确认/.test(confirm)) return { ok: false, reason: `unexpected page after submit: ${confirm.slice(0, 120)}` }

  await page.evaluate(() => {
    const box = document.querySelector('input[type=checkbox]')
    if (box && !box.checked) box.click()
  })
  await sleep(page, 1200)
  if (!(await clickText(page, '完成订单'))) return { ok: false, reason: 'complete-order button missing' }
  await sleep(page, 9000)

  const url = page.url()
  const m = /\/order\/(od_[A-Za-z0-9]+)\/success/.exec(url)
  if (!m) return { ok: false, reason: `order did not complete: ${url}` }
  return { ok: true, orderId: m[1], added }
}

/** Collect share links for the named materials from the materials page. */
export async function collectLinks(page, names) {
  await page.goto(MATERIALS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(page, 7000)
  const out = {}
  for (const name of names) {
    // Pick the card's own button by DOM index, then let Playwright click it —
    // no coordinates, so the card layout and window size do not matter.
    const index = await page.evaluate((n) => {
      const visible = (e) => {
        const r = e.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      }
      const leaf = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && (e.textContent || '').trim() === n && visible(e))[0]
      if (!leaf) return -1
      let card = leaf
      for (let i = 0; i < 10 && card.parentElement; i++) {
        card = card.parentElement
        const btn = [...card.querySelectorAll('*')]
          .find((e) => e.children.length === 0 && (e.textContent || '').trim() === '素材下载' && visible(e))
        if (btn) {
          btn.scrollIntoView({ block: 'center' })
          const all = [...document.querySelectorAll('*')]
            .filter((e) => e.children.length === 0 && (e.textContent || '').trim() === '素材下载' && visible(e))
          return all.indexOf(btn)
        }
      }
      return -1
    }, name)
    if (index < 0) { out[name] = { error: 'download button not found' }; continue }

    await page.getByText('素材下载', { exact: true }).filter({ visible: true }).nth(index).click({ timeout: 15000 })
    await sleep(page, 4000)
    const data = await page.evaluate(() => {
      const text = document.body.innerText
      const url = (text.match(/https?:\/\/pan\.baidu\.com\/\S+/) || [null])[0]
      const box = [...document.querySelectorAll('div')]
        .filter((d) => /使用百度网盘下载/.test(d.textContent || '') && /提取密码/.test(d.textContent || ''))
        .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0]
      const code = box ? ((box.innerText.match(/提取密码\s*\n?\s*([A-Za-z0-9]{2,10})/) || [null, null])[1]) : null
      return { url, code }
    })
    out[name] = data.url ? data : { error: 'no share link in dialog' }
    await page.keyboard.press('Escape').catch(() => {})
    await sleep(page, 800)
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
    await sleep(page, 4500)
  }
  return out
}

/** Collect share links through the API the download dialog uses. */
export async function collectLinksViaApi(page, materials, contracts, license, getLink) {
  const byMaterial = new Map()
  for (const contract of contracts) {
    const mid = contract?.material?.id ?? contract?.materialId
    if (!mid || !contract?.id) continue
    if (contract.license && contract.license !== license) continue
    byMaterial.set(mid, contract.id)
  }
  const out = {}
  for (const m of materials) {
    const contractId = byMaterial.get(m.id)
    if (!contractId) continue
    try {
      const url = await getLink(page, contractId)
      if (url) out[m.name] = { url, code: (url.match(/[?&]pwd=([A-Za-z0-9]+)/) || [])[1] ?? null }
    } catch {
      /* fall back to the dialog for this one */
    }
    await page.waitForTimeout(80)
  }
  return out
}

/** Generous defaults for a slow machine or a slow link. */
export const DEFAULT_TIMEOUTS = { pageTimeoutMs: 30000, actionTimeoutMs: 20000 }

/** Poll a page predicate instead of sleeping a fixed time. */
async function waitFor(page, probe, timeoutMs = 15000, intervalMs = 350) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => null)
    if (value) return value
    if (Date.now() >= deadline) return null
    await page.waitForTimeout(intervalMs)
  }
}

/**
 * One transfer attempt. `risk` means stop the whole run.
 *
 * The wait budgets scale with `attempt`, so a machine that simply renders
 * slowly gets a longer second and third try instead of being reported as a
 * failure. A challenge or a dead link still stops at once.
 */
export async function transferOne(page, url, folder, timeouts = DEFAULT_TIMEOUTS, attempt = 1) {
  const t0 = Date.now()
  const pageBudget = timeouts.pageTimeoutMs * attempt
  const actionBudget = timeouts.actionTimeoutMs * attempt

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: pageBudget })
  } catch (error) {
    return { ok: false, slow: true, reason: `page did not load within ${Math.round(pageBudget / 1000)}s: ${error?.message ?? error}` }
  }

  // 1) tick the shared file. Playwright's locator click scrolls the element into
  // view and refuses to click a covered one, so a failure here is real rather
  // than a silent click on the mask.
  try {
    await page.locator('label.u-checkbox').last().click({ timeout: pageBudget })
  } catch (error) {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { ok: false, risk: true, reason: 'verification challenge before transfer' }
    if (/分享的文件已经被取消|链接不存在|已失效/.test(text)) return { ok: false, dead: true, reason: 'share link is gone' }
    return { ok: false, slow: true, reason: `file list did not become clickable: ${String(error.message).split('\n')[0]}` }
  }

  // 2) open the transfer dialog, located as an element rather than a pixel
  try {
    await clickVisibleText(page, '转存到网盘', actionBudget)
  } catch (error) {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { ok: false, risk: true, reason: 'verification challenge before the dialog' }
    return { ok: false, slow: true, reason: `transfer button was not clickable: ${String(error.message).split('\n')[0]}` }
  }

  // The dialog wrapper is `sh-folder-selector-dialog`; the shorter
  // `sh-folder-selector` matches nothing, which is what made the destination
  // lookup fail silently for hours.
  const dialog = page.locator('.sh-folder-selector-dialog').last()
  try {
    await page.getByText('转存到这里', { exact: true }).first().waitFor({ state: 'visible', timeout: actionBudget })
  } catch {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { ok: false, risk: true, reason: 'verification challenge in dialog' }
    return { ok: false, slow: true, reason: 'transfer dialog did not open' }
  }

  // 3) enter the destination folder. Success is judged by the breadcrumb, not by
  // "the dialog is still there": the old coordinate click could land on the mask
  // and close it while looking successful.
  const crumbs = async () => page.locator('.sh-file-selector__nav-item').allInnerTexts().catch(() => [])
  if (!(await crumbs()).some((t) => t.includes(folder))) {
    const rowLocator = dialog.locator('tr.wp-table__body-row').filter({ hasText: folder }).first()

    // The dialog's list is virtualised: with a long list the destination row is
    // absent from the DOM until it is scrolled into view.
    let found = false
    for (let i = 0; i < 15 && !found; i++) {
      if (await rowLocator.count().catch(() => 0)) { found = true; break }
      const box = await dialog.boundingBox().catch(() => null)
      if (!box) break
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.wheel(0, 420)
      await page.waitForTimeout(500)
    }
    if (!found) {
      // Leave evidence: guessing what the dialog looked like has cost hours.
      const diag = await page.evaluate(() => {
        const crumbs = [...document.querySelectorAll('.sh-file-selector__nav-item')].map((e) => (e.innerText || '').trim())
        const rows = [...document.querySelectorAll('.sh-folder-selector tr.wp-table__body-row')]
          .map((tr) => (tr.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40))
          .slice(0, 10)
        const dlg = document.querySelector('.sh-folder-selector')
        return { crumbs, rows, dlgText: dlg ? dlg.innerText.replace(/\s+/g, ' ').slice(0, 220) : null }
      }).catch(() => ({}))
      await page.screenshot({ path: 'failure-dialog.png', fullPage: false }).catch(() => {})
      return {
        ok: false,
        slow: true,
        reason: `destination folder "${folder}" is not listed in the dialog (path: ${(diag.crumbs || []).join(' > ') || '?'}; rows: ${(diag.rows || []).join(' / ') || 'none'})`,
      }
    }

    try {
      await rowLocator.dblclick({ timeout: actionBudget })
    } catch (error) {
      return { ok: false, slow: true, reason: `folder row was not clickable: ${String(error.message).split('\n')[0]}` }
    }
    const entered = await waitFor(page, async () => ((await crumbs()).some((t) => t.includes(folder)) ? true : null), actionBudget, 400)
    if (!entered) {
      const stillOpen = await page.getByText('转存到这里', { exact: true }).first().isVisible().catch(() => false)
      return {
        ok: false,
        slow: true,
        reason: stillOpen
          ? `could not enter folder "${folder}" (breadcrumb unchanged)`
          : 'transfer dialog closed while selecting the folder',
      }
    }
  }

  // 4) save into the folder
  try {
    await dialog.locator('button', { hasText: '转存到这里' }).first().click({ timeout: actionBudget })
  } catch (error) {
    return { ok: false, slow: true, reason: `save button was not clickable: ${String(error.message).split('\n')[0]}` }
  }

  // 5) Baidu's toast names the destination, e.g. 「已转存至 【全部文件-样片日记-南非】」.
  // A bare 「已转存」 is not proof of success: when the folder is not entered the
  // file silently lands in 全部文件 and the run would otherwise report success.
  const toast = await waitFor(page, async () => {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { risk: true, text }
    const named = text.match(/已转存至\s*【([^】]+)】/)
    if (named) return { target: named[1], text }
    if (/转存成功/.test(text)) return { target: null, text }
    return null
  }, actionBudget, 500)

  if (!toast) return { ok: false, slow: true, reason: `no success confirmation within ${Math.round(actionBudget / 1000)}s` }
  if (toast.risk) return { ok: false, risk: true, reason: 'verification challenge after transfer' }
  if (toast.target === null) return { ok: false, reason: 'Baidu reported success without naming a destination' }
  if (!toast.target.includes(folder)) {
    return {
      ok: false,
      wrongTarget: true,
      landedIn: toast.target,
      reason: `landed in 【${toast.target}】 instead of 【${folder}】`,
    }
  }
  return { ok: true, ms: Date.now() - t0, target: toast.target }
}
