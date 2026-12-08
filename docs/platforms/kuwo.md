# 酷我音乐（Kuwo）插件实施方案

> 目标：`pm.source.kuwo`，源 key `kw`。匿名即可搜索、取链、歌词、榜单；登录只影响 VIP 音质与个人歌单，本方案不做登录，VIP 曲目取链失败时返回 `null` 交给宿主换源。
## 1. 结论与范围
| 能力 | 是否实现 | 端点 |
|---|---|---|
| 搜索（music） | ✅ | `www.kuwo.cn/search/searchMusicBykeyWord` |
| 取链 | ✅ | `wapi.kuwo.cn/api/v1/www/music/playUrl`，失败回退 `antiserver.kuwo.cn/anti.s` |
| 歌词 | ✅ | `m.kuwo.cn/newh5/singles/songinfoandlrc`（JSON，无需 zlib） |
| 榜单 | ✅ | `wapi.kuwo.cn/api/www/bang/bang/musicList` |
| 曲目详情 | ✅ | 复用搜索/榜单字段，不额外发请求 |
| 歌单推荐 | ✅ | `wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList`（§10） |
| 歌单详情 | ✅ | `nplserver.kuwo.cn/pl.svc`（§11） |
| 专辑/歌手详情 | ❌（v1） | 依赖 wapi 登录态，先不做 |
| 评论 / 导入 | ❌ | 需要 wapi 签名与 `csrf`，随专辑/歌单登录态一起延后 |
| 登录 | ❌ | 网页端是微信 OAuth，PM 无法接管回调；匿名链路已完整 |

参考来源（3 套独立实现）：

- `fuzz1og/mplayer` → `kuwoDirect.ts`（搜索、mobi DES 取链、zlib 歌词）
- MyGo Music → `kuwo.js`（wapi 取链、anti.s 回退、JSON 歌词、榜单、covers）
- Listen1 → `kuwo.js`（搜索字段与 id 规则）

> 关键取舍：mplayer 的 `mobi.s` 取链需要自实现 DES，且歌词需要 **zlib + XOR + GB18030**，PM 无 zlib，**不采用**。MyGo 的 wapi + JSON 歌词路线在 PM 里可直接实现，作为本方案主线。

## 2. 插件声明
```ts
// src/kuwo/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getTopLists,
  getTopListDetail,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.kuwo',
  name: '酷我音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '酷我音乐搜索、播放、歌词与榜单',
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'getTopLists',
    'getTopListDetail',
  ],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'kw',
      name: '酷我音乐',
      // playUrl 不带码率参数；anti.s 也只保证 MP3。不要声明 320k/flac。
      qualities: ['128k'],
      idSpace: 'shared',
    },
  ],
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getTopLists,
  getTopListDetail,
};

pm.definePlugin(plugin);
```

## 3. 通用请求与 id 规则
- 曲目 id 统一为 `MUSIC_<纯数字>`（搜索返回的 `MUSICRID` 原样保存）。
- 取链/歌词前用 `rid = id.replace(/^MUSIC_/, '')`，不要带前缀。
- wapi 的固定尾串：`httpsStatus=1&reqId=<uuid>&plat=web_www&from=`。`reqId` 是普通 UUID，服务端只回显，不校验签名。
- 请求头统一带桌面 UA 与 `Referer: https://www.kuwo.cn/`。

```ts
// src/kuwo/api.ts（工具部分）
import type {
  MediaSource,
  Page,
  PluginCtx,
  TopList,
  TopListGroup,
  Track,
} from '../types';

const SEARCH_URL = 'https://www.kuwo.cn/search/searchMusicBykeyWord';
const PLAY_URL = 'https://wapi.kuwo.cn/api/v1/www/music/playUrl';
const ANTI_URL = 'http://antiserver.kuwo.cn/anti.s';
const LYRIC_URL = 'https://m.kuwo.cn/newh5/singles/songinfoandlrc';
const WAPI = 'https://wapi.kuwo.cn/api/www';
const PAGE_SIZE = 30;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  Referer: 'https://www.kuwo.cn/',
  Accept: 'application/json, text/plain, */*',
};

function uuid(): string {
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  let s = '';
  for (let i = 0; i < 32; i += 1) s += hex();
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-a${s.slice(17, 20)}-${s.slice(20, 32)}`;
}

function ridOf(id: string): string {
  return String(id || '').replace(/^MUSIC_/, '');
}

