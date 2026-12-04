# 多平台音源插件方案（基于 Coda 接口调研）

> **[已过时] 本文仅作历史记录。实施请以 [docs/platforms/README.md](platforms/README.md) 为准。**
>
> 本文早期基于“`ctx.http` 拿不到响应头、`ctx.crypto` 没有 SHA1”的错误前提写成。经核对 `host/index.mjs` 与 `plugin-format.md`：
> `ctx.http.get/post/request` 返回 `{ status, headers, data }`，可读 `Set-Cookie`；`ctx.crypto.sha1` 存在。
> 因此网易云/QQ/B 站/咪咕/波点的扫码登录、咪咕 `pacmtoken` 均可实现；汽水也改为“部分可行”（搜索 + 分享页直链）。
> 下文标“登录受限/阻塞/暂缓”的段落已作废。

- 调研对象：<https://github.com/Wow-CaiCai/Coda>（commit `6bcc56c`）
- 调研范围：`Sources/Coda/Core/API/` 下的平台接口实现（Swift）
- 目标：在 Pomelo PM v1 插件环境中，为各平台分别落地音源插件
- 日期：2026-12-04

> 许可提醒：Coda 及其波点实现来源（Mintcolour）均为 AGPL-3.0。本方案只提取协议事实（域名、路径、参数、签名规则），不复制其 Swift 代码；插件用 TypeScript 独立实现，避免许可证传染。

---

## 1. 结论速览

| 平台 | 主要接口形态 | 签名 / 加密 | 登录 | 可行性 | 优先级 |
|---|---|---|---|---|---|
| 网易云音乐 | `weapi` / `eapi`（music.163.com、interface.music.163.com） | eapi AES-128-ECB + MD5（PM 可做；weapi 的裸 RSA 不做） | 扫码可用（响应头可读 `MUSIC_U`） | 可行 | P1 |
| QQ 音乐 | `c.y.qq.com` 旧 CGI + `u.y.qq.com/cgi-bin/musicu.fcg` | 读接口无请求签名；`g_tk = hash5381(skey)` | Cookie 导入；扫码受宿主重定向限制，暂不可做 | 可行（Cookie 登录） | P2 |
| 酷狗音乐 | 已在 `src/kugou`、`src/kugou-concept` 实现 | 已完成 | 已完成 | 已上线，维护 | — |
| 波点音乐 | `bd-api.kuwo.cn` + `mlyric.kuwo.cn` | `sign = MD5("kuwotest" + 排序后的 query + path)` | 扫码，token 走 JSON 响应 | 可行 | P1 |
| 汽水音乐 | `api.qishui.com` + 分享页 | 搜索/分享页免签；目录接口需签名 | 不做登录 | **部分可行**（搜索/取链/歌词） | P1 |

结论：优先做千千、酷我、咪咕、B 站、波点、汽水（匿名链路完整），再做网易云、QQ、酷狗维护。详见 [platforms/README.md](platforms/README.md)。

---

## 2. 本项目环境约束（决定方案边界）

摘自 [plugin-format.md](plugin-format.md) 与 [host/index.mjs](host/index.mjs)：

1. **QuickJS，单文件 IIFE（es2020）**，无 DOM / Node / npm 运行时；插件总大小 ≤ 5MB。
2. **`ctx.http` 统一返回 `{ status, headers, data }`**（`get/post/request` + `responseType`），可读取 `Set-Cookie` 等响应头。
3. **`ctx.crypto` 提供 `md5` / `sha1` / `aesEncrypt` / `aesDecrypt` / `rsaEncrypt(Hex)`**，Base64 可纯 JS 实现。
4. 默认 20s HTTP 超时、5MB 单响应；方法级超时 30s/45s/60s。
5. 登录凭证只读（`ctx.auth`），由宿主持久化；插件不得写入 `settings`。
6. 每个平台单独插件：`ctx.auth` 是单账号维度，多平台合一会导致账号体系冲突；单插件也更利于失败隔离与体积控制。

**直接影响**：网易云、QQ 的扫码登录都需要从 `Set-Cookie` 拿凭证，现已可通过 `ctx.http` 的响应头读取；波点扫码凭证在 JSON body 中，不受影响。

---

## 3. 各平台接口信息

### 3.1 网易云音乐

- 域名：
  - `https://music.163.com`（`/api/*`、`/weapi/*`）
  - `https://interface.music.163.com`（`/eapi/*`）
