#!/usr/bin/env node
/**
 * Command-line runner for the ysjf purchase-and-transfer pipeline.
 *
 *   ysjf-download <collection-url> [options]
 *
 * Running the pipeline here costs nothing beyond starting the process: the
 * agent does not sit in the loop between every material.
 */
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {
  LOGIN_URL,
  currentUser,
  getCollection,
  loadState,
  parseCollectionId,
  saveState,
  stateFile,
  waitForLogin,
  withPage,
} from '../lib/ysjf.js'
import { runPipeline } from '../lib/pipeline.js'

const HELP = `ysjf-download — buy a 影视飓风 collection and copy it into Baidu Netdisk

Usage
  ysjf-download <collection-url> [options]
  ysjf-download --login [options]

Options
  --license <id>     personal_learning (default) | personal_commercial | enterprise_commercial
  --first <n>        take the first n materials of the collection
  --random <n>       take n randomly chosen materials
  --limit <n>        transfer at most n materials in this run (default: all chosen)
  --resume           continue the subset a previous run selected
  --retry-failed     clear failure marks so those materials are attempted again
  --folder <name>    Baidu folder name (default: the collection title)
  --profile <dir>    browser profile directory (default: ~/.dsh/ysjf-cart-profile)
  --browser <name>   which installed browser to drive: msedge (default), chrome,
                     or auto (try msedge, then chrome)
  --log <path>       progress log file (default: ysjf-download.log)
  --login            open a visible window to sign in to ysjf.com, then exit
  --open <url>       open the profile's browser at any URL (use it to sign in to
                     Baidu Netdisk, which this tool never handles credentials for)
  --wait <seconds>   how long --login / --open keeps the window open (default 180)
  --help             show this help

Notes
  * Baidu Netdisk must already be signed in inside the chosen profile.
  * A verification challenge from Baidu stops the run; rerun with --resume after
    clearing it. Nothing is retried forever.
`

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { out.help = true; continue }
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[key] = true
      else { out[key] = next; i += 1 }
    } else out._.push(a)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) { console.log(HELP); process.exit(0) }

const profileDir = typeof args.profile === 'string' ? args.profile : path.join(os.homedir(), '.dsh', 'ysjf-cart-profile')
const logPath = typeof args.log === 'string' ? args.log : 'ysjf-download.log'
const channels = typeof args.browser === 'string' && args.browser !== 'auto' ? [args.browser] : undefined
const logStream = fs.createWriteStream(logPath, { flags: 'a' })
const line = (message) => {
  const stamp = new Date().toISOString().slice(11, 19)
  const text = `[${stamp}] ${message}`
  console.log(text)
  logStream.write(text + '\n')
}

if (args.login) {
  const waitMs = Math.max(15, Math.min(Number(args.wait) || 180, 600)) * 1000
  line(`opening ${LOGIN_URL} — sign in there; the window closes by itself`)
  const user = await withPage({ profileDir, headless: false, startUrl: LOGIN_URL, channels }, async (page) => {
    const existing = await currentUser(page)
    if (existing) return existing
    return waitForLogin(page, waitMs)
  }).catch((error) => ({ error: String(error?.message ?? error) }))
  if (user?.error) { line(`failed: ${user.error}`); process.exit(1) }
  if (!user) { line('still not signed in; run --login again'); process.exit(1) }
  line(`signed in as ${user.nickname ?? user.nickName ?? '?'}`)
  logStream.end()
  process.exit(0)
}

const target = args._[0]

// A general "open this page in the profile's browser and wait" mode. Baidu
// Netdisk needs a human sign-in, and this tool deliberately never touches that
// account's credentials, so the human does it in this window.
if (args.open) {
  const url = typeof args.open === 'string' ? args.open : 'https://pan.baidu.com'
  const waitMs = Math.max(10, Math.min(Number(args.wait) || 180, 1800)) * 1000
  line(`opening ${url} — finish any sign-in there; the window closes in ${Math.round(waitMs / 1000)}s`)
  try {
    await withPage({ profileDir, headless: false, startUrl: url, channels }, async () => {
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    })
    line('window closed')
    logStream.end()
    process.exit(0)
  } catch (error) {
    line(`failed to open the window: ${error?.message ?? error}`)
    logStream.end()
    process.exit(1)
  }
}

