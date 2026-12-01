# ysjf-download 使用说明

影视飓风素材批量下载工具。买下整个合集 → 取每条素材的百度网盘链接 → 转存到以合集命名的网盘文件夹。

命令行运行，**不需要 AI 参与**，一批跑完只花几分钱。

---

## 一、前置条件

| 要求 | 说明 |
|---|---|
| Node.js | 18 以上（需支持原生 `fetch`） |
| Microsoft Edge | 必须装，工具用它打开页面 |
| 影视飓风账号 | 用于加购和取链接 |
| 百度网盘账号 | 用于接收转存，**需要事先登录** |

> 百度网盘不提供命令行登录，必须在浏览器里登一次，登录态会保存在配置目录里。

---

## 二、安装与首次使用

**方式 A：不安装，直接用**

```bash
npx dsh-plugin-ysjf-materialdownload --help
```

**方式 B：全局安装（推荐，后续命令更短）**

```bash
npm install -g dsh-plugin-ysjf-materialdownload
ysjf-download --help
```

**第一次运行，先登录影视飓风：**

```bash
ysjf-download --login
```

会弹出一个 Edge 窗口，停在影视飓风登录页。扫码或输密码登录后，窗口自动关闭。

需要更长时间操作（比如要拖验证码）就加 `--wait 300`（单位秒，最多 600）。

> **注意**：影视飓风一个账号同时只能有一个会话。在这里登录，会把该账号从你自己浏览器里踢下线。

**再登录百度网盘**：

```bash
ysjf-download --open https://pan.baidu.com --wait 300
```

会弹出同一个配置目录的浏览器窗口，登录百度后等窗口自动关闭（或提前关掉）。

> 工具**不会碰百度账号密码**，只使用这个配置目录里已有的登录态。
> 这个窗口和你日常用的浏览器互不影响。
> 如果你在 DSH 里装了这个插件，`ysjf_sign_in` 工具登录的也是同一个目录。

---

## 三、基本用法

```bash
ysjf-download <合集URL> --license personal_learning
```

合集 URL 长这样：

```
https://www.ysjf.com/collection/c-000126357888633802752
```

**不带任何范围参数时，会买下并转存整个合集。** 想先小批量试，用 `--first`。

---

## 四、参数一览

| 参数 | 作用 | 默认 |
|---|---|---|
| `--license <id>` | 授权方式：`personal_learning` / `personal_commercial` / `enterprise_commercial` | `personal_learning` |
| `--first <n>` | 只处理合集前 n 条 | 全部 |
| `--random <n>` | 随机抽 n 条 | — |
| `--limit <n>` | 本次运行最多转存 n 条 | 不限 |
| `--resume` | 续跑上次选中的那批 | — |
| `--retry-failed` | 清掉失败标记，重试那些条目 | — |
| `--folder <name>` | 网盘文件夹名 | 合集标题 |
| `--profile <dir>` | 浏览器配置目录 | `~/.dsh/ysjf-cart-profile` |
| `--browser <name>` | 用哪个已装浏览器：`msedge` / `chrome` / `auto` | `auto`（先 Edge 后 Chrome） |
| `--log <path>` | 进度日志路径 | `ysjf-download.log` |
| `--login` | 打开窗口登录影视飓风后退出 | — |
| `--open <url>` | 用同一配置目录打开任意网址（登录百度用） | — |
| `--wait <秒>` | `--login` / `--open` 等待时长 | 180 |
| `--help` | 显示帮助 | — |

### 范围参数的关系

- `--first` 和 `--random` 二选一，都决定「这次选中哪些素材」
- `--resume` 会覆盖上面两个，改用上次已经取过链接的那批
- `--limit` 只是限制本次最多转存几条，不改变选中范围

---

## 五、典型场景

**1. 先试 5 条，确认流程正常**

```bash
ysjf-download <URL> --first 5
```

**2. 整个合集跑完**