- 请求头：桌面 UA + `Referer: https://music.163.com/`；Cookie 至少 `os=pc; appver=2.9.7`，登录态核心是 `MUSIC_U`，写操作还需 `__csrf`。
- 加密：
  - **weapi**：JSON → AES-128-CBC（key `0CoJUm6Qyw8W8jud`，IV `0102030405060708`）→ 再用随机 16 字节 secretKey 做一轮 AES-CBC；secretKey 用平台固定 RSA 公钥加密得到 `encSecKey`。可用 `ctx.crypto.aesEncrypt` + `rsaEncryptHex` 实时生成，也可预置一组固定 secretKey/encSecKey。
  - **eapi**：`AES-128-ECB(key="e82ckenh8dichen8")`，明文为 `path-36cd479b6b5-json-36cd479b6b5-md5("nobody"+path+"use"+json+"md5forencrypt")`，输出需转成大写 hex；payload 内还要带 `header`（os/appver/deviceId/requestId 等）。

| 能力 | 方法 / 路径 | 关键参数 |
|---|---|---|
| 搜索（单曲/专辑/歌手/歌单） | eapi `/api/cloudsearch/pc` | `s`、`type`（1/10/100/1000）、`limit`、`offset` |
| 取链 | eapi `/api/song/enhance/player/url/v1` | `ids: "[id]"`、`level`、`encodeType: "flac"`；返回 `data[0].url`、`freeTrialInfo` |
| 歌词 | eapi `/api/song/lyric/v1`（回退 `/api/song/lyric`） | `id`、`lv/tv/rv/kv` 等 |
| 歌曲详情 | eapi `/api/v3/song/detail` | `c: "[{id}]"` |
| 歌单详情 | eapi `/api/v6/playlist/detail` | `id`、`n`、`s` |
| 专辑详情 | eapi `/api/v1/album/{id}` | — |
| 歌手详情 / 作品 | eapi `/api/v1/artist/{id}`、`/api/artist/albums/{id}` | `limit`、`offset` |
| 榜单 | eapi `/api/toplist`；详情复用 `/api/v6/playlist/detail` | — |
| 推荐歌单 | eapi `/api/personalized/playlist`、`/api/v1/discovery/recommend/resource` | `limit` |
| 每日推荐 | eapi `/api/v3/discovery/recommend/songs` | 登录后可用 |
| 精品歌单标签/列表 | eapi `/api/playlist/highquality/list` | `cat`、`limit`、`lasttime` |
| 评论 | weapi `/api/v1/resource/comments/R_SO_4_{id}` | `limit`、`offset`、`before`（Coda 未覆盖，需自行补） |
| 扫码登录 | eapi `/api/login/qrcode/unikey`、`/api/login/qrcode/client/login` | `type: 3`；**凭证在 Set-Cookie** |
| 手机号登录 | api `/api/w/login/cellphone` | 需短信验证码；**凭证在 Set-Cookie** |
| 播放上报 | `clientlog3.music.163.com` | 非必要，PM 可选 `reportPlay` |

质量映射：

| PM | 128k | 320k | flac | flac24bit |
|---|---|---|---|---|
| 网易云 `level` | `standard` | `exhigh` | `lossless` | `hires` |

要点与风险：

- 未登录即可搜索、播放免费曲；VIP/版权曲会返回空 URL 或 `freeTrialInfo`（试听片段），插件应如实标记而不是伪装完整曲目。
- 登录只能先做 **Cookie 导入**（`MUSIC_U` + `__csrf`）。`loginRefresh` 依赖 `/api/login/token/refresh` 的 `Set-Cookie`，当前宿主无法接收，续期只能「校验旧 Cookie，失效则要求重新导入」。
- 评论接口 Coda 没有实现，需要按公开的 `R_SO_4_{id}` 规则补。

---

### 3.2 QQ 音乐

- 域名：
  - `https://c.y.qq.com`（旧版 CGI，搜索/歌词/歌单详情）
  - `https://u.y.qq.com/cgi-bin/musicu.fcg`（模块化 POST，取链/专辑/歌手/榜单）
  - CDN：`https://ws.stream.qqmusic.qq.com/`、`https://dl.stream.qqmusic.qq.com/`
