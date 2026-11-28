/**
 * Host half of the YSJF cart bundle: two agent tools.
 *
 * `ysjf_collection` reports what a collection holds and how much of it is
 * already in the cart; `ysjf_fill_cart` adds the pending materials at one
 * license and stops when the cart hits its 100-item limit, so a later call
 * continues after the human clears the cart.
 */
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  CART_LIMIT,
  LICENSE_IDS,
  LICENSES,
  LOGIN_URL,
  addItem,
  currentUser,
  getCart,
  getCollection,
  getMaterial,
  getDownloadLink,
  getOwnedContracts,
  licenseLabel,
  loadState,
  materialIdOf,
  money,
  ownedIdsFor,
  parseCollectionId,
  pickSpec,
  saveState,
  stateFile,
  submitPasswordLogin,
  waitForLogin,
  withPage,
} from './lib/ysjf.js'
import {
  collectLinks,
  collectLinksViaApi,
  ensurePanFolder,
  newRecord,
  purchaseBatch,
  transferOne,
} from './lib/download.js'

export const name = 'ysjf-cart'
export const inject = ['tools']

/**
 * A profile-installed bundle is linked into the profile, so Node resolves its
 * bare imports from the workspace and never reaches the packages shipped with
 * DSH. Load the tool helper from the running installation instead, whose
 * `DSH_INSTALL_DIR` may live inside app.asar.
 */
async function loadDefineTool() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  }
  // The plugin runs inside the packaged Desktop process, whose own install
  // directory is the sibling of the executable even though DSH_INSTALL_DIR is
  // only exported to shell children.
  const resources = process.resourcesPath || path.join(path.dirname(process.execPath), 'resources')
  candidates.push(path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  candidates.push(path.join(resources, 'app', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch {
      /* try the next location */
    }
  }
  const mod = await import('@deepseek-ai/dsh-tools')
  return mod.defineTool
}

const defineTool = await loadDefineTool()

const LICENSE_HINT = LICENSES.map((l) => `${l.id} (${l.label})`).join(', ')

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      summary: { type: 'string', required: true },
      details: { type: 'object', additionalProperties: true },
    },
  },
  render: (_args, value) => [{
    type: 'text',
    text: value.details === undefined
      ? value.summary
      : `${value.summary}\n\n\`\`\`json\n${JSON.stringify(value.details, null, 2)}\n\`\`\``,
  }],
}

function fail(message, details) {
  // Tool output must be lossless JSON: an explicit `details: undefined` fails
  // the runtime's output check, so the key is omitted instead.
  return details === undefined ? { ok: false, summary: message } : { ok: false, summary: message, details }
}

function progress(cid, license, state) {
  const perCollection = state.collections?.[cid] ?? {}
  const record = perCollection[license] ?? { done: [] }
  return { perCollection, record, done: new Set(record.done ?? []) }
}

