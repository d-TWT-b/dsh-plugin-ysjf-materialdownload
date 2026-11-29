# YSJF material download for DeepSeek Harness

[中文](README.md) | English

Buy a [影视飓风 (ysjf.com)](https://www.ysjf.com) stock-footage collection inside DeepSeek Harness and copy every material into your own Baidu Netdisk.

## What it does

| Tool | Purpose |
|---|---|
| `ysjf_collection` | Read-only. Collection title, material count, available licenses and prices, current cart occupancy. |
| `ysjf_fill_cart` | Adds materials to the cart only, in collection order, stopping at the 100-item cart limit. |
| `ysjf_download` | Full pipeline: buy the collection, collect each material's Baidu share link, transfer each into a Netdisk folder named after the collection. |
| `ysjf_sign_in` | Opens a visible window to sign in, closes itself once the session works. |

## Usage

1. Send a collection URL, for example `https://www.ysjf.com/collection/c_ABjJSJqwEBpc`.
2. The agent calls `ysjf_collection` and **asks which licence** to buy.
3. It then calls `ysjf_download`, which works in batches of `maxItems` and reports purchased / transferred / remaining. Call it again to continue.

## Command line (no model in the loop)

The package ships a `ysjf-download` command, so a whole batch needs no model turns:

```bash
npx dsh-plugin-ysjf-materialdownload --login          # once: sign in to ysjf.com
npx dsh-plugin-ysjf-materialdownload <collection-url> --license personal_learning --first 15
```

| Option | Meaning |
|---|---|
| `--license` | which licence to buy, default `personal_learning` |
| `--first N` / `--random N` | take the first N, or N at random |
| `--limit N` | transfer at most N in this run |
| `--resume` | continue the subset a previous run selected |
| `--retry-failed` | clear failure marks and try those materials again |
| `--folder` | Netdisk folder name, default: the collection title |
| `--profile` | browser profile directory, default `~/.dsh/ysjf-cart-profile` |
| `--log` | progress log path, default `ysjf-download.log` |
| `--open <url>` | open any URL in that same profile, which is how you sign in to Baidu |

```bash
ysjf-download --open https://pan.baidu.com --wait 300
```

Full guide: [docs/USAGE.en.md](docs/USAGE.en.md) · [中文](docs/USAGE.zh.md).

## Requirements

- **A signed-in ysjf.com session.** Adding to the cart and fetching links both require it. When it is missing, the tools say so and point at `ysjf_sign_in`.
- **A signed-in Baidu Netdisk session.** Sign in to Baidu yourself before transferring; the plugin never handles Baidu credentials.
- ysjf.com allows one active session per account, so signing in here signs that account out of every other browser.

## Resilience

- **Per-item retry**: up to 3 attempts; one failure does not stop the batch.
- **Growing timeouts**: waits poll for a condition instead of sleeping; attempt 1/2/3 get 1×/2×/3× the budget, so a slow machine is not reported as a failure.
- **Stops on risk control**: if Baidu shows a verification challenge, the run stops and hands the window back to you. It never tries to bypass it.
- **Resumable**: purchased / linked / transferred are recorded separately, so repeat calls never re-buy or re-transfer.
- **Purchase de-duplication**: owned contracts are read before buying, so materials the account already has are skipped.

## Known limitations

- The cart must be empty before a purchase starts; otherwise the run refuses and says why.
- Some materials are delivered as a **folder containing the file**, not a single file — open the folder to get the video.
- Some free materials are encrypted archives; the extraction password comes from the WeChat account 「影视飓风MediaStorm」 by replying 「素材密钥」. The plugin cannot obtain it.
- Baidu captchas are never solved automatically.
- Throughput is roughly 7–20 seconds per item depending on Baidu; 161 items take about 18–50 minutes.

## Data and permissions

- Talks only to `ysjf.com`, `api.ysjf.com` and `pan.baidu.com`.
- Uses a dedicated browser profile directory (`profileDir`, default `~/.dsh/ysjf-cart-profile`); the session lives there.
- With `mode=password`, the phone number and password are written to `~/.dsh/.credentials.yaml` — a **plaintext YAML file, not encrypted**. Pass `remember: false` to skip storing them.
- Progress is kept in `~/.dsh/ysjf-cart-state.json`; deleting it resets progress.

## Configuration

```yaml
- id: ysjf-cart
  name: 'dsh-plugin-ysjf-materialdownload'
  config:
    profileDir: 'C:\path\to\browser-profile'
    headless: true
    pageTimeoutMs: 30000      # per page load
    actionTimeoutMs: 20000    # per step
```

## Licence

MIT