- 读接口**没有请求签名**；需要 `Referer: https://y.qq.com/`、桌面 UA。登录态核心 Cookie：`uin`、`skey`、`p_skey`、`qqmusic_key`；`g_tk = hash5381(skey)`（纯 JS 位运算，无需加密库）。
- 只有歌单增删等写操作需要 `qmweb-sign`（含 SHA1），PM v1 没有写歌单能力，**不需要实现**。

| 能力 | 方法 / 路径 | 关键参数 |
|---|---|---|
| 搜索单曲 | `GET /soso/fcgi-bin/search_for_qq_cp` | `format=json`、`w`、`n`、`p`、`t=0` |
| 搜索专辑 | 同上 `t=8`；失败回退 musicu `search_type=2` | — |
| 搜索歌手 | musicu `music.smartboxCgi.SmartBoxCgi/GetSmartBoxResult`，回退 `smartbox_new.fcg` | `key`、`type=1` |
| 取链 | musicu：`CDN.SrfCdnDispatchServer/GetCdnDispatch` + `music.vkey.GetVkeyServer/CgiGetVkey` | `guid`、`songmid[]`、`filename`、`br`、`uin`、`loginflag` |
| 歌词 | `GET /lyric/fcgi-bin/fcg_query_lyric_new.fcg` | `songmid`、`format=json`、`nobase64=1`、`g_tk=5381` |
| 歌单详情 | `GET /qzone/fcgi-bin/fcg_ucc_getcdinfo_byids_cp.fcg` | `disstid`、`onlysong=0`、`type=1` |
| 专辑歌曲 | musicu `music.musichallAlbum.AlbumSongList/GetAlbumSongList` | `albumMid`、`begin`、`num=100` |
| 歌手歌曲/专辑 | musicu `musichall.song_list_server/GetSingerSongList`、`music.musichallAlbum.AlbumListServer/GetAlbumList` | `singerMid`、`begin`、`num` |
| 榜单列表/详情 | `GET /soso/fcgi-bin/fcg_myqq_toplist.fcg`、`/soso/fcgi-bin/fcg_v8_toplist_cp.fcg` | `topid`、`page`、`num` |
| 评论 | `GET /base/fcgi-bin/fcg_global_comment_h5.fcg` | `cid=205360772`、`reqtype=2`、`topid=数字 songid`、`pagenum` |
| 推荐歌单 | musicu `music.playlist.PlaylistSquare/GetRecommendFeed` | 登录后个性化更完整 |
| 每日推荐/电台 | musicu `GetDailySong` / `pf.radiosvr` | 需登录 |
| 扫码登录 | `ssl.ptlogin2.qq.com/ptqrshow` → `ptqrlogin` → `check_sig` | `ptqrtoken=hash33(qrsig)`；**skey 在 Set-Cookie** |

质量映射（文件名 `BR{songmid}{media_mid}.{ext}`）：

| PM | 128k | 320k | flac | flac24bit |
|---|---|---|---|---|
| QQ `br` | `M500`（mp3） | `M800`（mp3） | `F000`（flac） | `RS01`（flac） |

要点与风险：

- 免费曲未登录（`uin=0`）也能取到 vkey；VIP 音质需要登录 Cookie。
- CDN 对 `Referer`/`UA` 敏感，`getMediaSource` 应一并返回请求头，避免 403。
- 登录先做 Cookie 导入；扫码需要 `Set-Cookie`，等宿主支持后再加。
- QQ 风控会返回 `code=2001`，搜索需要按 Coda 的做法准备 `smartbox_new` / 旧 CGI 兜底。

---

### 3.3 酷狗音乐（已实现，作为参照）

现有 [src/kugou](src/kugou) 与 [src/kugou-concept](src/kugou-concept) 已覆盖 14 个标准能力、登录、推荐位、播放上报，且 `kg` 共享曲目身份。

Coda 的酷狗实现额外包含：云盘列表/上传、播放历史上报、VIP 信息、关注歌手、新专辑、歌手列表等。这些大多属于写操作或宿主没有入口的能力，**不建议移植**；可把 Coda 当作接口参数变更的交叉验证来源，例如：

- 搜索：`mobilecdn.kugou.com/api/v3/search/{song,singer,album,special}`
- 网关取链：`gateway.kugou.com/v5/url`、登录态 `tracker/v5/url`
- 歌词：`lyrics.kugou.com/search` + `/download`
- 榜单：`mobilecdn.kugou.com/api/v3/rank/{list,song}`

---

### 3.4 波点音乐（Kuwo Bodian）

