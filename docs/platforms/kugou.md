# 酷狗音乐插件：维护与补强方案

> 目标：`pm.source.kugou`（标准版）与 `pm.source.kugou-concept`（概念版）。这两个插件**已经存在且完整**，本文不是从零方案，而是：
> 1. 盘点现有实现覆盖的端点；
> 2. 给出 3 个可选的补强点（专辑兜底、权限标记、概念版每日 VIP）；
> 3. 给出上线前必须跑的回归矩阵。
>
> 代码全部基于现有 `src/kugou/api.ts` 的 `kgRequest`，不引入第二套请求封装。

## 1. 现状盘点

| 能力 | 现有实现 | 端点 |
|---|---|---|
| 搜索 music | ✅ | `songsearch.kugou.com/song_search_v2` |
| 搜索 sheet/artist/album | ✅ | 同一搜索层按类型路由 |
| 取链 | ✅ | `gateway.kugou.com/v5/url`、`/tracker/v5/url` |
| 歌词 | ✅ | `lyrics.kugou.com/search` + `/download` |
| 榜单 | ✅ | `mobilecdn.kugou.com/api/v3/rank/list` + `/rank/song` |
| 歌单 | ✅ | `mobilecdn.kugou.com/api/v3/special/song` |
| 专辑 | ✅ | `mobilecdn.kugou.com/api/v3/album/song` |
| 歌手作品 | ✅ | `mobilecdn.kugou.com/api/v3/singer/album` + 搜索 |
| 推荐 | ✅ | 每日推荐、标签推荐、推荐歌单 |
| 评论 | ✅ | 网关评论接口 |
| 导入 | ✅ | `importMusicSheet` / `importMusicItem` |
| 登录 | ✅ | 扫码 / 短信 / 密码 / Token 四种 |
| 播放上报 | ✅ | `reportPlay` |

平台常量：标准版 `APPID=1005 / CLIENTVER=20489`；概念版 `3116 / 11440`。签名使用 `signatureAndroid`（网关）与 `signatureWeb`（登录/扫码）。

参考来源（6 套实现）：

- 本项目 `src/kugou`（标准版）
- 本项目 `src/kugou-concept`（概念版）
- Coda → `KugouMusicAPI.swift`
- MyGo Music → `kugou-lite.js`
- Listen1 → `kugou.js`
- `fuzz1og/mplayer` → `kugouDirect.ts`

## 2. 补强点一：专辑接口兜底（P1）

### 2.1 问题

`mobilecdn` 的 `/api/v3/album/song` 对部分新专辑返回空 `info`，而 `openapi.kugou.com/v1/album_audio/lite`（`kg-tid: 255`）仍能返回曲目。MyGo 的专辑页就是用后者。

### 2.2 方案