function https(url: unknown): string {
  return typeof url === 'string' ? url.replace(/^http:\/\//, 'https://') : '';
}

function htmlDecode(input: unknown): string {
  return String(input ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitArtists(value: unknown): string[] {
  return String(value ?? '')
    .split(/[&、,，/]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function toTrack(raw: Record<string, any>): Track | null {
  const id = String(raw.MUSICRID || raw.rid || (raw.DC_TARGETID ? `MUSIC_${raw.DC_TARGETID}` : ''));
  if (!id) return null;

  const pic = String(raw.web_albumpic_short || raw.pic || raw.albumpic || raw.MVPIC || '');
  const cover = /^https?:\/\//.test(pic)
    ? https(pic)
    : pic
      ? `https://img1.kuwo.cn/star/albumcover/${pic}`
      : undefined;

  const duration = Number(raw.DURATION ?? 0) || Math.floor(Number(raw.duration ?? 0) / 1000) || undefined;

  return {
    id,
    title: htmlDecode(raw.NAME || raw.name || raw.SONGNAME),
    artists: splitArtists(raw.ARTIST || raw.artist),
    album: htmlDecode(raw.ALBUM || raw.album) || undefined,
    duration,
    cover,
    extra: {
      rid: ridOf(id),
      // 榜单/歌单接口可能给出 albumid，便于以后扩展
      albumId: raw.ALBUMID ? String(raw.ALBUMID) : undefined,
    },
  };
}
```

## 4. 字段映射
| 宿主字段 | 酷我字段 | 处理 |
|---|---|---|
| `Track.id` | `MUSICRID` | 保留 `MUSIC_` 前缀 |
| `Track.title` | `NAME` | HTML 实体解码、去标签 |
| `Track.artists` | `ARTIST` | 按 `&、,，/` 拆分 |
| `Track.album` | `ALBUM` | |
| `Track.duration` | `DURATION` | 秒；榜单字段可能是毫秒，统一按“小于 10000 视为秒”不适用，酷我 `DURATION` 明确是秒 |
| `Track.cover` | `web_albumpic_short` | 相对路径拼 `https://img1.kuwo.cn/star/albumcover/` |
| `Track.extra.rid` | 去前缀 id | 取链/歌词使用 |

## 5. 搜索
```http
GET https://www.kuwo.cn/search/searchMusicBykeyWord
  ?vipver=1&client=kt&ft=music&cluster=0&strategy=2012
  &encoding=utf8&rformat=json&mobi=1&issubtitle=1
  &show_copyright_off=1&pn=<页码，从 1 开始>&rn=30&all=<关键词>
```

响应：

```json
{ "TOTAL": "1234", "abslist": [ { "MUSICRID": "MUSIC_123", "NAME": "...", "ARTIST": "A&B", "ALBUM": "...", "web_albumpic_short": "120/s4s18/...jpg", "DURATION": "240" } ] }
```

```ts
export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const data = await ctx.http.get<Record<string, any>>(SEARCH_URL, {
    params: {
      vipver: '1',
      client: 'kt',
      ft: 'music',
      cluster: '0',
      strategy: '2012',
      encoding: 'utf8',
      rformat: 'json',
      mobi: '1',
      issubtitle: '1',
      show_copyright_off: '1',
      pn: page,
      rn: PAGE_SIZE,
      all: params.query,
    },
    headers: HEADERS,
    timeout: 20000,
  });

  const list = data.data?.abslist;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '酷我搜索响应缺少 abslist', { retryable: true });
  }

  const items = list.map(toTrack).filter((item): item is Track => !!item);
  const total = Number((data.data as any)?.TOTAL ?? 0);
  return {
    items,
    hasMore: total > 0 ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE,
  };
}
```

> 注意：宿主 `ctx.http.get` 的 `params` 会做 URL 编码；不要自己再编码 `all`，否则中文会被二次编码。

## 6. 取链
主路径（网页播放器同款）：

```http
GET https://wapi.kuwo.cn/api/v1/www/music/playUrl
  ?mid=<rid>&type=music&httpsStatus=1&reqId=<uuid>&plat=web_www&from=
```

响应：`{ "data": { "url": "https://...mp3" } }`，无版权/VIP 时 `url` 为空。

回退路径（免签名纯文本）：

```http
GET http://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=MUSIC_<rid>
```

响应体就是一行 URL 文本。

```ts
async function fetchPlayUrl(ctx: PluginCtx, rid: string): Promise<string> {
  // 1) wapi
  try {
    const data = await ctx.http.get<Record<string, any>>(PLAY_URL, {
      params: {
        mid: rid,
        type: 'music',
        httpsStatus: 1,
        reqId: uuid(),
        plat: 'web_www',
        from: '',
      },
      headers: HEADERS,
      timeout: 15000,
    });
    const url = https(data.data?.data?.url || '');
    if (/^https?:\/\//.test(url)) return url;
  } catch (error) {
    ctx.log.warn('[kuwo] wapi playUrl 失败，回退 anti.s', error);
  }

  // 2) anti.s
  try {
    const res = await ctx.http.get<string>(ANTI_URL, {
      params: {
        type: 'convert_url',
        format: 'mp3',
        response: 'url',
        rid: `MUSIC_${rid}`,
      },
      headers: { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' },
      responseType: 'text',
      timeout: 15000,
    });
    const text = String(res.data || '').trim();
    if (/^https?:\/\//.test(text)) return text;
  } catch (error) {
    ctx.log.warn('[kuwo] anti.s 失败', error);
  }

  return '';
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const rid = ridOf(String(params.track.extra?.rid ?? params.track.id ?? ''));
  if (!rid) return null;

  const url = await fetchPlayUrl(ctx, rid);
  if (!url) return null; // VIP / 无版权：交给宿主换源

  return {
    url,
    quality: '128k',
    headers: {
      Referer: 'https://www.kuwo.cn/',
      'User-Agent': UA,
    },
  };
}
```

> 为什么只有一个音质：`playUrl` 与 `anti.s` 都没有码率参数，返回什么就是什么。声明 `320k` 会导致宿主按声明顺序请求后拿到 128k 却标成 320k，属于错误元数据。

## 7. 歌词
```http
GET https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=<rid>
```

响应：

```json
{ "data": { "lrclist": [ { "time": "12.34", "lineLyric": "歌词" } ] } }
```

该接口偶尔对存在的歌返回 `{"data":null}`，重试一次即可（MyGo 的做法）。

```ts
function toLrc(list: Array<Record<string, any>>): string {
  return list
    .map((line) => {
      const at = Number(line.time);
      const text = htmlDecode(line.lineLyric);
      if (!Number.isFinite(at) || !text) return '';
      const mm = String(Math.floor(at / 60)).padStart(2, '0');
      const ss = (at % 60).toFixed(2).padStart(5, '0');
      return `[${mm}:${ss}]${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string> {
  const rid = ridOf(String(params.track.extra?.rid ?? params.track.id ?? ''));
  if (!rid) return '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ctx.http.get<Record<string, any>>(LYRIC_URL, {
      params: { musicId: rid },
      headers: HEADERS,
      timeout: 15000,
    });
    const list = res.data?.data?.lrclist;
    if (Array.isArray(list) && list.length > 0) return toLrc(list);
  }
  return '';
}
```

## 8. 曲目详情
```ts
export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  // 搜索与榜单已带齐标题/歌手/专辑/封面/时长，不额外请求
  return params.track;
}
```

## 9. 榜单

> `wapi.kuwo.cn/api/www/bang/bang/bangList` 与 `qukudata.kuow.cn/q.k` 两条“动态取榜单列表”的路子都已失效（前者 404，后者需要 `wbd` 加解密）。因此榜单列表**内置**，与参考项目一致；`musicList` 详情接口仍然可用。

榜单 id 与名称（网页排行榜同源）：

```ts
const CHARTS: Array<{ id: string; title: string }> = [
  { id: '16', title: '热歌榜' },
  { id: '93', title: '飙升榜' },
  { id: '17', title: '新歌榜' },
  { id: '26', title: '经典怀旧榜' },
  { id: '18', title: '华语榜' },
  { id: '184', title: '韩语榜' },
  { id: '183', title: '日语榜' },
  { id: '64', title: '影视金曲榜' },
  { id: '145', title: '会员畅听榜' },
];
```

```http
GET https://wapi.kuwo.cn/api/www/bang/bang/musicList
  ?bangId=<id>&pn=<页码>&rn=30&httpsStatus=1&reqId=<uuid>&plat=web_www&from=
```

响应：`{ "data": { "musicList": [...], "num": "100", "img": "...", "pub": "..." } }`

```ts
function wapiQuery(params: Record<string, string | number>): Record<string, string | number> {
  return { ...params, httpsStatus: 1, reqId: uuid(), plat: 'web_www', from: '' };
}

export async function getTopLists(
  _ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<TopListGroup[]> {
  return [
    {
      title: '酷我排行榜',
      items: CHARTS.map((chart) => ({
        id: chart.id,
        title: chart.title,
      })),
    },
  ];
}

export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(`${WAPI}/bang/bang/musicList`, {
    params: wapiQuery({ bangId: params.topList.id, pn: page, rn: PAGE_SIZE }),
    headers: HEADERS,
    timeout: 20000,
  });

  const data = res.data?.data;
  const list = data?.musicList;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '酷我榜单响应缺少 musicList', { retryable: true });
  }

  const items = list.map(toTrack).filter((item): item is Track => !!item);
  const total = Number(data?.num ?? 0);
  return {
    items,
    hasMore: total > 0 ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE,
  };
}
```

## 10. 歌单推荐

推荐歌单用 `getRcmPlayList`，免签名、免登录：

```http
GET http://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList
  ?loginUid=0&loginSid=0&appUid=76039576&pn=<页码，从 1 开始>&rn=30&order=hot