export function apply(ctx, config = {}) {
  // A per-user default: an absolute path must never be shipped in the bundle,
  // or every other installation would point at somebody else's disk.
  const profileDir = config.profileDir || path.join(os.homedir(), '.dsh', 'ysjf-cart-profile')
  const headless = config.headless !== false
  const statePath = stateFile(profileDir)

  const options = () => ({ profileDir, headless })

  // Slow machines and slow links get longer budgets; later attempts widen them further.
  const timeouts = {
    pageTimeoutMs: Number(config.pageTimeoutMs) > 0 ? Number(config.pageTimeoutMs) : 30000,
    actionTimeoutMs: Number(config.actionTimeoutMs) > 0 ? Number(config.actionTimeoutMs) : 20000,
  }

  const CREDENTIAL_KEY = 'ysjf-cart/account'

  const NOT_SIGNED_IN = '未登录（浏览器配置里没有可用的 ysjf.com 会话）。'
    + '请调用 ysjf_sign_in 登录：mode=manual 让用户自己扫码，mode=password 由插件代填手机号和密码；登录后再重试本工具。'

  /** Best-effort read of a previously stored account; a missing store just means no autofill. */
  async function readSavedAccount() {
    try {
      const record = await ctx.get('credentials')?.readRecord(CREDENTIAL_KEY)
      const payload = record?.payload
      if (payload && typeof payload.phone === 'string' && typeof payload.password === 'string') return payload
    } catch {
      /* treat a broken store as no stored account */
    }
    return undefined
  }

  function signedInResult(user, alreadySignedIn, extra = {}) {
    const who = user.nickname ?? user.nickName ?? '已登录账户'
    const notes = [alreadySignedIn ? `当前已是登录状态（${who}）。` : `登录成功（${who}）。`]
    if (extra.stored) notes.push('手机号和密码已存入本机凭据存储 ~/.dsh/.credentials.yaml（明文 YAML，不是加密存储；只有本机当前用户能读）。不想留可传 remember:false，或让插件删掉这条记录。')
    if (extra.mode === 'password' && !alreadySignedIn) {
      notes.push('提醒用户：密码一旦出现在对话里就会留在聊天记录中，如不放心请尽快修改；影视飓风的账号只用于下载素材，一般价值不高，但也不要向他人透露。')
    }
    notes.push('注意：影视飓风同一账号只允许一个有效会话，这里登录会把该账号在其他浏览器里踢下线。')
    return { ok: true, summary: notes.join(' '), details: { signedIn: true, alreadySignedIn, user: who, ...extra } }
  }

  ctx.tools.register(defineTool({
    name: 'ysjf_sign_in',
    description: 'Sign the browser profile in to ysjf.com, then close the window once the session works. '
      + 'Two login modes, chosen by the human: "password" fills the account site\'s phone + password form automatically, '
      + 'and "manual" only opens the window so the human signs in by QR code or one-time code themselves. '
      + 'Call this when ysjf_collection or ysjf_fill_cart report that nobody is signed in, or when the profile does not exist yet. '
      + 'A captcha the site raises is never solved here: the window stays open so the human can finish it. '
      + 'Safety: a password typed into the chat stays in the conversation transcript, so offer "manual" first and say that the password will be visible to anyone who can read the conversation. '
      + 'The same account is single-session, so signing in here signs it out of every other browser; tell the human before either mode starts.',
    parameters: {
      mode: {
        type: 'string',
        required: true,
        enum: ['password', 'manual'],
        description: '"password" fills phone and password automatically; "manual" opens the window and lets the human sign in. Ask which one they want.',
      },
      phone: {
        type: 'string',
        description: 'Account phone number, password mode only. Reused from the local credential store when omitted.',
      },
      password: {
        type: 'string',
        description: 'Account password, password mode only. Reused from the local credential store when omitted.',
      },
      remember: {
        type: 'boolean',
        description: 'Store phone and password in the local DSH credential store so later logins need no password. Defaults to true in password mode. That store is a plaintext YAML file under ~/.dsh, so tell the human it is not encrypted.',
      },
      waitSeconds: {
        type: 'number',
        description: 'How long the window stays open for the human, for example to drag a captcha or scan a QR code. Defaults to 150 seconds; clamped to 15–300.',
      },
    },
    output: OUTPUT,
    async execute(args) {
      const wait = Math.min(Math.max(Number(args.waitSeconds) || 150, 15), 300)
      try {
        if (args.mode === 'password') {
          const saved = await readSavedAccount()
          const phone = args.phone || saved?.phone
          const password = args.password || saved?.password
          if (!phone || !password) {
            return fail('密码登录需要手机号和密码。请向用户索取；如果用户不愿意提供，改用 mode=manual 让用户自己登录。')
          }
          return await withPage({ profileDir, headless: false, startUrl: LOGIN_URL }, async (page) => {
            const existing = await currentUser(page)
            if (existing) return signedInResult(existing, true)
            const submitted = await submitPasswordLogin(page, phone, password)
            if (!submitted) return fail('登录页上找不到「登录」按钮，站点结构可能变了。')
            const user = await waitForLogin(page, wait * 1000)
            if (!user) {
              return fail(`已提交手机号和密码，但 ${wait} 秒内未登录成功：可能是密码错误，或拼图滑块没有完成（滑块必须由用户手动拖动）。`)
            }
            let stored = false
            if (args.remember !== false) {
              const credentials = ctx.get('credentials')
              if (credentials) {
                try {
                  await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'password', payload: { phone, password } }))
                  stored = true
                } catch {
                  /* storing is best effort; the login itself already succeeded */
                }
              }
            }
            return signedInResult(user, false, { mode: 'password', stored })
          })
        }

        if (args.mode !== 'manual') {
          return fail(`未知登录方式 "${args.mode}"，只能是 password 或 manual。`)
        }
        return await withPage({ profileDir, headless: false, startUrl: LOGIN_URL }, async (page) => {
          const existing = await currentUser(page)
          if (existing) return signedInResult(existing, true)
          const user = await waitForLogin(page, wait * 1000)
          if (!user) {
            return fail(`等 ${wait} 秒仍未检测到登录，窗口已关闭。请再次调用 ysjf_sign_in，并让用户完成扫码或验证码。`)
          }
          return signedInResult(user, false, { mode: 'manual' })
        })
      } catch (error) {
        return fail(`登录失败：${error?.message ?? String(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ysjf_download',
    description: 'Buy a ysjf collection and copy every material into a Baidu Netdisk folder named after the collection. '
      + 'Resumable: each call first buys whatever is still unbought, then collects the Baidu share link of each material, '
      + 'then transfers up to maxItems materials, saving progress after each one; call it again to continue where it stopped. '
      + 'A transient transfer failure is retried up to 3 times. The run stops and reports when Baidu raises a verification challenge, '
      + 'when real-name verification is required, or when the cart is not empty. '
      + 'Ask the human which license to buy before calling; do not guess.',
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'A collection URL such as https://www.ysjf.com/collection/c-000262618337930252288, or its c-… id.',
      },
      license: {
        type: 'string',
        required: true,
        enum: LICENSE_IDS,
        description: `License used for every purchase: ${LICENSE_HINT}.`,
      },
      maxItems: {
        type: 'number',
        description: 'How many materials to transfer in this call. Defaults to 5; each transfer takes about 7 seconds, so a call of 10 stays under two minutes.',
      },
      folderName: {
        type: 'string',
        description: 'Baidu Netdisk folder to transfer into. Defaults to the collection title.',
      },
    },
    output: OUTPUT,
    async execute(args) {
      let cid
      try {
        cid = parseCollectionId(args.url)
      } catch (error) {
        return fail(`Not a collection URL: ${String(error.message)}`)
      }
      if (!LICENSE_IDS.includes(args.license)) {
        return fail(`Unknown license "${args.license}". Use one of: ${LICENSE_HINT}.`)
      }
      const rawMax = Number(args.maxItems)
      const maxItems = Number.isFinite(rawMax) ? Math.min(Math.max(rawMax, 0), 20) : 5
      const startedAt = Date.now()

      try {
        return await withPage({ profileDir, headless: false }, async (page) => {
          const user = await currentUser(page)
          if (!user) return fail(NOT_SIGNED_IN)

          const collection = await getCollection(page, cid)
          const materials = collection.materials ?? []
          const state = loadState(statePath)
          state.downloads = state.downloads ?? {}
          const record = state.downloads[cid] ?? newRecord(collection)
          if (args.folderName) record.folder = args.folderName
          state.downloads[cid] = record
          const save = () => {
            record.updatedAt = new Date().toISOString()
            saveState(statePath, state)
          }

          const log = []
          const byId = new Map(materials.map((m) => [m.id, m]))
          const purchased = new Set(record.purchased)
          const transferred = new Set(record.transferred)

          // 0) adopt what the account already owns, so nothing is bought twice
          try {
            const owned = ownedIdsFor(await getOwnedContracts(page), args.license)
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
            log.push(`已购列表读取失败，按未购买处理（${error?.message ?? error}）`)
          }

          // 1) buy what is still unbought, one cart-load at a time
          const unbought = materials.filter((m) => !purchased.has(m.id))
          if (unbought.length) {
            const batch = unbought.slice(0, CART_LIMIT)
            const order = await purchaseBatch(page, batch, args.license)
            if (!order.ok) {
              save()
              return fail(`下单未完成：${order.reason}`, {
                collectionId: cid,
                stage: 'purchase',
                needsHuman: order.needsHuman === true,
                remainingPurchase: unbought.length,
              })
            }
            for (const m of order.added) purchased.add(m.id)
            record.purchased = [...purchased]
            record.orderIds.push(order.orderId)
            log.push(`下单 ${order.added.length} 条（订单 ${order.orderId}）`)
            save()
          }

          // 2) collect missing share links; the API path is about 200 ms each
          const needLinks = materials.filter(
            (m) => purchased.has(m.id) && !transferred.has(m.id) && !record.links[m.id],
          )
          if (needLinks.length) {
            const contracts = await getOwnedContracts(page).catch(() => [])
            const viaApi = await collectLinksViaApi(page, needLinks, contracts, args.license, getDownloadLink)
            const missing = needLinks.filter((m) => !viaApi[m.name])
            const viaUi = missing.length
              ? await collectLinks(page, missing.slice(0, Math.max(maxItems, 5)).map((m) => m.name))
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
            save()
          }

          // 3) transfer, retrying transient failures
          const queue = materials
            .filter((m) => record.links[m.id] && !transferred.has(m.id))
            .slice(0, maxItems)
          let riskStop = false
          let okCount = 0
          const errors = []
          if (queue.length) {
            if (!record.folderReady) {
              record.folderReady = await ensurePanFolder(page, record.folder)
              save()
              if (!record.folderReady) {
                return fail(`百度网盘里建不了文件夹「${record.folder}」`, { collectionId: cid, stage: 'folder' })
              }
            }
            for (const m of queue) {
              const link = record.links[m.id]
              let last = null
              for (let attempt = 1; attempt <= 3; attempt++) {
                const res = await transferOne(page, link.url, record.folder, timeouts, attempt)
                last = res
                if (res.ok) {
                  transferred.add(m.id)
                  record.transferred = [...transferred]
                  delete record.failed[m.id]
                  okCount += 1
                  save()
                  break
                }
                if (res.risk) { riskStop = true; break }
                if (res.dead) {
                  record.failed[m.id] = { name: m.name, error: res.reason, attempts: attempt, permanent: true }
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
                  attempts: prev + 3,
                }
                errors.push(m.name)
                save()
              }
            }
          }

          const total = materials.length
          const remaining = total - transferred.size
          const parts = []
          if (log.length) parts.push(log.join('；') + '。')
          if (queue.length) parts.push(`本轮转存 ${okCount}/${queue.length} 条。`)
          parts.push(`合集 ${total} 条：已购买 ${purchased.size}，已转存 ${transferred.size}，剩余 ${remaining}。`)
          if (riskStop) parts.push('百度触发了验证（滑块/短信），已停止。请在可见窗口里手动完成验证后再次调用。')
          else if (remaining > 0) parts.push('再次调用本工具可继续处理剩余素材。')
          else parts.push('该合集已全部转存完成。')
          if (errors.length) parts.push(`失败 ${errors.length} 条：${errors.slice(0, 5).join('、')}。`)
          const slowFailures = Object.values(record.failed).filter((f) => f.slow && !f.permanent).length
          if (slowFailures) {
            parts.push(`其中 ${slowFailures} 条是页面等待超时——通常说明这台机器或网络较慢，`
              + `可在配置里调大 pageTimeoutMs / actionTimeoutMs 后重跑，这些条目会自动重试。`)
          }

          save()
          return {
            ok: !riskStop,
            summary: parts.join(' '),
            details: {
              collectionId: cid,
              folder: record.folder,
              total,
              purchased: purchased.size,
              transferred: transferred.size,
              remaining,
              orders: record.orderIds,
              riskStop,
              failedCount: Object.keys(record.failed).length,
              failed: Object.values(record.failed).slice(0, 10),
              elapsedMs: Date.now() - startedAt,
            },
          }
        })
      } catch (error) {
        return fail(`下载流程出错：${error?.message ?? String(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ysjf_collection',
    description: 'Inspect a 影视飓风 (ysjf.com) stock-footage collection before adding it to the shopping cart: '
      + 'how many materials it holds, which licenses each material offers, its price, '
      + 'how full the cart already is, and how many materials of this collection are already added at each license. '
      + 'Safe to call repeatedly; it never changes the cart.',
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'A collection URL such as https://www.ysjf.com/collection/c-000317771171742748672, or its c-… id.',
      },
    },
    output: OUTPUT,
    async execute(args) {
      let cid
      try {
        cid = parseCollectionId(args.url)
      } catch (error) {
        return fail(`Not a collection URL: ${String(error.message)}`)
      }
      try {
        return await withPage(options(), async (page) => {
          const user = await currentUser(page)
          if (!user) {
            return fail(NOT_SIGNED_IN)
          }
          const collection = await getCollection(page, cid)
          const materials = collection.materials ?? []
          const cart = await getCart(page)
          const state = loadState(statePath)

          const sample = materials[0] ? await getMaterial(page, materials[0].id) : null
          const licenses = sample
            ? (sample.specifications ?? []).map((s) => ({ license: s.license, label: licenseLabel(s.license), samplePrice: money(s.price) }))
            : LICENSES.map((l) => ({ license: l.id, label: l.label }))

          const added = {}
          for (const l of LICENSES) added[l.id] = progress(cid, l.id, state).done.size

          const details = {
            collectionId: cid,
            title: collection.name ?? null,
            total: materials.length,
            user: user.nickname ?? user.nickName ?? null,
            cartCount: cart.length,
            cartLimit: CART_LIMIT,
            cartHasRoom: Math.max(0, CART_LIMIT - cart.length),
            licenses,
            addedByLicense: added,
            stateFile: statePath,
          }
          return {
            ok: true,
            summary: `合集「${details.title ?? cid}」共 ${materials.length} 条素材；购物车 ${cart.length}/${CART_LIMIT} 件`
              + `（还能放 ${Math.max(0, CART_LIMIT - cart.length)} 件）。`
              + `已入车：${LICENSES.map((l) => `${l.label} ${added[l.id]}`).join(' / ')}。`
              + ` 授权方式可选：${LICENSE_HINT}。`,
            details,
          }
        })
      } catch (error) {
        return fail(`Inspect failed: ${error?.message ?? String(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ysjf_fill_cart',
    description: 'Add a 影视飓风 (ysjf.com) collection to the shopping cart at one license, one material per cart line, '
      + `in collection order, until the cart reaches its ${CART_LIMIT}-item limit or the collection is exhausted. `
      + 'Progress is recorded per collection and license, so calling it again after the human clears the cart continues with the materials that never made it in. '
      + 'Ask the human which license to use before calling; do not guess.',
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'A collection URL such as https://www.ysjf.com/collection/c-000317771171742748672, or its c-… id.',
      },
      license: {
        type: 'string',
        required: true,
        enum: LICENSE_IDS,
        description: `Which license every material is added at. Must match the human's choice: ${LICENSE_HINT}.`,
      },
    },
    output: OUTPUT,
    async execute(args) {
      let cid
      try {
        cid = parseCollectionId(args.url)
      } catch (error) {
        return fail(`Not a collection URL: ${String(error.message)}`)
      }
      if (!LICENSE_IDS.includes(args.license)) {
        return fail(`Unknown license "${args.license}". Use one of: ${LICENSE_HINT}.`)
      }
      const startedAt = Date.now()
      try {
        return await withPage(options(), async (page) => {
          const user = await currentUser(page)
          if (!user) {
            return fail(NOT_SIGNED_IN)
          }
          const collection = await getCollection(page, cid)
          const materials = collection.materials ?? []
          const cart = await getCart(page)
          const state = loadState(statePath)
          const { record, done } = progress(cid, args.license, state)

          if (cart.length >= CART_LIMIT) {
            return {
              ok: true,
              summary: `购物车已满（${cart.length}/${CART_LIMIT}），没有加入任何素材。`
                + ' 请让用户先清空或结算购物车，然后再次调用本工具继续加购。',
              details: {
                collectionId: cid,
                cartCount: cart.length,
                cartLimit: CART_LIMIT,
                cartFull: true,
                addedNow: 0,
                remaining: Math.max(0, materials.length - done.size),
              },
            }
          }

          // Cart lines already present count as progress, so a re-run never
          // doubles a material the site accepted before progress was saved.
          for (const item of cart) {
            const mid = materialIdOf(item.spuId)
            if (mid) done.add(mid)
          }

          const pending = materials.filter((m) => !done.has(m.id))
          const added = []
          const failures = []
          let priceTotal = 0
          let cartFull = false
          let sessionExpired = false

          for (const material of pending) {
            const detail = await getMaterial(page, material.id).catch((error) => {
              failures.push({ name: material.name, reason: String(error.message) })
              return null
            })
            if (!detail) continue
            const spec = pickSpec(detail, args.license)
            if (!spec) {
              failures.push({ name: material.name, reason: `no ${args.license} sku` })
              continue
            }
            const res = await addItem(page, detail.spuId, spec.skuId)
            const code = res.json?.code
            if (res.status === 200 && code === 200) {
              added.push(material.name)
              priceTotal += money(spec.price)
              done.add(material.id)
              if (added.length % 20 === 0) {
                record.done = [...done]
                state.collections[cid] = { ...(state.collections[cid] ?? {}), [args.license]: record }
                saveState(statePath, state)
              }
              continue
            }
            const message = res.json?.msg ?? `HTTP ${res.status}`
            if (res.status === 401 || code === 40101001) {
              sessionExpired = true
              break
            }
            if (code === 40001001 || /最多只能添加/.test(message)) {
              cartFull = true
              break
            }
            failures.push({ name: material.name, reason: message })
          }

          record.done = [...done]
          record.updatedAt = new Date().toISOString()
          state.collections[cid] = { ...(state.collections[cid] ?? {}), [args.license]: record }
          saveState(statePath, state)

          const remaining = Math.max(0, materials.length - done.size)
          const cartAfter = cart.length + added.length
          const parts = [
            `本次加入 ${added.length} 条（${licenseLabel(args.license)}），合计 ¥${priceTotal}。`,
            `购物车现约 ${cartAfter}/${CART_LIMIT} 件。`,
            `该合集已入车 ${done.size}/${materials.length} 条，剩 ${remaining} 条。`,
          ]
          if (sessionExpired) parts.push('登录会话已失效，已停止。请调用 ysjf_sign_in 重新登录，然后用同样的参数再次调用本工具继续。')
          else if (cartFull) parts.push('购物车已满，无法继续。请让用户清空或结算购物车，然后再次调用本工具补齐剩余素材。')
          else if (remaining > 0) parts.push('还有剩余素材，再次调用本工具可继续。')
          else parts.push('该合集已全部入车。')
          if (failures.length) parts.push(`另有 ${failures.length} 条失败，详见 details.failures。`)

          return {
            ok: true,
            summary: parts.join(' '),
            details: {
              collectionId: cid,
              license: args.license,
              licenseLabel: licenseLabel(args.license),
              total: materials.length,
              addedNow: added.length,
              addedNames: added.slice(0, 10),
              priceTotal,
              cartCount: cartAfter,
              cartLimit: CART_LIMIT,
              cartFull,
              sessionExpired,
              doneTotal: done.size,
              remaining,
              failures: failures.slice(0, 10),
              failureCount: failures.length,
              elapsedMs: Date.now() - startedAt,
            },
          }
        })
      } catch (error) {
        return fail(`Fill failed: ${error?.message ?? String(error)}. `
          + 'A browser launch error usually means the harness could not start Edge; grant the permission it asks for and retry.')
      }
    },
  }))
}