在 [api.ts](file:///d:/WorkSpace/personal/flutter/pomelo/packages/pomelo-plugin/src/kugou/api.ts) 的 `getAlbumInfo` 里：先走现有 mobilecdn，`items` 为空时用 `kgRequest` 请求 openapi 兜底。

```ts
// 追加到 src/kugou/api.ts 的 getAlbumInfo 之后（或直接内联）
async function fetchAlbumLite(
  ctx: PluginCtx,
  albumId: string,
  page: number,
): Promise<{ items: Track[]; hasMore: boolean }> {
  // kgRequest 已自动补 dfid/mid/appid/clientver/clienttime 与 signature
  const response = await kgRequest(ctx, {
    url: '/v1/album_audio/lite',
    method: 'POST',
    baseURL: 'https://openapi.kugou.com',
    router: 'openapi.kugou.com',
    headers: { 'kg-tid': '255' },
    data: {
      album_id: albumId,
      is_buy: '',
      page,
      pagesize: PAGE_SIZE,
    },
  });

  const data = response?.data ?? response ?? {};
  const list = Array.isArray(data.songs)
    ? data.songs
    : Array.isArray(data.info)
      ? data.info
      : Array.isArray(data.list)
        ? data.list
        : [];

  const items = list.map(normalizeTrack).filter((item): item is Track => !!item);
  const total = toNumber(data.total);
  return {
    items,
    hasMore: total !== undefined ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE,
  };
}
```

改造 `getAlbumInfo` 的返回段：

```ts
const items = mapTracks(list);
if (items.length > 0) {
  return {
    items,
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
  };
}

// mobilecdn 空结果：openapi 兜底
return fetchAlbumLite(ctx, albumId, page);
```

`kg-tid` 是 openapi 的接口版本号，`/v1/album_audio/lite` 固定 `255`，不要改成其他值。

### 2.3 验收

- 找一张 mobilecdn 返回空的专辑，改造后 `items.length > 0`。
- 第 1 页 30 条、第 2 页不重复；`hasMore` 与 `total` 一致。

## 3. 补强点二：播放权限标记（P2，可选）

### 3.1 问题

搜索结果里有些曲目 `privilege` 为 5（无版权/地区限制），宿主仍会尝试取链，失败后再换源，浪费一次请求。

### 3.2 方案

`kgRequest` 支持批量查询资源权限：

```ts
const ENTITLEMENT_QUALITIES = [
  '128', '320', 'flac', 'high',
  'viper_atmos', 'viper_tape', 'viper_clear', 'super', 'multitrack',
];

async function fetchPrivileges(
  ctx: PluginCtx,
  tracks: Track[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const resource = tracks
    .map((track) => ({
      hash: String(track.extra?.hash || track.id).toLowerCase(),
      album_audio_id: Number(track.extra?.album_audio_id || 0),
    }))
    .filter((item) => item.hash);

  // 接口对 resource 数组长度有限制，按 50 条一批
  for (let i = 0; i < resource.length; i += 50) {
    const chunk = resource.slice(i, i + 50);
    const response = await kgRequest(ctx, {
      url: '/v2/get_res_privilege/lite',
      method: 'POST',
      router: 'media.store.kugou.com',
      data: {
        appid: APPID,
        area_code: 1,
        behavior: 'play',
        clientver: CLIENTVER,
        need_hash_offset: 1,
        relate: 1,
        support_verify: 1,
        resource: chunk,
        qualities: ENTITLEMENT_QUALITIES,
      },
    });

    const list = Array.isArray(response) ? response : response?.data || [];
    for (const row of list) {
      const hash = String(row?.hash || '').toLowerCase();
      const privilege = Number(row?.privilege);
      if (hash && Number.isFinite(privilege)) out.set(hash, privilege);
    }
  }
  return out;
}
```

用途：在 `search` 返回前把 `privilege === 5` 的曲目写入 `extra.unavailable = true`；`getMediaSource` 遇到该标记直接返回 `null`，不再发请求。

> 不要因为 `privilege === 10`（VIP）就提前拦截：登录用户可能能播。只拦截明确为 5 的。

### 3.3 验收

- 搜索一首已知无版权歌，`extra.unavailable === true`，`getMediaSource` 不发请求直接 `null`。
- 搜索普通歌，`privilege` 为 0/10，行为与现在一致。

## 4. 补强点三：概念版每日 VIP（仅 `kugou-concept`）

### 4.1 目标

概念版每天可领一次“听歌 VIP”。标准版不要调用这些接口，`busi_type` 与账号体系不同。

### 4.2 接口

```text
GET  https://kugouvip.kugou.com/v1/get_union_vip?busi_type=concept
POST https://kugouvip.kugou.com/youth/v1/recharge/receive_vip_listen_song
     form: source_id=90139&receive_day=YYYY-MM-DD
POST https://kugouvip.kugou.com/youth/v1/listen_song/upgrade_vip_reward
     form: kugouid=<userid>&ad_type=1
```

日期按中国时区：`new Date(Date.now() + 8*3600*1000).toISOString().slice(0,10)`。

### 4.3 实现

现有 `kgRequest` 的 POST 默认发 JSON；这两个接口要 `x-www-form-urlencoded`。加一个薄封装，不要改 `kgRequest` 的默认行为：

```ts
async function kgForm(
  ctx: PluginCtx,
  baseURL: string,
  path: string,
  params: AnyRecord,
): Promise<AnyRecord> {
  const dev = getDevice();
  const clienttime = Math.floor(Date.now() / 1000);
  const query: AnyRecord = {
    dfid: dev.dfid,
    mid: dev.mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime,
    ...params,
  };

  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (token) query.token = token;
  if (userid) query.userid = userid;
  query.signature = signatureAndroid(query, '');

  const qs = Object.keys(query)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(query[key]))}`)
    .join('&');

  const res = await ctx.http.post(
    `${baseURL}${path}?${qs}`,
    '',
    {
      headers: {
        'User-Agent': ANDROID_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        dfid: String(query.dfid),
        mid: String(query.mid),
        clienttime: String(clienttime),
      },
      timeout: 20000,
    },
  );
  return res.data || {};
}