- 域名：`https://bd-api.kuwo.cn`；歌词 `https://mlyric.kuwo.cn`。
- 必备请求头：`User-Agent: Dart/3.3 (dart:io)`、`plat: win`、`channel: W1`、`ver: 1.1.7`、`svrver: 13`、`brand: Windows`、`net: wifi`、`devid/qimei36: <32位随机>`、`Content-Type: application/json`。
- 签名（所有 `signed` 接口）：
  1. query 追加 `uid`、`token`（未登录为 `-1` / 空串）；
  2. 追加毫秒 `timestamp`；
  3. `sign = MD5("kuwotest" + 对 formEncode(query) 仅保留 ASCII 字母数字并排序 + (body 非空时 MD5(body+"kuwotest")) + path)`；
  4. 把 `sign` 追加回 query。
  - 全部可用 `ctx.crypto.md5` 完成，不需要额外算法库。

| 能力 | 方法 / 路径 | 关键参数 |
|---|---|---|
| 搜索单曲/歌单/专辑/歌手 | `/api/search/music/list`、`/api/search/playlist/list`、`/api/search/album/list`、`/api/search/artist/list` | `key`、`pn`、`rn` |
| 热搜 | `/api/search/hotWord` | — |
| 取链 | `/api/play/music/v2/checkRight` → `/api/play/music/v2/audioUrl` | `musicId`、`freeSign`、`format`、`br`、`devId` |
| 歌词 | `mlyric.kuwo.cn` `/mobi.s` | `base64` 编码的 `musicId` 等参数 |
| 歌单详情 | `/api/service/playlist/info/{id}` + 分页曲目 | `source`（4 公开 / 5 自建 / 6 专辑） |
| 专辑 / 歌手 | `/api/service/album/info`、`/api/service/artist/info` 及作品分页 | — |
| 榜单 | `/api/service/home/bangNew`；详情 `/api/service/bang/{id}/musics` | `pn`、`rn` |
| 推荐 | `/api/service/home/index`、`/api/service/home/aiPlaylistDetail`、收藏列表 `/api/service/collect/7/list` | `userId`、`fromUid` |
| 评论 | `/api/comments/v3/hot`、`/api/comments/v3/new` | `moduleType=2`、`moduleId`、`pn`、`rn=30` |
| 扫码登录 | `/api/ucenter/login/qrCode` → 轮询 `/api/ucenter/login/qrCodeStatus` → `/api/ucenter/users/login` | `authType=10`、`qrCode`；token 在 JSON |
| 播放上报 | `/api/playlist/history/add` | `sourceType=1`、`items[].sourceId` |

质量映射：

| PM | 128k | 320k | flac | flac24bit |
|---|---|---|---|---|
| 波点 | `mp3` / `128kmp3` | `mp3` / `320kmp3` | `flac` / `2000kflac` | `flac` / `2000kflac` |

要点与风险：

- 扫码全流程无需响应头，是当前宿主条件下**体验最好的登录方式**。
- `checkRight` 可能返回区域限制、仅试听、无版权，需要映射为友好错误或返回 `null`。
- `devid` 由插件生成并缓存在 `ctx.cache`，不要每次请求变化。
- 接口无公开文档，参数可能随客户端版本变化，需集中封装方便热修。

---

### 3.5 汽水音乐（暂缓）

接口形态：

- PC 端 `https://api.qishui.com/luna/pc/*`，App 端 `https://beta-luna.douyin.com`，`aid=386088`、`app_name=luna_pc`。
- 扫码登录走 passport（`passport_jssdk`），二维码状态与 Cookie 依赖 `Set-Cookie` 和 passport 风控参数。
- 搜索、歌单、评论、播放均要求 SodaM 签名（`a_bogus`/`msToken` 体系）。

阻塞点（按严重程度）：

1. **签名依赖外部服务**：Coda 把签名委托给 `http://103.236.75.83:8899/sign` 这类私有服务，属于不可控第三方；PM 插件不能内置 Node 原生库，也没有可信签名源。
2. **音频加密**：播放地址是 MP4 容器，`mdat` 按 sample 做 AES-CTR 加密，需要下载完整文件、解析 `senc/tenc` 后解密。PM 插件只能返回 URL，无法解密或代理。
3. **登录风控**：passport 需要 JS 验证与设备参数，且凭证依赖 `Set-Cookie`。