```

响应：`{ "code": 200, "data": { "total": 1757, "data": [ { "id", "name", "img", "uname", "listencnt", "favorcnt", "total", "desc" } ] } }`

注意这个接口返回的是 `data.data`（**双层 `data`**），与取链接口的 `data.url` 不同。

`order` 可取：`hot`（最热）、`new`（最新）、`recommend`（推荐）。

```ts
const RCM_URL = 'http://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList';
const RCM_QUERY = { loginUid: 0, loginSid: 0, appUid: 76039576 };

export async function getRecommend(ctx: PluginCtx): Promise<RecommendGroup[]> {
  const res = await ctx.http.get<Record<string, any>>(RCM_URL, {
    params: { ...RCM_QUERY, pn: 1, rn: 12, order: 'hot' },
    headers: HEADERS,
    timeout: 20000,
  });

  const body = res.data || {};
  if (Number(body.code) !== 200) {
    throw ctx.error('UPSTREAM_ERROR', `酷我推荐歌单 code=${String(body.code)}`, { retryable: true });
  }

  const list = body?.data?.data;
  if (!Array.isArray(list)) return [];

  const items: Sheet[] = list
    .map((raw: AnyRecord) => ({
      id: String(raw.id || ''),
      title: htmlDecode(raw.name),
      cover: https(raw.img) || undefined,
      creator: raw.uname ? String(raw.uname) : undefined,
      trackCount: Number(raw.total) || undefined,
      description: htmlDecode(raw.desc) || undefined,
    }))
    .filter((item) => item.id && item.title);

  return items.length ? [{ title: '推荐歌单', items }] : [];
}
```

## 11. 歌单详情

推荐位点开后宿主调 `getMusicSheetInfo`，用 `pl.svc`，同样是免签名接口：

```http
GET http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=<歌单 id>&pn=<0 基页码>&rn=30
  &encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.0.5.0_W1&newver=1