function todayCN(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function claimDailyVip(ctx: PluginCtx): Promise<string> {
  if (!readSetting(ctx, 'token')) return '';

  const day = todayCN();
  const cached = ctx.cache.get<string>('vipDay');
  if (cached === day) return ctx.cache.get<string>('vipNote') || '';

  let note = '今日免费 VIP 已领取';
  try {
    await kgForm(
      ctx,
      'https://kugouvip.kugou.com',
      '/youth/v1/recharge/receive_vip_listen_song',
      { source_id: 90139, receive_day: day },
    );
  } catch (error) {
    const message = String((error as Error)?.message || error);
    note = /131001/.test(message) ? '今日免费 VIP 已领取过' : message;
  }

  try {
    await kgForm(
      ctx,
      'https://kugouvip.kugou.com',
      '/youth/v1/listen_song/upgrade_vip_reward',
      { kugouid: Number(readSetting(ctx, 'userid')), ad_type: 1 },
    );
  } catch {
    // 奖励接口失败不影响主流程
  }

  ctx.cache.set('vipDay', day, 6 * 60 * 60 * 1000);
  ctx.cache.set('vipNote', note, 6 * 60 * 60 * 1000);
  return note;
}
```

### 4.4 实施结果与宿主限制（已落地）

本次已按下面方式落到 `src/kugou-concept`（v1.2.0）：

| 需求 | 实现 | 结论 |
|---|---|---|
| 用参数控制是否领取 | 新增设置项 `autoDailyVip`（boolean，默认关） | ✅ 可做 |
| “每次启动”时调用 | PM v1 **没有启动钩子**，改为在 `getRecommend`（首页推荐加载）里触发，并在单次运行实例内只尝试一次 | ⚠️ 近似实现：用户打开首页才会触发 |
| 记录领取时间 | `ctx.cache` 记录 `vipDay` / `vipClaimedAt`，TTL 24h | ⚠️ 只在单次运行实例内有效，宿主回收运行时即丢失 |
| 单日避免重复领取 | 插件内按日期去重；跨启动重复请求由服务端 `131001`（今日已领取）兜底，不会重复到账 | ✅ 行为上不重复，但重启后仍会发一次请求 |

**为什么不能完全按原需求实现**

1. `docs/plugin-format.md` 明确 `cache` “不跨重启”，插件也没有 `ctx.storage` / 写 `settings` 的能力，因此无法在本地持久记录“上次领取时间”。
2. PM v1 没有 `onStart` / `setup` 钩子，顶层代码执行时也拿不到 `ctx.settings` 和 `ctx.auth`，无法在“启动瞬间”判断开关与登录态。

**如果宿主愿意补一个能力，建议二选一**

- 首选：新增 `ctx.storage.get(key)` / `ctx.storage.set(key, value)` 持久 KV（跨重启）。插件即可真正按日期去重，启动时也无需再发请求。
- 备选：新增生命周期 `onStart(ctx)`，宿主在运行时创建后调用一次；插件在里面读 `autoDailyVip` 并领取。

在两个能力落地前，当前实现是安全的：开启开关后最多每次启动发一次领取请求，服务端保证同一天只到账一次。

接入方式（已采用第一种）：

- 在 `getRecommend` 开头调用 `claimDailyVip(ctx)`，内部已做开关、登录态、日期去重与并发合并；
- 不放进 `search` / `getMediaSource`，避免每次播放都打一次领奖请求。

另外，本次顺手修正了 `readSetting` 对 `ctx.auth` 的读取：宿主实际结构是 `{ credentials, profile, loggedAt }`，旧代码直接读 `ctx.auth[key]` 会拿不到 token。

## 5. 不做的改动

| 想法 | 结论 |
|---|---|
| 引入 `/v2/register/dev` 真机设备注册 | **不做**。需要 RSA 公钥 + AES-CBC 双层，现有 `getDevice()` 生成的 dfid 已能完成搜索/取链；收益低、风险高 |
| 替换现有签名 | **不做**。`signatureAndroid` 已由 6 套实现交叉验证 |
| 新增概念版独立仓库 | **不做**。维持两个插件目录，平台常量分开即可 |
| 把推荐/榜单迁到网关签名接口 | **不做**。现有 mobilecdn 免签名更稳，除非出现大面积 403 |

## 6. 回归矩阵（上线前逐条跑）

| # | 场景 | 期望 |
|---|---|---|
| 1 | `search('周杰伦','music',1)` | 返回 30 条，`extra.hash` 非空 |
| 2 | `search('周杰伦','artist',1)` | 返回歌手实体 |
| 3 | `search('周杰伦','album',1)` | 返回专辑实体 |
| 4 | `search('周杰伦','sheet',1)` | 返回歌单实体 |
| 5 | 取链 128k/320k/flac/flac24bit | 四档都有 URL；`HEAD` 200/206 |
| 6 | 歌词 | 返回 LRC，首行 `[mm:ss.xx]` |
| 7 | 榜单列表 + 详情翻页 | 第 2 页与第 1 页不同 |
| 8 | 专辑详情 | 非空；改造后空结果走 openapi 兜底 |
| 9 | 歌手作品（music/album） | 两种类型都非空 |
| 10 | 评论 | 返回 `Comment[]`，时间已转 Unix 秒 |
| 11 | 扫码登录 | `waiting → scanned → confirmed`，凭证含 `token/userid` |
| 12 | Token 登录 | `loginStart` 直接 `confirmed` |
| 13 | 播放上报 | 不抛错（失败可忽略） |
| 14 | 歌单导入 | 返回 `Sheet`/`Track`，id 正确 |
| 15 | 概念版每日 VIP | 首次领取成功，第二次返回“已领取” |

## 7. 风险

- `kg-tid`、`appid`、`clientver` 是平台协议的一部分，改任何一个都可能让 `signature` 失效。
- `mobilecdn` 是 HTTP；宿主允许，但部分网络会劫持。若出现大面积异常，再考虑整体迁到 `gateway.kugou.com` 签名接口，而不是逐接口打补丁。
- 概念版与标准版的 `APPID/CLIENTVER` 不同，`claimDailyVip` 只能在概念版调用；标准版调用会返回业务错误。
- 现有 `kgRequest` 对 `status === 0` 或 `error_code != 0` 会抛 `UPSTREAM_ERROR`；新增兜底逻辑要放在 try/catch 外，避免把“空结果”误判为异常。
