# ysjf-download — usage guide

Batch-download 影视飓风 (ysjf.com) stock footage: buy a whole collection, collect each material's Baidu Netdisk share link, and copy it into a Netdisk folder named after the collection.

Runs from the command line with **no model in the loop**, so a full batch costs essentially nothing.

---

## 1. Requirements

| Requirement | Notes |
|---|---|
| Node.js | 18 or newer (native `fetch` is required) |
| Microsoft Edge | Required; the tool drives the Edge already installed |
| A ysjf.com account | Used to buy and to fetch share links |
| A Baidu Netdisk account | Receives the transfers; **you sign in yourself**, once |

> Baidu Netdisk has no scriptable login. Sign in once in a browser window; the session is kept in the profile directory afterwards.

---

## 2. Install and first run

**Option A — no install**

```bash
npx dsh-plugin-ysjf-materialdownload --help
```

**Option B — global install (shorter commands afterwards)**

```bash
npm install -g dsh-plugin-ysjf-materialdownload
ysjf-download --help
```

**Sign in to ysjf.com first:**

```bash
ysjf-download --login
```

A visible Edge window opens on the ysjf login page. Sign in (QR code or password) and the window closes by itself.

Add `--wait 300` if you need longer, for example to drag a captcha (seconds, up to 600).

> **One session per account.** Signing in here signs the same account out of your everyday browser.

**Then sign in to Baidu Netdisk:**

```bash
ysjf-download --open https://pan.baidu.com --wait 300
```

This opens the same profile directory at Baidu. Sign in, then let the window close (or close it yourself).

> The tool **never handles Baidu credentials**; it only uses the session that profile already has.
> This window is separate from your everyday browser.
> If you installed the bundle in DSH, the `ysjf_sign_in` tool uses the same profile directory.

---

## 3. Basic use

```bash
ysjf-download <collection-url> --license personal_learning
```

A collection URL looks like this:

```
https://www.ysjf.com/collection/c-000126357888633802752
```

**With no range option it buys and transfers the entire collection.** Use `--first` for a small trial run.

---

## 4. Options

| Option | Meaning | Default |
|---|---|---|
| `--license <id>` | `personal_learning` / `personal_commercial` / `enterprise_commercial` | `personal_learning` |
| `--first <n>` | take the first n materials | all |
| `--random <n>` | take n materials at random | — |
| `--limit <n>` | transfer at most n materials in this run | unlimited |
| `--resume` | continue the subset a previous run selected | — |
| `--retry-failed` | clear failure marks so those materials are retried | — |
| `--folder <name>` | Netdisk folder name | collection title |
| `--profile <dir>` | browser profile directory | `~/.dsh/ysjf-cart-profile` |
| `--browser <name>` | which installed browser to drive: `msedge` / `chrome` / `auto` | `auto` (Edge, then Chrome) |
| `--log <path>` | progress log path | `ysjf-download.log` |
| `--login` | open a window to sign in to ysjf.com, then exit | — |
| `--open <url>` | open any URL in the same profile (use it for Baidu) | — |
| `--wait <seconds>` | how long `--login` / `--open` waits | 180 |
| `--help` | show help | — |

### How the range options interact

- `--first` and `--random` are alternatives; either decides *which* materials this run covers.
- `--resume` overrides both and uses the subset that already had links collected.
- `--limit` only caps how many transfers happen now; it does not change the selected subset.

---

## 5. Common scenarios

**Try five materials first**

```bash
ysjf-download <url> --first 5
```

**Run a whole collection**

```bash
ysjf-download <url> --license personal_learning
```

Collections above 100 materials are split into several orders automatically because the cart is capped at 100 items.

**Resume after an interruption**

```bash
ysjf-download <url> --resume --retry-failed
```

`--retry-failed` puts previously failed materials back in the queue; without it, materials that already burned their attempts are skipped.

**Switch licence**

Commercial licences cost real money. Check one first:

```bash
ysjf-download <url> --license personal_commercial --first 1
```

---

## 6. Reading the output

```
[09:38:31] collection c-000126357888633802752 | license personal_learning | limit all
[09:38:34] signed in as 用户_1714
[09:38:34] 「样片日记-山东威海」 46 materials
[09:38:34] first 15: 威海-03、威海-04、灯塔…
[09:39:05] order 15 (od_AByxUBmEROiH)
[09:39:13] links 15
[09:39:31] ok 威海-03 (5278ms)
...
[09:41:11] done: 15/15, left 0, 159s
```

| Line | Meaning |
|---|---|
| `order N (id)` | order placed for N materials, with its id |
| `links N` | N share links collected |
| `ok name (ms)` | one transfer succeeded, with its duration |
| `FAILED name: reason` | one transfer failed, with the reason |
| `done: 15/15, left 0` | transferred / total, items left |

A JSON line follows at the end, suitable for scripting:

```json
{"ok":true,"transferred":15,"total":15,"remaining":0,"riskStop":false,"failed":0,"elapsed":159,"log":"ysjf-download.log"}
```

**Exit code**: `0` success; `1` failures or interrupted by a verification challenge.

---

## 7. Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| `not signed in` | ysjf session expired | run `ysjf-download --login` |
| `landed in 【全部文件】 instead of 【样片日记-xx】` | the destination folder was not entered | check the folder exists in Netdisk, retry that material |
| `verification challenge` | Baidu wants a slider or SMS code | complete it in the profile's browser, then `--resume` |
| `连续 3 条转存失败…已停止` | likely risk control or a page change | same, then resume |
| `save button did not appear` | slow page or covered element | retried 3 times automatically with growing timeouts |
| `destination folder not found` | the folder is not in the Netdisk list | create a folder with that name first |

**Logs**: everything is also written to `ysjf-download.log` (rename with `--log`). On failure a `failure-dialog.png` screenshot is left in the working directory.

---

## 8. Time and cost

| Step | Duration |
|---|---|
| Order (up to 100 materials) | about 30 seconds |
| Share links | about 0.2 seconds each (API path) |
| Transfer | about 4–7 seconds each |

Roughly 5–7 seconds per material; 155 materials take 15–20 minutes.

**Cost**: the command line consumes no model tokens. You only pay conversation cost when you ask an agent to launch it and read the result, typically a few cents.

---

## 9. Known limitations

1. **Edge only.** The tool drives the installed Edge via `channel: msedge` and never downloads a browser.
2. **Baidu's risk control is not automated.** Sliders and SMS codes must be completed by a human.
3. **Some materials are folder packages.** Some ysjf shares contain one folder per clip, so the collection folder holds subfolders you have to open to reach the `.mov`.
4. **Some free materials are encrypted archives.** The extraction password comes from the WeChat account 「影视飓风MediaStorm」 by replying 「素材密钥」.
5. **One session per account.** Signing in elsewhere interrupts a running batch.
6. **Do not run two at once.** Two processes fight over the same browser profile and progress file.

---

## 10. Progress file

Progress lives in `~/.dsh/ysjf-cart-state.json`, recorded per collection: what was bought, what has a link, what was transferred, and what failed and why.

**Deleting that file resets all progress** but leaves the files already in Netdisk untouched.

To reset a single collection, remove its `downloads.<collection-id>` entry.
