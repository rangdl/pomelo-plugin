# MyGo Music 插件生态调研与多平台落地方案

> **[已过时] 本文仅作历史记录。实施请以 [docs/platforms/README.md](platforms/README.md) 为准。**
>
> 下文第 1 节“PM v1 硬约束”中的“无响应头 / 无 SHA1 / 扫码不可做”是错误结论，已在
> [platforms/README.md](platforms/README.md#1-对早期文档的更正必须以此为准) 更正：
> `ctx.http` 返回 `{ status, headers, data }`，`ctx.crypto.sha1` 存在，扫码登录可实现；
> 汽水也由“阻塞”改为“部分可行”。QQ 扫码仍受宿主重定向限制，改用 Cookie 导入（见 `platforms/qq.md`）。

- 调研对象：MyGo Music 官方插件目录 <https://music.egoist.dev/plugins/> 及 GitHub 上 `mygo-music-*` 仓库（114 个搜索结果，目录页展示 45 个条目）
- 调研方式：下载各平台代表插件的 `plugin.json` 与 `index.js`，提取域名、路径、参数、签名、登录与播放链路
- 关联文档：[platform-plugin-plan.md](platform-plugin-plan.md)（基于 Coda Swift 实现的网易云/QQ/波点/汽水调研）
- 日期：2026-12-04

> 说明：MyGo 插件可以直接 `fetch`、读取响应头、起本机进程；Pomelo PM v1 通过 `ctx.http` 也能拿到 `{ status, headers, data }`（含 `set-cookie` 数组、`redirect: 'manual'`），但不能起进程。因此「MyGo 能做」不等于「PM 能做」，下文逐项标注。

---

## 1. MyGo 插件模型与 PM v1 的差异

MyGo 的 `plugin.json` 关键字段：

| 字段 | 含义 | 对 PM 的影响 |
|---|---|---|
| `playback: "stream"` | 插件返回音频直链 | PM 等价，可移植 |
| `playback: "remote"` | 通过 Spotify Connect 等远程设备播放 | PM 无对应能力，不可移植 |
| `permissions.network` | 允许访问的域名白名单 | PM 无域名白名单，无影响 |
| `permissions.process` | 允许启动的本机程序（ffmpeg/yt-dlp/soloist/helper） | **PM 不能起进程，相关插件播放链路直接阻塞** |
| `settings` | 插件设置项 | 对应 PM `declaration.settings` |
| `navigation` | 侧边栏页面 | PM 无自定义导航，只能映射到标准能力 |

MyGo 运行时还提供：`host.crypto`（含 AES-ECB）、`host.storage`（PM 对应 `ctx.storage`）、`host.signInPrompt({ qr })`、`fetch` 的完整响应头（`res.headers.getSetCookie()`，PM 对应 `headers['set-cookie']` 数组）。

PM v1 的真实约束（已核对 `host/index.mjs` 与 `plugin-format.md`）：

1. `ctx.http.get/post/request` 返回 `{ status, headers, data }`，**可以读响应头 / `Set-Cookie`**（多值时为数组）。
2. `ctx.crypto` 提供 `md5` / `sha1` / AES-CBC / AES-ECB / RSA(PKCS#1)，**没有裸 RSA**（weapi 因此不做）。
3. 不能起进程、不能本地监听端口、不能下载并解密音频（YTM/Spotify/Apple 因此阻塞）。
4. 一个插件一份 `ctx.auth`，多平台合并会导致账号体系冲突。
5. `ctx.storage` 提供按插件隔离的持久化 KV（同步、跨重启），可替代 MyGo 的 `host.storage`。
6. 支持 `redirect: 'manual'` 拦截 3xx；`responseURL` 为最终地址。QQ 扫码仍受平台风控限制，优先用 Cookie 导入（见 `platforms/qq.md`）。

---

## 2. 平台总览（按可移植性排序）

| 平台 | 代表仓库 | 播放链路 | 关键依赖 | PM 判定 | 优先级 |
|---|---|---|---|---|---|
| 酷狗（标准/概念） | `bitbyte404/mygo-music-kugou-lite` | 直链 | 无 | 已有，补 3 项 | 维护 |
| 网易云 | `sogud/mygo-music-netease` | 直链 | eapi 加密 + 登录 Cookie | 可行（登录受限） | P1 |
| QQ 音乐 | `Lorpaves/mygo-music-qqmusic` | 直链（vkey） | 登录 Cookie / 微信扫码 | 可行（匿名 128k） | P1 |
| 千千音乐 | `hhym/mygo-music-qianqian-plugin` | 直链 | 仅 MD5 签名 | 可行，成本最低 | P2 |
| 酷我音乐 | `hhym/mygo-music-kuwo-plugin` | 直链 + anti 兜底 | 微信 OAuth（可改用 Cookie） | 可行（匿名） | P2 |
| 波点音乐 | `amqsy/mygo-music-bodian` | 直链 | 扫码 token 在 JSON | 可行（可完整扫码） | P2 |
| Bilibili | `GentleM4dman/mygo-music-bilibili` | DASH 音轨直链 | WBI 签名、buvid3；HE-AAC 需 ffmpeg | 可行（匿名 AAC） | P3 |
| 咪咕音乐 | `Maker-World/MygoMusicMigu` | 直链 | 自定义 XOR 加解密 | 可行（匿名标准音质） | P3 |
| 汽水音乐 | `lane128/mygo-music-qishui` | native helper 解密 | `bin/qishui-helper-*` | 阻塞 | 暂缓 |
| YouTube Music | `egoist/mygo-music-youtube-music` | yt-dlp + ffmpeg | 进程、本地服务 | 阻塞 | 暂缓 |
| Spotify | `starriv/mygo-music-spotify` | remote（Soloist） | 本地回调、进程 | 仅元数据，不做 | 暂缓 |
| Apple Music | `LYJW131/mygo-music-apple-music` | bundled Go `amhelper` | 原生 helper、解密 | 阻塞 | 暂缓 |
| 小宇宙/喜马拉雅/Pocket Casts | `shensl4499/...`、`specialhua/...`、`louisgreen0726/...` | 播客直链 | RSS/私有 API | 可做，但属播客类别 | 另立 |
| Subsonic/Ampache/Emby/Jellyfin/fnos | `TexasOct/...`、`benhaotang/...`、`LYJW131/...` | 自建库直链 | 服务器地址 + 账号 | 可做，但属自建库类别 | 另立 |
| 李志/本地歌词/下载聚合 | `djyde/mygo-lizhi`、`AdkinsHan/...`、`yunforge/...` | 特殊/工具 | 静态数据/本地 | 不建议做音源插件 | — |

---

## 3. 已有插件接口参数对照：酷狗

### 3.1 平台常量与签名

| 项目 | 本地 `src/kugou` | 本地 `src/kugou-concept` | MyGo `kugou-lite` | 结论 |
|---|---|---|---|---|
| appid | `1005` | `3116` | 标准 `1005` / 概念 `3116` | 完全一致 |
| clientver | `20489` | `11440` | 标准 `20489` / 概念 `11440` | 完全一致 |
| Android 盐 | `OIlwieks28dk2k092lksi2UIkp` | `LnT6xpN3khm36zse0QzvmgTZ3waWdRSA` | 同左 | 完全一致 |
| keySalt | `57ae12eb6890223e355ccfcb74edf70d` | `185672dd44712f60bb1736df5a377e82` | 同左 | 完全一致 |
| Web 盐 | `NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt` | 同左 | 同左 | 完全一致 |
| 签名算法 | `md5(盐 + 排序 k=v + body + 盐)` | 同左 | `androidSign` 同左 | 完全一致 |
| 设备 | dfid 随机 24 位，mid 由 guid 的 md5 转十进制，不注册设备 | 同左 | 增加 `/v2/register/dev`（RSA 加密，`rsaN` 分平台） | 差异；两者都可用，MyGo 更接近官方客户端 |
| 架构 | 两个独立插件 | 两个独立插件 | 单插件 + `platform` 设置切换 | 本地拆分更适合 `shared` 身份与失败隔离，保持现状 |

### 3.2 接口对照

| 能力 | 本地实现 | MyGo 实现 | 差异与建议 |
|---|---|---|---|
| 单曲搜索 | `songsearch.kugou.com/song_search_v2`（Web UA） | `gateway.kugou.com/v2/search/song`，`router: complexsearch.kugou.com` | 不同协议族；建议保留现有，新增网关搜索作为兜底 |
| 歌手/专辑/歌单搜索 | `mobilecdn.kugou.com/api/v3/search/{singer,album,special}` | `gateway.kugou.com/v1/search/{type}` | 同上 |
| 歌单详情 | `cloudlist.service.kugou.com/v7/get_all_list` | 同左 | 一致 |
| 歌单曲目 | `pubsongs.kugou.com/v3/get_list_info` | 同左 | 一致 |
| 专辑曲目 | `mobilecdn.kugou.com/api/v3/album/song` | `openapi.kugou.com/v1/album_audio/lite`（`kg-tid: 255`） | MyGo 接口更新，建议作为新兜底 |
| 歌手作品/专辑 | `mobilecdn.kugou.com/api/v3/singer/{song,album}` | 网关签名接口 | 现有可用，暂不动 |
| 榜单 | `mobilecdn.kugou.com/api/v3/rank/{list,song}` | `/v2/interface/index` 等网关接口 | 现有可用 |
| 推荐歌单 | `specialrec.service.kugou.com/v2/special_recommend` | 同左 | 一致 |
| 取链（匿名） | `trackercdn.kugou.com/v5/url` + `/v6/priv_url` | 同左 | 一致 |
| 取链（登录） | `/v1/user_verify` → `/v1/authorization` → `/tracker/v5/url` | 同左 | 一致 |
| 音质 | `128/320/flac/flac24bit` + `privBitrateCap` | 四档 + `/v2/get_res_privilege/lite` 逐曲权限 | 可借鉴权限位裁剪不可播音质 |
| 评论 | `m.comment.service.kugou.com/index.php` | 同左 | 一致 |
| 概念版每日 VIP | **未实现** | `kugouvip.kugou.com/v1/get_union_vip`、`/youth/v1/recharge/receive_vip_listen_song`、`/youth/v1/listen_song/upgrade_vip_reward` | **明确缺失，建议补到 `kugou-concept`** |
| 云盘/关注/写歌单 | 未实现 | 已实现 `/cloudlist.service/*`、`/v4/follow_list` | PM 无对应能力，不移植 |

结论：现有酷狗参数没有过时，签名与平台常量完全对齐。建议只做三件事：

1. `kugou-concept` 增加「每日概念版 VIP」自动领取（设置开关 + 每日一次缓存）。
2. 增加 `/v2/get_res_privilege/lite` 权限查询，提前过滤不可播曲目/音质。
3. 专辑详情增加 `openapi.kugou.com/v1/album_audio/lite` 兜底。

---

## 4. 待建平台方案

### 4.1 网易云音乐（P1）

插件：`pm.source.netease`，source key `ne`，`idSpace: shared`，曲目 id 为数字 `songId`。

| 能力 | 方法 / 路径 | 关键参数 |
|---|---|---|
| 搜索 | eapi `/api/cloudsearch/pc` | `s`、`type`（1 单曲 / 10 专辑 / 100 歌手 / 1000 歌单）、`limit`、`offset` |
| 取链 | eapi `/api/song/enhance/player/url/v1` | `ids: "[id]"`、`level`、`encodeType` |
| 歌词 | eapi `/api/song/lyric/v1`，回退 `/api/song/lyric` | `id`、`lv/tv/rv/kv`；桌面端返回 `yrc` 逐字歌词 |
| 歌曲详情 | eapi `/api/v3/song/detail` | `c: "[{id}]"` |
| 歌单 | eapi `/api/v6/playlist/detail` | `id`、`n`、`s` |
| 专辑 | eapi `/api/v1/album/{id}` | — |
| 歌手 | eapi `/api/v1/artist/{id}`、`/api/artist/albums/{id}` | `limit`、`offset` |
| 榜单 | eapi `/api/toplist` + `/api/v6/playlist/detail` | — |
| 推荐 | eapi `/api/personalized/playlist`、`/api/v1/discovery/recommend/resource`、`/api/v3/discovery/recommend/songs` | `limit` |
| 评论 | weapi `/api/v1/resource/comments/R_SO_4_{id}` | `limit`、`offset`、`before` |
| 扫码登录 | eapi `/api/login/qrcode/unikey`、`/api/login/qrcode/client/login` | `type: 3`；**凭证在 Set-Cookie** |

实现要点：

- eapi 域名用 `interfacepc.music.163.com`；`POST body = params=<大写hex>`；hex 由 `AES-128-ECB(key=e82ckenh8dichen8)` 的 Base64 转换得到（可复用 `src/kugou/crypto.ts` 的 `b64ToHex`）。
- eapi 的 payload 必须内嵌 `header`（`os/appver/deviceId/requestId/mobilename/buildver`），并把 header 同时拼成 `Cookie`。
- 明文为 `path-36cd479b6b5-json-36cd479b6b5-md5("nobody"+path+"use"+json+"md5forencrypt")`。
- 音质映射：`128k→standard`、`320k→exhigh`、`flac→lossless`、`flac24bit→hires`；逐级回退（MyGo 只做了 3 档，可保留第 4 档）。
- 歌词优先桌面 eapi（`yrc` + `tlyric`），失败回退 Web `/api/song/lyric`；PM 只输出 LRC 与翻译。
- 登录：**扫码不可做**（`803` 后从 `Set-Cookie` 取 `MUSIC_U`）。阶段 1 用 `form` 粘贴 Cookie（`MUSIC_U`、`__csrf`），校验 `/api/nuser/account/get`；`loginRefresh` 只能复验，失效抛 `AUTH_EXPIRED`。
- 未登录可搜索与播放免费曲；`freeTrialInfo` 必须如实标记试听。

### 4.2 QQ 音乐（P1）

插件：`pm.source.qq`，source key `qq`，曲目 id 为 `songmid`。

| 能力 | 方法 / 路径 | 关键参数 |
|---|---|---|
| 搜索单曲 | `c.y.qq.com/soso/fcgi-bin/client_search_cp` | `ct=24`、`qqmusic_ver=1298`、`remoteplace=txt.yqq.top`、`t=0`、`aggr=1`、`cr=1`、`catZhida=0`、`p`、`n`、`w`、`g_tk=5381` |
| 搜索歌手 | `/splcloud/fcgi-bin/smartbox_new.fcg` | `key`、`inCharset=utf-8`、`platform=yqq` |
| 取链 | musicu：`music.pf_song_detail_svr/get_song_detail_yqq` + vkey 模块 | `song_mid`；匿名 `vkey.GetVkeyServer/CgiGetVkey`，登录 `music.vkey.GetVkey/UrlGetVkey` |
| 歌词 | `/lyric/fcgi-bin/fcg_query_lyric_new.fcg` | `songmid`；QRC 走 musicu `PlayLyricInfo` |
| 歌单 | `/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg` | `disstid`、`type=1`、`json=1`、`onlysong=0`、`new_format=1` |
| 专辑/歌手/榜单 | musicu 各模块 | `albumMid`、`singerMid`、`topid` |
| 评论 | `/base/fcgi-bin/fcg_global_comment_h5.fcg` | `cid=205360772`、`reqtype=2`、`topid`、`pagenum`；**该接口拒绝账号 Cookie** |
| 登录 | QQ/微信扫码 | `ptqrtoken=hash33(qrsig)`；**凭证在 Set-Cookie** |

实现要点：

- `g_tk = hash5381(skey)`（纯位运算）；读接口不需要请求签名，PM v1 也没有写歌单能力，不需要 SHA1。
- 取链文件名 `BR{songmid}{media_mid}.{ext}`：`M500/M800/F000/RS01`；返回 URL 必须带 `Referer: https://y.qq.com/` 与桌面 UA。
- **匿名只有 128k（M500）**；`M800/F000/RS01` 需要登录 Cookie。这是与 Coda 方案的重要修正。
- 登录先做 Cookie 导入（`uin/qqmusic_uin/qm_keyst/qqmusic_key`，等价于 `skey/p_skey`）；QQ/微信扫码依赖 `Set-Cookie`，等宿主支持响应头后再加。
- 匿名取链用 `uin=0`；登录后 `comm` 需要 `authst/musickey/tmeLoginType`。

### 4.3 波点音乐（P2）

插件：`pm.source.bodian`，source key `bd`，曲目 id 为数字 `musicId`。

| 能力 | 方法 / 路径 |
|---|---|
| 搜索 | `search/music/list`、`search/playlist/list`、`search/album/list`、`search/artist/list` |
| 取链 | `play/music/v2/audioUrl`（`musicId`、`br`、`freeSign`、`devId`）；需要版权校验时先调 `play/music/v2/checkRight` |
| 歌词 | `mlyric.kuwo.cn/mobi.s`（base64 参数） |
| 歌单 | `service/playlist/info/{id}`、`service/playlist/{id}/musicList`、`service/category/...` |
| 专辑/歌手 | `service/album/{id}`、`service/album/music/{id}`、`service/artist/{id}`、`service/artist/music/{id}` |
| 榜单 | `service/home/bangNew`、`service/bang/{id}/musics` |
| 评论 | `api/comments/v3/hot`、`api/comments/v3/new` |
| 扫码 | `ucenter/login/qrCode` → `ucenter/login/qrCodeStatus` → `ucenter/users/login`（`authType: 10`） |

实现要点：

- MyGo 实现**没有签名**，只带 `plat/channel/ver/svrver/brand/net/devid/qimei36` 请求头与 `uid/token` query；Coda 实现带 `MD5("kuwotest"+…)` 签名。两者冲突。
- 建议：**先按无签名实现**；若遇到 403/`sign` 校验错误，再加 Coda 的签名为兜底。签名全部可由 `ctx.crypto.md5` 完成。
- 扫码凭证在 JSON（`ucenter/users/login` 返回 token），不依赖响应头，是 PM 当前唯一能完整扫码的平台。
- `freeSign` MyGo 传空串也能取链；优先尝试空串，失败回退曲目自带的 `freeSign`。
- 音质：`128kmp3 / 320kmp3 / 2000kflac`；`flac24bit` 回落 flac。

### 4.4 千千音乐（P2，最快落地）

插件：`pm.source.qianqian`，source key `qqqm`（避免与 QQ 的 `qq` 冲突），曲目 id 为 `TSID`。

| 能力 | 方法 / 路径 |
|---|---|
| 搜索 | `GET /v1/search`（`word`、`pageNo`、`pageSize`） |
| 首页 | `/v1/index` |
| 歌单 | `/v1/tracklist/list`、`/v1/tracklist/info` |
| 歌手 | `/v1/artist/list`、`/v1/artist/info`、`/v1/artist/song`、`/v1/artist/albumlist` |
| 专辑 | `/v1/album/info` |
| 歌曲详情/歌词 | `/v1/song/info`（返回 lrc） |
| 取链 | `/v1/song/tracklink`（`TSID`、`rate`） |

- Base：`https://api-qianqian.91q.com`；`appid=16073360`；`from=web`；`timestamp` 秒。
- 签名：参数按 key 排序拼成 `k=v&...`，末尾拼固定 `SECRET`，`sign = MD5(raw + SECRET)`。纯 `ctx.crypto.md5`。
- `rate`：`3000`=FLAC、`320`=320k、`128`=128k；返回 `path`、`format`。
- **无登录、无 Cookie、无加密**，是七家里实现成本最低、最稳定的一个，建议作为 P2 首个交付。

### 4.5 酷我音乐（P2）

插件：`pm.source.kuwo`，source key `kw`，曲目 id 为数字 `rid`。

| 能力 | 方法 / 路径 |
|---|---|
| 搜索单曲 | `www.kuwo.cn/search/searchMusicBykeyWord?ft=music` |
| 搜索专辑/歌手 | 同接口 `ft=album` / `ft=artist`；歌单用 `search.kuwo.cn/r.s?ft=playlist` |
| 歌单 | `wapi.kuwo.cn/api/www/playlist/playListInfo` |
| 专辑 | `wapi.kuwo.cn/api/www/album/albumInfo` |
| 歌手 | `wapi.kuwo.cn/api/www/artist/artistInfo`、`artist/artistMusic` |
| 榜单 | `wapi.kuwo.cn/api/www/bang/bang/musicList` |
| 推荐 | `wapi.kuwo.cn/api/www/rcm/index/playlist` |
| 歌词 | `m.kuwo.cn/newh5/singles/songinfoandlrc` |
| 取链 | `wapi.kuwo.cn/api/v1/www/music/playUrl`；失败回退 `antiserver.kuwo.cn/anti.s` |

- 请求头：桌面 UA、`Referer: https://www.kuwo.cn/`、`csrf`/`Cookie` 可选；`wapi` 不要用 `www.kuwo.cn/api/www`（会返回 `request is illegal`）。
- 取链参数：`mid`、`type=music`、`httpsStatus=1`、`reqId`、`plat=web_www`、`from=`。
- **没有音质参数**：playUrl 返回什么就用什么；anti 兜底只有 `format=mp3/aac`。因此 `320k/flac/flac24bit` 只能尽力而为，不能承诺。
- 登录是微信 OAuth（`open.weixin.qq.com/connect/qrconnect`，回调 `www.kuwo.cn/callback`），PM 无法接管回调；改为 Cookie 导入（`kw_token` 等），匿名播放不受影响。

### 4.6 咪咕音乐（P3）

插件：`pm.source.migu`，source key `mg`，曲目 id 为 `contentId`。

| 能力 | 方法 / 路径 |
|---|---|
| 搜索 | `app.u.nf.migu.cn` 搜索接口 |
| 歌曲详情 | `app.c.nf.migu.cn/resource/song/by-contentids/v2.0` |
| 歌单 | `/resource/playlist/v2.0`、`/MIGUM3.0/resource/playlist/song/v2.0` |
| 专辑 | `/resource/album/v2.0`、`/MIGUM3.0/resource/album/song/v2.0` |
| 歌手 | `/pc/bmw/singer-index/list/v1.0` |
| 榜单 | `/pc/bmw/rank/rank-index/v1.0`、`/pc/bmw/rank/rank-info/v1.0` |
| 推荐 | `/pc/bmw/page-data/music-index-show/v2.0`、`/pc/v1.0/template/...` |
| 取链 | `/strategy/pc/listen/v2.0`（`contentId`、`copyrightId`、`resourceType`、`toneFlag`） |
| 登录 | 扫码后 `Set-Cookie`/`pacmtoken` 响应头 |

实现要点：

- 请求头：`channel: 014X031`、`appId: music`、`platform: H5`、`ua: Android_migu`、`version: 6.8.8`、`deviceId`、`timestamp`。
- `listen` 请求需带 `birth: h5page`、`signature: 1`，响应可能是自定义 XOR 加密（密钥 `Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP`，前 4 字节 `171,205,1,shift`）。
- 响应头可直接通过 `res.headers` 读取（含 `signature`）；响应体可能是自定义 XOR 加密（密钥 `Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP`，前 4 字节 `171,205,1,shift`）。可**先取 bytes，检查魔术字节 171/205/1**：匹配则 JS 解密后 JSON.parse，否则直接按 UTF-8 JSON 解析。该算法是纯 JS 位运算，可移植。
- 匿名只给标准音质（PQ）；`HQ/SQ` 需要登录。登录可读 `Set-Cookie`/`pacmtoken`，**PM 下可做扫码登录**；先落匿名也可。
- 风险：自定义加解密易随版本变化；接口数量多，建议只做 14 个标准能力，不做收藏/歌单编辑。

### 4.7 Bilibili（P3，可选音源）

插件：`pm.source.bilibili`，曲目 id 用 `bvid:cid`（`cid` 为分 P）。

| 能力 | 方法 / 路径 |
|---|---|
| 访客指纹 | `/x/frontend/finger/spi`（取 `b_3/b_4` 拼 `buvid3`） |
| WBI 密钥 | `/x/web-interface/nav` 的 `wbi_img` |
| 搜索 | `/x/web-interface/wbi/search/type`（`search_type=video`、`keyword`、`page`、`page_size`） |
| 分区/首页 | `/x/web-interface/wbi/index/top/feed/rcmd` |
| 视频信息 | `/x/web-interface/view` |
| 取链 | `/x/player/wbi/playurl`（`bvid`、`cid`、`fnval=16` 或 `4048`） |
| 登录 | `passport.bilibili.com/x/passport-login/web/qrcode/*`；**Cookie 在 Set-Cookie** |

实现要点：

- WBI 签名：`w_rid = md5(query + key)`，`key` 由 `wbi_img.img_url/sub_url` 的文件名重排得到；纯 MD5。
- 匿名也能拿到 `dash.audio` 的 **AAC-LC 直链（约 132k）**，带 `Referer: https://www.bilibili.com/` 与桌面 UA 即可播放。
- `flac` 与更高码率需要登录；`HE-AAC`（Dolby）PM 无法解码，应在选轨时跳过，只选 `codecs = mp4a.40.2` 的 AAC-LC。
- 登录依赖 `Set-Cookie`，当前做 Cookie 导入即可。
- 曲目映射要特殊处理：一个视频是一个 Track，`cid` 决定分 P；专辑/歌手语义弱，建议只作为「补充音源」，不参与主搜索。

### 4.8 汽水 / YouTube Music / Spotify / Apple Music

| 平台 | 阻塞点 | 结论 |
|---|---|---|
| 汽水 | `bin/qishui-helper-*` 负责签名与音频解密；MP4 `mdat` 按 sample AES-CTR 加密 | PM 无法签名/解密，暂缓 |
| YouTube Music | `permissions.process: yt-dlp/ffmpeg`，播放依赖本地解析与代理 | 无法移植 |
| Spotify | `playback: remote`，依赖 `soloist` 与本地回调端口 | 只能做搜索/元数据，不做播放；不建议投入 |
| Apple Music | bundled Go `amhelper` 负责播放、解密、采样率切换 | 无法移植 |

### 4.9 长尾插件类别

MyGo 目录里还有大量非「流媒体音乐平台」插件，建议在本项目单独立类，不混入音源插件：

- 播客：小宇宙、喜马拉雅、Pocket Casts。PM 的 14 个能力可以承载，但需要独立 UI 语义（节目/单集）。
- 自建库：Subsonic、Ampache、Emby/Jellyfin、fnos。需要用户填服务器地址与账号，登录模型与平台插件不同。
- 静态/专项：李志专辑、本地歌词、下载聚合、多源聚合（neteaseXqqmusic）。多为数据或工具型插件，复用价值低。

---

## 5. 统一实现建议

### 5.1 目录

```
src/netease/     index.ts api.ts crypto.ts map.ts
src/qq/          index.ts api.ts crypto.ts map.ts
src/qianqian/    index.ts api.ts crypto.ts map.ts
src/kuwo/        index.ts api.ts map.ts
src/bodian/      index.ts api.ts sign.ts map.ts
src/migu/        index.ts api.ts crypto.ts map.ts
src/bilibili/    index.ts api.ts wbi.ts map.ts
```

每个插件独立打包，允许重复工具函数；不要为了复用抽公共包，单文件/5MB 约束下重复更安全。

### 5.2 必备工具（放各插件内部）

- Base64 ↔ hex（宿主 AES 输出为 Base64，网易云/酷狗需要 hex）。
- Cookie 解析与序列化（导入、校验、脱敏）。
- 排序签名（千千、波点、酷狗）。
- 分页与去重（搜索/歌单）。
- 音质逐级回退（目标音质 → 低一档 → null）。
- 错误映射（`AUTH_EXPIRED` / 试听 / 版权 / 区域限制）。

### 5.3 音质映射总表

| PM | 网易云 | QQ | 酷狗 | 酷我 | 咪咕 | 千千 | 波点 | Bilibili |
|---|---|---|---|---|---|---|---|---|
| 128k | standard | M500 | 128 | 默认 | PQ | 128 | 128kmp3 | 132k AAC |
| 320k | exhigh | M800* | 320 | 默认 | HQ* | 320 | 320kmp3 | 192k* |
| flac | lossless | F000* | flac | 默认 | SQ* | 3000 | 2000kflac | flac* |
| flac24bit | hires | RS01* | flac24bit | 默认 | SQ* | 3000 | 2000kflac | flac* |

`*` 需要登录；酷我没有音质参数，只能返回服务端给的码率。

### 5.4 能力矩阵

| 插件 | 14 标准能力 | getRecommend | 登录 | reportPlay |
|---|---|---|---|---|
| netease | 是 | 是 | Cookie（扫码待宿主） | 可选 |
| qq | 是 | 是 | Cookie（扫码待宿主） | 否 |
| qianqian | 是 | 是（首页/榜单拼装） | 不需要 | 否 |
| kuwo | 是 | 是 | Cookie（微信 OAuth 不可移植） | 可选 |
| bodian | 是 | 是 | 扫码（完整可用） | 是 |
| migu | 是 | 是 | 仅匿名 | 否 |
| bilibili | 是 | 是 | Cookie（扫码待宿主） | 否 |

---

## 6. 分阶段计划

### P1：网易云 + QQ

- 目标：覆盖最大用户群；先匿名可用，再 Cookie 登录。
- 验收：搜索/取链/歌词/歌单/专辑/歌手/榜单/推荐/评论/导入链接全通；免费曲可播；VIP 曲正确降级或提示；Cookie 导入后会员音质生效。

### P2：千千 + 酷我 + 波点

- 千千优先（无登录、无加密，最快形成第三个可用源）。
- 酷我补足匿名播放与反爬兜底。
- 波点完成扫码登录，验证无签名方案是否可用。

### P3：咪咕 + Bilibili

- 咪咕先验证自定义解密的稳定性；只做匿名标准音质。
- Bilibili 先做搜索 + AAC 直链，跳过 HE-AAC；登录后补 192k/flac。

### 维护：酷狗

- `kugou-concept` 补每日 VIP 领取。
- 补 `/v2/get_res_privilege/lite` 权限过滤。
- 补 `openapi.kugou.com/v1/album_audio/lite` 专辑兜底。

### 暂缓

- 汽水、YouTube Music、Spotify、Apple Music：不投入编码，等宿主提供进程/远程播放/音频解密能力再评估。

---

## 7. 宿主侧建议

1. **暴露响应头**：已实现。`ctx.http.get/post/request` 返回 `{ status, headers, data }`，`set-cookie` 为数组。
   - 已解锁：网易云/QQ/咪咕/Bilibili 扫码登录、Cookie 自动续期、酷我 OAuth 回调。
2. **`ctx.crypto.sha1`**：已实现。
3. **`ctx.storage`**：已实现，用于跨重启保存游标、设备号等非凭证状态。
4. **进程/本地服务/远程播放**：不建议为单一平台引入；这是 MyGo 与 PM 的根本差异。
5. **多平台聚合**：不建议。一个插件一份 `ctx.auth`，聚合会让账号切换、失败隔离、体积都变差。

---

## 8. 风险与注意事项

- **接口非官方**：所有平台都可能改参数或加风控；域名/路径/签名集中到单文件，便于热修。
- **参考实现差异**：Coda 的波点带签名，MyGo 不带；MyGo 的网易云只有 3 档音质，Coda 有 4 档。落地时以真实请求验证为准，先实现最小可用，再补兜底。
- **登录能力**：除波点外，所有扫码登录都依赖 `Set-Cookie`；不要在无响应头的情况下写半套扫码流程。
- **音质承诺**：酷我无音质参数、Bilibili 匿名只有 132k、Migu 匿名只有标准音质，UI 上不要承诺四档全可用。
- **凭证安全**：Cookie/token 只放 `ctx.auth`，错误信息必须脱敏；不要把 Cookie 写进日志或 `settings`。
- **许可**：MyGo 插件各自许可证不同，只提取协议事实（域名、路径、参数、算法），用 TypeScript 独立实现，不复制源码。

---

## 9. 交付清单

- [x] 本文：MyGo 插件生态总览 + 平台判定 + 参数对照
- [ ] `src/netease/*` + 构建/自检入口
- [ ] `src/qq/*` + 构建/自检入口
- [ ] `src/qianqian/*` + 构建/自检入口
- [ ] `src/kuwo/*` + 构建/自检入口
- [ ] `src/bodian/*` + 构建/自检入口
- [ ] `src/migu/*`、`src/bilibili/*`（P3）
- [ ] `kugou-concept` 每日 VIP / 权限过滤 / 专辑兜底
- [ ] 宿主 `ctx.http` 响应头能力需求说明