```

**`pn` 从 0 开始**，与搜索的 1 基页码不同。

响应里 `musiclist[]` 的字段与搜索/榜单不同（小写驼峰）：

| 宿主字段 | `pl.svc` 字段 |
|---|---|
| `Track.id` | `id`（纯数字，需要补 `MUSIC_` 前缀） |
| `Track.title` | `name` |
| `Track.artists` | `artist`（`&` 分隔） |
| `Track.album` | `album` |
| `Track.duration` | `duration`（**秒**） |
| `Track.cover` | 无逐曲封面；用歌单 `pic` 兜底 |

```ts
const PL_URL = 'http://nplserver.kuwo.cn/pl.svc';

export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(PL_URL, {
    params: {
      op: 'getlistinfo',
      pid: params.sheet.id,
      // pl.svc 是 0 基页码
      pn: page - 1,
      rn: PAGE_SIZE,
      encode: 'utf8',
      keyset: 'pl2012',
      identity: 'kuwo',
      pcmp4: 1,
      vipver: 'MUSIC_9.0.5.0_W1',
      newver: 1,
    },
    headers: HEADERS,
    timeout: 20000,
  });

  const body = res.data || {};
  const list = body.musiclist;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '酷我歌单响应缺少 musiclist', { retryable: true });
  }

  const items = list
    .map((raw: AnyRecord): Track | null => {
      const rid = String(raw.id || '');
      if (!rid) return null;
      return {
        // 与搜索结果的 MUSIC_<数字> 保持一致
        id: `MUSIC_${rid}`,
        title: htmlDecode(raw.name),
        artists: splitArtists(raw.artist),
        album: htmlDecode(raw.album) || undefined,
        duration: Number(raw.duration) || undefined,
        cover: https(body.pic) || undefined,
        extra: { rid },
      };
    })
    .filter((item: Track | null): item is Track => !!item);

  const total = Number(body.total || 0);
  return {
    items,
    hasMore: total > 0 ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE,
  };
}
```

## 12. 其他能力

| 能力 | 结论 | 依据 |
|---|---|---|
| 歌单详情 | ✅ 见 §11 | `nplserver.kuwo.cn/pl.svc?op=getlistinfo`，免签名、免登录，返回 `musiclist` 与 `total` |
| 专辑详情 | ❌ v1 不做 | 搜索结果的 `ALBUMID` 已存入 `extra.albumId`，但 `album/albumInfo` 同样依赖 wapi 登录态；后续可与歌单一起做 |
| 歌手详情 / 歌手作品 | ❌ v1 不做 | 匿名只有搜索命中的零散数据，没有稳定的分页端点 |
| 歌单推荐 | ✅ 见 §10 | `wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList`，匿名可用 |
| 评论 | ❌ 不做 | 需要 wapi 签名与 `csrf`，且与播放主链路无关 |
| 登录 | ❌ 不做 | 网页端是微信 OAuth，PM 无法接管回调；匿名链路已完整覆盖搜索/取链/歌词/榜单 |
| 导入（歌单/曲目） | ❌ 不做 | 依赖歌单详情，随歌单一起延后 |

> 早期判断“歌单详情与推荐依赖登录”有误：`pl.svc` 与 `getRcmPlayList` 都匿名可用，已补入 §10 / §11。仍不做的是专辑详情、歌手详情与评论——它们确实依赖 wapi 登录态。

## 13. 音质映射

| 宿主 quality | 实际请求 | 声明音质 |
|---|---|---|
| `128k` | `playUrl?mid=<rid>&type=music`（无码率参数） | `128k` |
| `320k` | 同上（服务端不认档位） | `128k` |
| `flac` / `flac24bit` | 同上（`anti.s` 只出 MP3） | `128k` |

`qualities` 只声明 `['128k']`，宿主不会请求更高档位；即使被请求，实现也只会拿到同一条 URL，因此**一律声明 `128k`**，不按请求档位伪造标记。

## 14. 错误与降级
| 场景 | 处理 |
|---|---|
| 搜索无 `abslist` | `UPSTREAM_ERROR` + `retryable: true` |
| `data.success === false`（非法请求） | 多为请求头缺失；补 `Referer`/UA 后重试 |
| wapi 取链空 | 自动回退 `anti.s` |
| 两条取链都空 | 返回 `null`，不抛错 |
| 歌词 `data:null` | 重试一次，仍空返回 `''` |
| 榜单 `musicList` 缺失 | 抛 `UPSTREAM_ERROR`，宿主展示错误态 |

## 15. 首轮联调断言
1. 搜索“周杰伦”返回 `abslist`，首条 `MUSICRID` 以 `MUSIC_` 开头，`DURATION` 为 200~400 的秒数。
2. 对首条调 `getMediaSource`，返回 URL；`HEAD` 请求返回 `200/206`，`content-type` 为 `audio/*`。
3. 歌词请求返回 `lrclist`，拼接后的首行匹配 `^\[\d{2}:\d{2}\.\d{2}\]`。
4. 榜单 id `16` 的 `musicList` 非空，`num > 30`，翻到第 2 页内容不同。
5. 把 `reqId` 去掉再请求 wapi，应返回 `success:false`——确认尾串不可省。
6. `getRecommend()` 返回 12 个歌单，首条有 `id`、`title`、`cover`、`trackCount`。
7. `getMusicSheetInfo(<推荐歌单 id>, 1)` 返回 30 条；第 2 页内容不同（确认 `pn` 是 0 基）。
8. 歌单曲目 `id` 形如 `MUSIC_<数字>`，与搜索结果的 id 规则一致。

## 16. 风险
- 酷我对 `wapi` 有频率限制，榜单封面不要逐条请求；本方案只取文本数据，不拉封面。
- `DURATION` 在个别接口是毫秒；当前只从搜索/榜单取值，均为秒。若以后接歌单接口，需按字段来源区分。
- 会员/版权曲目匿名取链为空是正常现象，不要用 `anti.s` 的 302 页面冒充音频；只接受响应体以 `http` 开头的纯文本。