结论：仅靠 PM v1 插件无法交付可用播放。若未来要做，需宿主提供「签名代理」或「音频下载/解密管线」，不建议作为近期目标。

---

## 4. 插件落地设计

### 4.1 目录与构建

沿用现有酷狗的结构，一平台一目录、一平台一产物：

```
src/netease/        index.ts  api.ts  crypto.ts  map.ts
src/qq/             index.ts  api.ts  crypto.ts  map.ts
src/bodian/         index.ts  api.ts  crypto.ts  map.ts
src/kugou/          已存在
src/kugou-concept/  已存在
```

- `scripts/build.mjs <目录名>` 直接复用；`npm run build` 增加对应目标。
- 加密/签名只放 `crypto.ts`：网易云 eapi/weapi、QQ `hash5381`、波点 `sign`。
- 字段映射放 `map.ts`：平台原始 JSON → PM `Track/Sheet/Artist/Album/Comment`，时长统一为秒，金额/播放量转 number。
- 不跨插件共享代码文件，允许少量重复：单文件打包与失败隔离优先，避免为共享抽包引入构建复杂度。

### 4.2 插件声明草案

| 项目 | 网易云 | QQ 音乐 | 波点音乐 |
|---|---|---|---|
| 插件 id | `pm.source.netease` | `pm.source.qq` | `pm.source.bodian` |
| source key | `ne` | `qq` | `bd` |
| idSpace | `shared` | `shared` | `shared` |
| 曲目 id | 数字 `songId` 字符串 | `songmid` | 数字 `musicId` |
| 音质 | 四档 | 四档 | 四档（flac24bit 回落 flac） |
| 登录 | Cookie 导入 | Cookie 导入（扫码待宿主） | 扫码 |
| 标准能力 | 14 项 | 14 项 | 14 项 |
| 可选能力 | `getRecommend`、`reportPlay`（可选） | `getRecommend` | `getRecommend`、`reportPlay` |
| 搜索 tab | 全部 | 全部 | 全部 |

`shared` 命名空间使用业界通用 key，便于与其它公开插件合并同一首曲目；`id` 必须使用平台稳定主键，不要拼接展示字段。

### 4.3 能力映射要点

- **getMediaSource**：按「目标音质 → 逐级降级」取链；返回 `{ url, headers }`。QQ 必须带 `Referer`/`UA`；网易云与波点通常直链可用。URL 有有效期，按 `track.id + quality` 缓存 60 秒左右。
- **getLyric**：统一转 LRC 文本；QQ 的 `trans` 是 Base64，需要解码后作为 `translation`；波点/网易云返回逐行或逐字歌词时只保留 LRC 主歌词。
- **getMusicInfo**：优先单曲详情接口；拿不到时用搜索结果兜底，保证 `id` 不变。
- **getTopLists**：网易云、QQ 返回分组；波点返回单个「波波排行榜」列表。
- **getRecommendSheetTags / getRecommendSheetsByTag**：网易云使用精品歌单分类（标签可内置静态表 + `highquality/list`）；QQ 用 `PlaylistSquare` 分类；波点用首页模块。
- **getRecommend**：网易云「每日推荐 + 推荐歌单」；QQ「推荐歌单 + 登录后每日推荐/电台」；波点「首页模块 + 最近收听 + 我的收藏」。
- **importMusicSheet / importMusicItem**：解析各平台分享链接中的 id，再复用详情接口；无法识别时返回空数组/`null`，不要抛错。
- **分页与超时**：`getMusicSheetInfo` 60s，批量拉取要限制页大小（网易云 500、QQ 100、波点 100），并做页数上限与去重。

### 4.4 登录设计

| 平台 | 方案 | credentials | 续期 |
|---|---|---|---|
| 网易云 | `form`：粘贴浏览器 Cookie | `{ cookie, musicU, csrf }` | 校验 `/api/nuser/account/get`；失效抛 `AUTH_EXPIRED`，提示重新导入 |
| QQ | `form`：粘贴 y.qq.com Cookie | `{ cookie, uin, skey, gtk }` | 校验用户信息接口；失效重新导入 |
| 波点 | `qr`：`loginStart` 返回二维码 URL，`loginPoll` 取 token | `{ userid, token }` | 401 时抛 `AUTH_EXPIRED`，重新扫码 |
| 酷狗 | 现有实现 | — | — |

实现要求：

