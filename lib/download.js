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
  const nf = await rectOf(page, '新建文件夹')
  if (!nf) return false
  await page.mouse.click(nf.x, nf.y)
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
    const rect = await page.evaluate((n) => {
      const leaves = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && (e.textContent || '').trim() === n)
      if (!leaves.length) return null
      let card = leaves[0]
      for (let i = 0; i < 10 && card.parentElement; i++) {
        card = card.parentElement
        const btn = [...card.querySelectorAll('*')]
          .find((e) => e.children.length === 0 && (e.textContent || '').trim() === '素材下载')
        if (btn) {
          btn.scrollIntoView({ block: 'center' })
          const r = btn.getBoundingClientRect()
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
        }
      }
      return null
    }, name)
    if (!rect) { out[name] = { error: 'download button not found' }; continue }

    await page.mouse.click(rect.x, rect.y)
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

  // 1) the file checkbox appearing means the share page is ready
  const labels = await waitFor(page, () => page.evaluate(() => {
    const boxes = [...document.querySelectorAll('label.u-checkbox')]
      .filter((l) => l.getBoundingClientRect().width > 0)
    if (boxes.length < 2) return null
    return boxes.map((l) => {
      const r = l.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })
  }), pageBudget)
  if (!labels) {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { ok: false, risk: true, reason: 'verification challenge before transfer' }
    if (/分享的文件已经被取消|链接不存在|已失效/.test(text)) return { ok: false, dead: true, reason: 'share link is gone' }
    return { ok: false, slow: true, reason: `file list did not render within ${Math.round(pageBudget / 1000)}s (slow page, or Baidu not signed in)` }
  }

  await page.mouse.click(labels[labels.length - 1].x, labels[labels.length - 1].y)

  // 2) open the transfer dialog
  const tb = await waitFor(page, () => rectOf(page, '转存到网盘'), actionBudget)
  if (!tb) return { ok: false, slow: true, reason: 'transfer button did not appear in time' }
  await page.mouse.click(tb.x, tb.y)

  // 3) wait for the destination folder inside the dialog
  const row = await waitFor(page, () => page.evaluate((f) => {
    const els = [...document.querySelectorAll('*')]
      .filter((e) => e.children.length === 0 && (e.textContent || '').trim() === f)
      .filter((e) => e.getBoundingClientRect().width > 0)
    if (!els.length) return null
    const r = els[els.length - 1].getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  }, folder), actionBudget)
  if (!row) {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { ok: false, risk: true, reason: 'verification challenge in dialog' }
    return { ok: false, slow: true, reason: `destination folder "${folder}" not found in the dialog in time` }
  }

  await page.mouse.dblclick(row.x, row.y)

  // 4) save into the folder
  const save = await waitFor(page, () => rectOf(page, '转存到这里'), actionBudget)
  if (!save) return { ok: false, slow: true, reason: 'save button did not appear in time' }
  await page.mouse.click(save.x, save.y)

  // 5) success shows a toast; poll instead of waiting the worst case
  const after = await waitFor(page, async () => {
    const text = await bodyText(page)
    if (RISK_RE.test(text)) return { risk: true, text }
    if (/转存成功|已转存/.test(text)) return { ok: true, text }
    return null
  }, actionBudget, 500)

  if (!after) return { ok: false, slow: true, reason: `no success confirmation within ${Math.round(actionBudget / 1000)}s` }
  if (after.risk) return { ok: false, risk: true, reason: 'verification challenge after transfer' }
  return { ok: true, ms: Date.now() - t0 }
}