```bash
ysjf-download <URL> --license personal_learning
```

合集超过 100 条也没关系，购物车上限会自动分多单。

**3. 跑一半断了，接着跑**

```bash
ysjf-download <URL> --resume --retry-failed
```

`--retry-failed` 会把之前失败的条目重新放回队列。不加的话，已达到重试上限的条目会被跳过。

**4. 换授权方式**

商用授权要花钱，跑之前先确认：

```bash
ysjf-download <URL> --license personal_commercial --first 1
```

---

## 六、输出怎么读

运行时的输出：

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

| 行 | 含义 |
|---|---|
| `order N (id)` | 下单成功，N 条，订单号 |
| `links N` | 取到 N 个网盘链接 |
| `ok 名称 (ms)` | 单条转存成功，括号内耗时 |
| `FAILED 名称: 原因` | 单条失败，原因会写清楚 |
| `done: 15/15, left 0` | 已转存/总数，剩余数 |

结束时还会打印一行 JSON，方便脚本调用判断：

```json
{"ok":true,"transferred":15,"total":15,"remaining":0,"riskStop":false,"failed":0,"elapsed":159,"log":"ysjf-download.log"}
```

**退出码**：`0` 成功；`1` 有失败或被风控中断。

---

## 七、出问题怎么办

| 现象 | 原因 | 处理 |
|---|---|---|
| `not signed in` | 影视飓风会话失效 | 跑一次 `ysjf-download --login` |
| `landed in 【全部文件】 instead of 【样片日记-xx】` | 没进到目标文件夹 | 检查网盘里是否有同名文件夹，重试该条 |
| `verification challenge` | 百度要滑块/短信验证 | 打开配置目录的浏览器手动完成验证，再 `--resume` |
| `连续 3 条转存失败…已停止` | 疑似风控或页面变化 | 同上，处理后在日志时间点续跑 |
| `save button did not appear` | 页面加载慢或被遮挡 | 默认会自动重试 3 次，超时预算逐次放大 |
| `destination folder not found` | 网盘文件夹列表里没有目标 | 先在网盘主页手动建一个同名文件夹 |

**日志**：所有输出同时写进 `ysjf-download.log`（可用 `--log` 改名），失败时还会在工作目录留一张 `failure-dialog.png` 截图。

---

## 八、耗时与成本

| 环节 | 耗时 |
|---|---|
| 下单（100 条以内） | 约 30 秒 |
| 取链接 | 约 0.2 秒/条（走接口） |
| 转存 | 约 4–7 秒/条 |

一条素材大约 5–7 秒，155 条约 15–20 分钟。

**成本**：命令行运行不消耗模型 token。只有你让 AI 帮你启动/看结果时才有对话成本，一次通常几分钱。

---

## 九、已知限制

1. **只支持 Edge**。工具用 `channel: msedge` 驱动系统已装的 Edge，不下载浏览器。
2. **百度风控不会自动处理**。滑块和短信验证必须人工完成。
3. **部分素材是文件夹包**。影视飓风有些分享是「一个剪辑一个文件夹」，转存后在合集文件夹里看到的是子文件夹，需要进去取 .mov。
4. **部分免费素材加密**。解压密码要关注公众号「影视飓风MediaStorm」回复「素材密钥」获取。
5. **单会话限制**。影视飓风一个账号只能有一个活跃会话，你在别处登录会让正在跑的任务中断。
6. **不要同时跑两个**。两个进程会抢同一个浏览器配置目录和进度文件。

---

## 十、进度文件

进度保存在 `~/.dsh/ysjf-cart-state.json`，按合记录：

- 哪些已购买
- 哪些已取到链接
- 哪些已转存
- 哪些失败、失败原因

**删掉这个文件等于重置所有进度**，但不会影响网盘里已有的文件。

想单独重置某个合集，编辑该文件删掉对应 `downloads.<合集ID>` 即可。