- Cookie 字段用 `secret: true`；任何日志、错误信息都要脱敏。
- 未登录时不要抛 `AUTH_REQUIRED` 阻断搜索/取链；只有明确需要账号的入口（每日推荐、我的歌单）才要求登录。
- 网易云/QQ 的扫码登录等宿主支持响应头后再加，避免做半套流程。

---

## 5. 分阶段实施

### 阶段 0：公共准备

- 新增 `src` 下三个平台目录与构建入口。
- 抽每平台内部的 `request()`：统一 UA/Referer、超时、错误映射、脱敏日志。
- 用 `host/index.mjs` 跑通假数据；补 `check.mjs` 声明校验。

验收：`npm run build:netease`、`npm run check` 通过，空实现可被宿主加载。

### 阶段 1：网易云（P1）

范围：14 个标准能力 + `getRecommend` + Cookie 登录；`reportPlay` 可选。

验收：

- 匿名搜索、免费曲取链、歌词、歌单/专辑/歌手/榜单/评论可用。
- eapi/weapi 两种加密均通过真实接口验证；VIP 曲正确返回试听或空。
- Cookie 失效返回 `AUTH_EXPIRED`，导入后可播放会员音质。

### 阶段 2：QQ 音乐（P1）

范围：14 个标准能力 + `getRecommend` + Cookie 登录。

验收：

- 匿名搜索与免费曲取链可用；`M500/M800/F000/RS01` 四档映射正确。
- CDN 播放带正确 `Referer`/`UA`；歌词翻译正常返回。
- Cookie 导入后会员音质、我的歌单可用；`g_tk` 计算与写接口无关，不引入 SHA1。

### 阶段 3：波点音乐（P2）

范围：14 个标准能力 + `getRecommend` + 扫码登录 + `reportPlay`。

验收：

- `sign` 与真实请求一致（含 POST body 场景）；`devid` 稳定。
- 扫码全流程可用；`checkRight` 的试听/区域限制能正确提示。
- 榜单、首页推荐、评论分页可用。

### 阶段 4：汽水音乐（暂缓，仅预研）

- 输出宿主能力需求清单（签名代理、音频解密），不进入编码。
- 若宿主决定支持，再单独立项，避免污染现有插件。

---

## 6. 建议的宿主侧改动（按收益排序）

> 以下 1、2 已在宿主实现，保留原文作历史记录；实际 API 见 `docs/plugin-format.md`。

1. **暴露响应头 / Set-Cookie**（收益最高）——**已完成**
   - 实际实现：`ctx.http.get/post/request` 返回 `{ status, headers, data }`，`set-cookie` 为 `string[]`，支持 `redirect: 'manual'`。
   - 已可覆盖：网易云扫码与 token 续期、QQ 扫码、汽水 passport 的 Cookie 处理。
2. **`ctx.crypto.sha1`**（低优先）——**已完成**
   - 仅 QQ 歌单增删、部分平台签名需要；PM v1 无写歌单能力，可暂不做。
3. **音频代理/解密管线**（仅为汽水）
   - 需要下载、AES-CTR 解密、临时文件托管；成本高，不建议为单一平台引入。

---

## 7. 风险与约束

- **许可证**：Coda / Mintcolour 为 AGPL-3.0。只参考协议事实，独立实现；不复制 Swift 源码、注释、常量表以外的大段逻辑。
- **接口稳定性**：均为非官方接口，随时可能改参数或加风控。每个平台把域名、路径、签名集中在一个文件，便于快速发版；`update.log` 记录变更。
- **账号与版权**：VIP 音质、试听片段、区域限制必须如实呈现；不绕过付费墙，不缓存完整音频。
- **凭证安全**：Cookie/token 只放 `ctx.auth`，不写 `settings`、不打印明文；错误 body 截断前先脱敏。
- **性能**：宿主串行调用 + 方法级超时，批量分页要有页数上限、去重与缓存；避免在顶层发起网络请求。
- **体积**：三套插件各自打包，重复工具函数可接受；单产物控制在 100KB 级，远离 5MB 上限。

---

## 8. 交付清单

- [ ] `docs/platform-plugin-plan.md`（本文）
- [ ] `src/netease/*` + 构建/自检脚本入口 + 真实接口冒烟记录
- [ ] `src/qq/*` + 同上
- [ ] `src/bodian/*` + 同上
- [ ] 宿主能力需求说明（响应头 / SHA1 / 音频管线）
