/**
 * The purchase → link → transfer pipeline, independent of who drives it.
 *
 * Both the agent tool (`ysjf_download`) and the standalone runner script call
 * this, so the two paths cannot drift apart. It can process a bounded number
 * of transfers per call and leaves all progress in the caller-owned state.
 */
import {
  collectLinks,
  collectLinksViaApi,
  ensurePanFolder,
  newRecord,
  purchaseBatch,
  transferOne,
} from './download.js'
import { CART_LIMIT, getDownloadLink, getOwnedContracts, ownedIdsFor } from './ysjf.js'

const MAX_ATTEMPTS = 3

/**
 * @param {object} page
 * @param {object} options
 * @param {{id:string,name?:string,materials:Array}} options.collection
 * @param {string} options.license
 * @param {object} options.state        whole state document, mutated in place
 * @param {() => void} options.save
 * @param {string} [options.folderName]
 * @param {number} [options.maxTransfers] stop after this many successful transfers
 * @param {number} [options.perRound]     transfers attempted per inner round
 * @param {object} [options.timeouts]
 * @param {(event: object) => void} [options.onProgress]
 */
export async function runPipeline(page, options) {
  const {
    collection,
    license,
    state,
    save,
    folderName,
    maxTransfers = 20,
    perRound = 20,
    timeouts,
    onProgress,
  } = options

  const emit = (event) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(event)
      } catch {
        /* a reporting failure must not stop the run */
      }
    }
  }

  const materials = collection.materials ?? []
  state.downloads = state.downloads ?? {}
  const record = state.downloads[collection.id] ?? newRecord(collection)
  if (folderName) record.folder = folderName
  state.downloads[collection.id] = record

  const purchased = new Set(record.purchased)
  const transferred = new Set(record.transferred)
  const log = []
  const errors = []

  // Adopt what the account already owns, so nothing is bought twice.
  try {
    const owned = ownedIdsFor(await getOwnedContracts(page), license)
    let adopted = 0
    for (const m of materials) {
      if (owned.has(m.id) && !purchased.has(m.id)) {
        purchased.add(m.id)
        adopted += 1
      }
    }
    if (adopted) {
      record.purchased = [...purchased]
      log.push(`已拥有 ${adopted} 条，跳过购买`)
      save()
    }
  } catch (error) {
    log.push(`已购列表读取失败，按未购买处理`)
  }

  let riskStop = false
  let consecutiveFailures = 0
  let stopReason = null
  let transferredThisRun = 0
  let rounds = 0

  while (transferredThisRun < maxTransfers && !riskStop) {
    rounds += 1
    const before = transferred.size

    // 1) buy what is still unbought, one cart-load per round
    const unbought = materials.filter((m) => !purchased.has(m.id))
    if (unbought.length) {
      const batch = unbought.slice(0, CART_LIMIT)
      const order = await purchaseBatch(page, batch, license)
      if (!order.ok) {
        save()
        return {
          ok: false,
          stage: 'purchase',
          reason: order.reason,
          needsHuman: order.needsHuman === true,
          record,
          purchased,
          transferred,
          total: materials.length,
          remaining: materials.length - transferred.size,
          log,
          errors,
          riskStop: false,
        }
      }
      for (const m of order.added) purchased.add(m.id)
      record.purchased = [...purchased]
      record.orderIds.push(order.orderId)
      log.push(`下单 ${order.added.length} 条`)
      emit({ stage: 'purchase', count: order.added.length, orderId: order.orderId })
      save()
    }

    // 2) collect the share link of every purchased material still missing one
    const needLinks = materials.filter(
      (m) => purchased.has(m.id) && !transferred.has(m.id) && !record.links[m.id],
    )
    if (needLinks.length) {
      const contracts = await getOwnedContracts(page).catch(() => [])
      const viaApi = await collectLinksViaApi(page, needLinks, contracts, license, getDownloadLink)
      const missing = needLinks.filter((m) => !viaApi[m.name])
      const viaUi = missing.length
        ? await collectLinks(page, missing.slice(0, Math.max(perRound, 5)).map((m) => m.name))
        : {}
      let got = 0
      for (const m of needLinks) {
        const hit = viaApi[m.name] ?? viaUi[m.name]
        if (hit?.url) {
          record.links[m.id] = { name: m.name, url: hit.url, code: hit.code ?? null }
          got += 1
        } else {
          record.failed[m.id] = { name: m.name, error: hit?.error ?? 'no link', attempts: 0 }
        }
      }
      log.push(`取到 ${got} 个下载链接`)
      emit({ stage: 'links', count: got })
      save()
    }

    // 3) transfer, retrying transient failures with growing wait budgets
    const budget = maxTransfers - transferredThisRun
    const queue = materials
      .filter(
        (m) =>
          record.links[m.id] &&
          !transferred.has(m.id) &&
          // an item that already burned its attempts this run is not retried
          // again in the next round; otherwise one bad item costs 10 minutes
          !((record.failed[m.id]?.attempts ?? 0) >= MAX_ATTEMPTS),
      )
      .slice(0, Math.min(perRound, budget))

    if (!queue.length) break

    if (!record.folderReady) {
      record.folderReady = await ensurePanFolder(page, record.folder)
      save()
      if (!record.folderReady) {
        return {
          ok: false,
          stage: 'folder',
          reason: `百度网盘里建不了文件夹「${record.folder}」`,
          record,
          purchased,
          transferred,
          total: materials.length,
          remaining: materials.length - transferred.size,
          log,
          errors,
          riskStop: false,
        }
      }
    }

    for (const m of queue) {
      const link = record.links[m.id]
      let last = null
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const res = await transferOne(page, link.url, record.folder, timeouts, attempt)
        last = res
        if (res.ok) {
          transferred.add(m.id)
          record.transferred = [...transferred]
          delete record.failed[m.id]
          transferredThisRun += 1
          consecutiveFailures = 0
          emit({ stage: 'transfer', name: m.name, ok: true, ms: res.ms })
          save()
          break
        }
        if (res.risk) {
          riskStop = true
          break
        }
        if (res.dead) {
          record.failed[m.id] = { name: m.name, error: res.reason, attempts: attempt, permanent: true }
          emit({ stage: 'transfer', name: m.name, ok: false, reason: res.reason })
          break
        }
        await page.waitForTimeout(2000)
      }
      if (riskStop) break
      if (!transferred.has(m.id) && !record.failed[m.id]?.permanent) {
        const prev = record.failed[m.id]?.attempts ?? 0
        record.failed[m.id] = {
          name: m.name,
          error: last?.reason ?? 'unknown',
          slow: last?.slow === true,
          attempts: prev + MAX_ATTEMPTS,
          // A transfer that landed in the wrong place is not worth retrying;
          // it needs moving, and the location is kept so a cleanup can find it.
          ...last?.wrongTarget
            ? { permanent: true, wrongTarget: true, landedIn: last.landedIn }
            : {},
        }
        errors.push(m.name)
        consecutiveFailures += 1
        emit({ stage: 'transfer', name: m.name, ok: false, reason: last?.reason })
        save()
        if (consecutiveFailures >= 3) {
          stopReason = '连续 3 条转存失败，疑似风控或页面结构变化，已停止'
          break
        }
      }
      if (transferredThisRun >= maxTransfers) break
    }

    if (stopReason) break

    const after = transferred.size
    if (after === before) break // no progress: stop instead of spinning
    if (rounds > 40) break
  }

  save()
  return {
    ok: !riskStop,
    stage: 'done',
    record,
    purchased,
    transferred,
    total: materials.length,
    remaining: materials.length - transferred.size,
    log,
    errors,
    riskStop,
    stopReason,
    rounds,
    transferredThisRun,
  }
}