if (!target) { console.error(HELP); process.exit(2) }

const license = typeof args.license === 'string' ? args.license : 'personal_learning'
const limit = args.limit === undefined ? Infinity : Math.max(1, Number(args.limit) || 1)
const randomCount = args.random === undefined ? null : Math.max(1, Number(args.random) || 1)
const firstCount = args.first === undefined ? null : Math.max(1, Number(args.first) || 1)
const folderName = typeof args.folder === 'string' ? args.folder : undefined

const cid = parseCollectionId(target)
const statePath = stateFile(profileDir)
const state = loadState(statePath)
const startedAt = Date.now()

line(`collection ${cid} | license ${license} | limit ${limit === Infinity ? 'all' : limit}`)

const result = await withPage({ profileDir, headless: false, channels }, async (page) => {
  const user = await currentUser(page)
  if (!user) {
    line('not signed in: run `ysjf-download --login` once, then retry')
    return { ok: false, stage: 'login' }
  }
  line(`signed in as ${user.nickname ?? user.nickName ?? '?'}`)

  const collection = await getCollection(page, cid)
  const materials = collection.materials ?? []
  line(`「${collection.name}」 ${materials.length} materials`)

  let picked = materials
  if (randomCount !== null && randomCount < materials.length) {
    const pool = [...materials]
    picked = []
    for (let i = 0; i < randomCount; i++) picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0])
    line(`random ${picked.length}: ${picked.map((m) => m.name).join('、')}`)
  }
  if (firstCount !== null && firstCount < materials.length) {
    picked = materials.slice(0, firstCount)
    line(`first ${picked.length}: ${picked.map((m) => m.name).join('、')}`)
  }

  const record = state.downloads?.[cid]
  if (args.resume) {
    if (!record || !record.links) {
      line('nothing to resume for this collection')
      return { ok: false, stage: 'resume' }
    }
    picked = materials.filter((m) => record.links[m.id])
    line(`resume: ${picked.length} previously selected`)
  }
  if (args['retry-failed'] && record?.failed) {
    let cleared = 0
    for (const m of picked) if (record.failed[m.id]) { delete record.failed[m.id]; cleared += 1 }
    line(`cleared ${cleared} failure marks`)
  }

  return runPipeline(page, {
    collection: { ...collection, materials: picked },
    license,
    state,
    save: () => saveState(statePath, state),
    folderName,
    maxTransfers: limit === Infinity ? picked.length : Math.min(limit, picked.length),
    perRound: 20,
    onProgress: (event) => {
      if (event.stage === 'transfer') {
        line(event.ok ? `ok ${event.name} (${event.ms}ms)` : `FAILED ${event.name}: ${event.reason}`)
      } else if (event.stage === 'links') line(`links ${event.count}`)
      else if (event.stage === 'purchase') line(`order ${event.count} (${event.orderId})`)
    },
  })
})

logStream.end()
const elapsed = Math.round((Date.now() - startedAt) / 1000)

if (!result || result.stage === 'login' || result.stage === 'resume') {
  console.log(JSON.stringify({ ok: false, stage: result?.stage ?? 'error' }))
  process.exit(1)
}
if (result.stage !== 'done') {
  line(`stopped at ${result.stage}: ${result.reason}`)
  console.log(JSON.stringify({ ok: false, stage: result.stage, reason: result.reason, elapsed }))
  process.exit(1)
}

line(`done: ${result.transferred.size}/${result.total}, left ${result.remaining}, ${elapsed}s`)
console.log(JSON.stringify({
  ok: !result.riskStop,
  transferred: result.transferred.size,
  total: result.total,
  remaining: result.remaining,
  riskStop: result.riskStop,
  failed: Object.keys(result.record.failed ?? {}).length,
  elapsed,
  log: logPath,
}))
process.exit(result.riskStop ? 1 : 0)
