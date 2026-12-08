# 波点音乐（Bodian）插件实施方案

> 目标：`pm.source.bodian`，源 key `bd`。目录接口匿名可用；取链必须带 `sign`（`kuwotest` 前缀的 MD5），扫码登录后可解锁完整音质与会员曲目。
## 1. 结论与范围
| 能力 | 是否实现 | 端点 |
|---|---|---|
| 搜索（music） | ✅ | `/api/search/music/list` |
| 取链 | ✅ | `/api/play/music/v2/checkRight` + `/api/play/music/v2/audioUrl` |
| 歌词 | ✅ | 复用酷我 `m.kuwo.cn/newh5/singles/songinfoandlrc`（波点 id 即酷我 rid） |
| 扫码登录 | ✅ | `ucenter/login/qrCode` → `qrCodeStatus` → `users/login` |
| 曲目详情 | ✅ | 复用搜索结果字段，不额外发请求 |
| 歌单/专辑/歌手/榜单 | ❌（v1） | 端点存在但字段多，先不做 |
| 推荐 | ❌（v1） | 依赖登录态，先不做 |
| 评论 | ❌（v1） | 与播放主链路无关，不做 |
| 导入（歌单/曲目） | ❌（v1） | 依赖歌单详情 |

参考来源（2 套独立实现）：

- MyGo Music → `bodian.js`（搜索、扫码、目录分页、字段名）
- Coda → `BodianMusicAPI.swift`（`sign` 算法、`checkRight`/`audioUrl`、音质档位）

## 2. 插件声明
```ts
// src/bodian/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  loginStart,
  loginPoll,
  loginLogout,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.bodian',
  name: '波点音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '波点音乐搜索、播放、歌词与扫码登录',
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'loginStart',
    'loginPoll',
    'loginLogout',
  ],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'bd',
      name: '波点音乐',
      qualities: ['flac', '320k', '128k'],
      idSpace: 'shared',
    },
  ],
  login: {
    description: '使用波点音乐 App 扫码登录',
    methods: [{ id: 'qr', type: 'qr', label: 'App 扫码登录', pollIntervalMs: 1500 }],
  },
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  loginStart,
  loginPoll,
  loginLogout,
};

pm.definePlugin(plugin);
```

## 3. 常量、设备头与签名
```ts
// src/bodian/api.ts（常量与工具）
import type {
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  Track,
} from '../types';

const API = 'https://bd-api.kuwo.cn';
const LYRIC_API = 'https://m.kuwo.cn';
const PAGE_SIZE = 30;
const SIGN_SALT = 'kuwotest';

/** ctx.auth 的形态是 { credentials, profile, loggedAt }；兼容测试宿主可能直接平铺凭证。 */
function credentials(ctx: PluginCtx): Record<string, any> {
  const auth = (ctx.auth || {}) as Record<string, any>;
  return (auth.credentials as Record<string, any>) || auth;
}

function tokenOf(ctx: PluginCtx): { uid: string; token: string } {
  const auth = credentials(ctx);
  return {
    uid: String(auth.userid || '-1'),
    token: String(auth.token || ''),
  };
}

/** 设备号必须稳定；首次生成后放缓存，后续复用。 */
function deviceId(ctx: PluginCtx): string {
  const cached = ctx.cache.get<string>('device');
  if (cached) return cached;
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  let raw = '';
  for (let i = 0; i < 32; i += 1) raw += hex();
  const id = `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
  ctx.cache.set('device', id, 365 * 24 * 60 * 60 * 1000);
  return id;
}

function headers(ctx: PluginCtx): Record<string, string> {
  const dev = deviceId(ctx);
  return {
    'User-Agent': 'Dart/3.3 (dart:io)',
    plat: 'win',
    channel: 'W1',
    ver: '1.1.7',
    svrver: '13',
    'api-ver': 'application/json',
    brand: 'Windows',
    net: 'wifi',
    devid: dev,
    qimei36: dev,
    'Content-Type': 'application/json',
  };
}

/**
 * 波点签名（Coda 移植）：
 *   seed = "kuwotest" + query 中所有 ASCII 字母数字排序后的字符串
 *   sign = md5(seed + path)
 * query 必须是“URLSearchParams 编码后”的查询串，排序针对的是字符，不是键值对。
 */
function sign(path: string, encodedQuery: string, ctx: PluginCtx): string {
  const filtered = encodedQuery
    .split('')
    .filter((ch) => /[A-Za-z0-9]/.test(ch))
    .sort()
    .join('');
  return ctx.crypto.md5(`${SIGN_SALT}${filtered}${path}`);
}

/** 与 URLSearchParams 一致的编码：空格变 +，保留 * - . _，其余百分号编码。 */
function encode(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function buildUrl(
  path: string,
  params: Array<[string, string]>,
  ctx: PluginCtx,
  signed: boolean,
): string {
  const pairs: Array<[string, string]> = [...params];
  const account = tokenOf(ctx);
  pairs.push(['uid', account.uid], ['token', account.token]);

  if (signed) {
    pairs.push(['timestamp', String(Date.now())]);
    const encoded = pairs.map(([key, value]) => `${encode(key)}=${encode(value)}`).join('&');
    pairs.push(['sign', sign(path, encoded, ctx)]);
  }

  const query = pairs.map(([key, value]) => `${encode(key)}=${encode(value)}`).join('&');
  return `${API}${path}?${query}`;
}

async function getApi<T = Record<string, any>>(
  ctx: PluginCtx,
  path: string,
  params: Array<[string, string | number]>,
  signed = false,
): Promise<T> {
  // 自己拼完整 URL，保证签名用的编码和实际发送的编码完全一致
  const url = buildUrl(
    path,
    params.map(([key, value]) => [key, String(value)] as [string, string]),
    ctx,
    signed,
  );
  const res = await ctx.http.get<T>(url, { headers: headers(ctx), timeout: 20000 });
  return res.data;
}
```

> 注意：`uid`/`token` 即使未登录也要发送（`-1` / 空串），签名覆盖整条 query。若把 uid/token 放到 header 而不放 query，会导致 `sign` 不匹配。

## 4. 字段映射
| 宿主字段 | 波点字段 | 处理 |
|---|---|---|
| `Track.id` | `id` / `musicId` | 同时也是酷我 rid |
| `Track.title` | `name` / `songName` | |
| `Track.artists` | `artists[].name` / `artist` | |
| `Track.album` | `album` | |
| `Track.duration` | `duration` | **秒**，不要再除 1000 |
| `Track.cover` | `albumPic` / `pic` | 相对路径拼酷我封面域 |
| `extra.freeSign` | `freeSign` | 取链必带 |
| `extra.cannotOnlinePlay` | `pay.cannotOnlinePlay` | 为 1 直接返回 `null` |

## 5. 搜索
```http
GET https://bd-api.kuwo.cn/api/search/music/list
  ?keyword=<关键词>&pn=<0 基页码>&rn=30&correct=1&uid=-1&token=
```

> **`pn` 从 0 开始**。宿主 `page` 从 1 开始，传参时 `pn = page - 1`。

响应：

```json
{
  "code": 200,
  "resultList": [
    {
      "id": 123456,
      "name": "歌名",
      "artists": [{ "id": 1, "name": "歌手" }],
      "album": "专辑",
      "albumPic": "https://...jpg",
      "duration": 240,
      "freeSign": "abc...",
      "online": 1,
      "pay": { "cannotOnlinePlay": 0 }
    }
  ]
}
```

```ts
function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  if (text.startsWith('//')) return `https:${text}`;
  return text.replace(/^http:\/\//, 'https://');
}

function coverOf(raw: Record<string, any>): string | undefined {
  const pic = String(raw.albumPic || raw.pic || '');
  if (!pic) return undefined;
  if (/^https?:\/\//.test(pic)) return https(pic);
  if (pic.startsWith('//')) return `https:${pic}`;
  return `https://img1.kuwo.cn/star/albumcover/${pic}`;
}

function toTrack(raw: Record<string, any>): Track | null {
  const id = String(raw.id ?? raw.musicId ?? '');
  if (!id) return null;

  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((item: any) => String(item?.name || '')).filter(Boolean)
    : String(raw.artist || '')
        .split(/[&、,，/]/)
        .map((name) => name.trim())
        .filter(Boolean);

  return {
    id,
    title: String(raw.name ?? raw.songName ?? ''),
    artists,
    album: raw.album ? String(raw.album) : undefined,
    // 波点 duration 单位是秒
    duration: Math.floor(Number(raw.duration ?? 0)) || undefined,
    cover: coverOf(raw),
    extra: {
      freeSign: raw.freeSign ? String(raw.freeSign) : undefined,
      albumId: raw.albumId ? String(raw.albumId) : undefined,
      cannotOnlinePlay: Number(raw?.pay?.cannotOnlinePlay || 0) === 1,
    },
  };
}

export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const data = await getApi<Record<string, any>>(ctx, '/api/search/music/list', [
    ['keyword', params.query],
    ['pn', page - 1],
    ['rn', PAGE_SIZE],
    ['correct', 1],
  ]);

  const list = data.resultList;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '波点搜索响应缺少 resultList', { retryable: true });
  }

  const items = list.map(toTrack).filter((item): item is Track => !!item);
  return { items, hasMore: items.length >= PAGE_SIZE };
}
```

## 6. 取链
先检查播放权限：

```http
GET /api/play/music/v2/checkRight?musicId=<id>&freeSign=<freeSign>&uid=&token=&timestamp=<ms>&sign=<md5>
```

`status`：`3` = 仅试听，`7` = 需要登录/不可播，其他 = 可播。然后取地址：

```http
GET /api/play/music/v2/audioUrl
  ?devId=<device>&musicId=<id>&format=<mp3|flac>&br=<128kmp3|320kmp3|2000kflac>
  &freeSign=<freeSign>&uid=&token=&timestamp=<ms>&sign=<md5>
```

响应：

```json
{ "data": { "audioUrl": "http://...", "audioHttpsUrl": "https://...", "format": "mp3", "bitrate": 320, "duration": 240 } }
```

优先 `audioHttpsUrl`。服务端会静默降档，必须按返回的 `format`/`bitrate` 声明实际音质。

```ts
const QUALITY_MAP: Record<string, { format: string; br: string; quality: string }> = {
  '128k': { format: 'mp3', br: '128kmp3', quality: '128k' },
  '320k': { format: 'mp3', br: '320kmp3', quality: '320k' },
  flac: { format: 'flac', br: '2000kflac', quality: 'flac' },
  flac24bit: { format: 'flac', br: '2000kflac', quality: 'flac' },
};

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const track = params.track;
  const id = String(track.id || '');
  if (!id) return null;
  if (track.extra?.cannotOnlinePlay) return null;

  const freeSign = String(track.extra?.freeSign ?? '').slice(0, 4096);
  const priority =
    params.quality === 'flac' || params.quality === 'flac24bit'
      ? ['flac', '320k', '128k']
      : params.quality === '320k'
        ? ['320k', '128k']
        : ['128k'];

  for (const level of priority) {
    const spec = QUALITY_MAP[level];
    if (!spec) continue;

    const right = await getApi<Record<string, any>>(
      ctx,
      '/api/play/music/v2/checkRight',
      [
        ['musicId', id],
        ['freeSign', freeSign],
      ],
      true,
    );

    const status = Number(right?.data?.status);
    if (status === 3) return null; // 仅试听，不做 30 秒截断
    if (status === 7) {
      if (!credentials(ctx).token) throw ctx.error('AUTH_REQUIRED', '该曲目需要登录波点音乐');
      // 已登录但仍不可播：换下一档
    }

    const audio = await getApi<Record<string, any>>(
      ctx,
      '/api/play/music/v2/audioUrl',
      [
        ['devId', deviceId(ctx)],
        ['musicId', id],
        ['format', spec.format],
        ['br', spec.br],
        ['freeSign', freeSign],
      ],
      true,
    );

    const data = audio?.data || {};
    const url = https(data.audioHttpsUrl || data.audioUrl || '');
    if (!url) continue;

    const servedFormat = String(data.format || spec.format).toLowerCase();
    const bitrate = Number(data.bitrate || 0);
    const servedQuality =
      servedFormat === 'flac' ? 'flac' : bitrate >= 320 ? '320k' : '128k';

    return {
      url,
      quality: servedQuality,
      headers: {
        'User-Agent': 'Dart/3.3 (dart:io)',
        Referer: 'https://www.kuwo.cn/',
      },
    };
  }

  return null;
}
```

## 7. 歌词
波点的 `musicId` 就是酷我 `rid`，MyGo 也把曲目链接指向 `https://www.kuwo.cn/play_detail/<id>`。因此直接用酷我免签名的 JSON 歌词，避免解析 `mlyric.kuwo.cn/mobi.s` 的逐字时间轴。

```http
GET https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=<id>
```

```ts
function toLrc(list: Array<Record<string, any>>): string {
  return list
    .map((line) => {
      const at = Number(line.time);
      const text = String(line.lineLyric || '').trim();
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
  const id = String(params.track.id || '');
  if (!id) return '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ctx.http.get<Record<string, any>>(
      `${LYRIC_API}/newh5/singles/songinfoandlrc`,
      {
        params: { musicId: id },
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.kuwo.cn/' },
        timeout: 15000,
      },
    );
    const list = res.data?.data?.lrclist;
    if (Array.isArray(list) && list.length) return toLrc(list);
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
  return params.track;
}
```

## 9. 登录

### 9.1 扫码流程

```text
1. GET  /api/ucenter/login/qrCode
        → data.qrCode
2. 二维码内容：https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=<qrCode>
3. 每 1.5s GET /api/ucenter/login/qrCodeStatus?qrCode=<qrCode>
        status: 2 过期 / 3 已确认 / 其他等待
4. POST /api/ucenter/users/login  { "authType": 10, "qrCode": "<qrCode>" }
        → { id | userInfo.id, token }
```

```ts
type BodianSession = { qrCode: string; createdAt: number };
const LOGIN_TTL = 4 * 60 * 1000;

function randomId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export async function loginStart(
  ctx: PluginCtx,
  params: { method: string },
): Promise<LoginResult> {
  if (params.method !== 'qr') {
    return { status: 'error', message: '不支持的登录方式', errorCode: 'UNSUPPORTED' };
  }

  const data = await getApi<Record<string, any>>(ctx, '/api/ucenter/login/qrCode', []);
  const qrCode = String(data.qrCode || '');
  if (!qrCode) {
    return { status: 'error', message: '波点未返回二维码', errorCode: 'UPSTREAM_ERROR' };
  }

  const session = randomId();
  const state: BodianSession = { qrCode, createdAt: Date.now() };
  ctx.cache.set(`login:${session}`, state, LOGIN_TTL);

  return {
    status: 'waiting',
    session,
    url: `https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=${encodeURIComponent(qrCode)}`,
    message: '请用波点音乐 App 扫码登录',
  };
}

export async function loginPoll(
  ctx: PluginCtx,
  params: { session: string },
): Promise<LoginResult> {
  const state = ctx.cache.get<BodianSession>(`login:${params.session}`);
  if (!state || Date.now() - state.createdAt > LOGIN_TTL) {
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }

  const status = await getApi<Record<string, any>>(
    ctx,
    '/api/ucenter/login/qrCodeStatus',
    [['qrCode', state.qrCode]],
  );
  const code = Number(status.status);

  if (code === 2) {
    ctx.cache.remove(`login:${params.session}`);
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }
  if (code !== 3) {
    return code === 1
      ? { status: 'scanned', session: params.session, message: '已扫码，请在手机上确认' }
      : { status: 'waiting', session: params.session };
  }

  const login = await ctx.http.post<Record<string, any>>(
    `${API}/api/ucenter/users/login`,
    { authType: 10, qrCode: state.qrCode },
    { headers: headers(ctx), timeout: 15000 },
  );

  const body = login.data || {};
  const userid = body.id || body.userInfo?.id;
  const token = body.token;
  if (!userid || !token) {
    return { status: 'error', message: '波点未返回会话', errorCode: 'UPSTREAM_ERROR' };
  }

  ctx.cache.remove(`login:${params.session}`);
  return {
    status: 'confirmed',
    session: params.session,
    credentials: { userid: String(userid), token: String(token) },
    profile: {
      nickname: body.userInfo?.name,
      avatar: https(body.userInfo?.pic),
      userId: String(userid),
    },
  };
}

export async function loginLogout(
  _ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<Record<string, never>> {
  return {};
}
```

### 9.2 登录失效判定

| 场景 | 判定 | 处理 |
|---|---|---|
| `credentials.token` 缺失 | 未登录 | 匿名链路；`checkRight.status=7` 时抛 `AUTH_REQUIRED` |
| 取链返回 `token` 无效 | 已失效 | 降档后仍失败则返回 `null`，由宿主引导重登 |
| 扫码会话超过 `LOGIN_TTL`（4 分钟） | 二维码过期 | `loginPoll` 返回 `expired` |

波点没有独立的 `loginRefresh`：凭证只在取链时被使用，失效表现为 `checkRight` / `audioUrl` 拒绝，不需要额外校验接口。

## 10. 音质映射
| 宿主 quality | 请求 format/br | 实际声明 |
|---|---|---|
| `flac` / `flac24bit` | `flac` / `2000kflac` | 按响应 `format/bitrate` |
| `320k` | `mp3` / `320kmp3` | 按响应 |
| `128k` | `mp3` / `128kmp3` | 按响应 |

服务端会静默降档，禁止按“请求档位”声明；一律读 `data.format` 与 `data.bitrate`。

## 11. 错误与降级
| 场景 | 处理 |
|---|---|
| `checkRight.status=3` | 返回 `null`（不做试听裁剪） |
| `checkRight.status=7` 且未登录 | 抛 `AUTH_REQUIRED` |
| `checkRight.status=7` 且已登录 | 换下一档，最终 `null` |
| `audioUrl` 为空 | 换下一档 |
| 二维码 `status=2` | `expired` |
| `users/login` 无 token | `UPSTREAM_ERROR`，建议用户重扫 |

## 12. 首轮联调断言
1. 搜索“周杰伦”，`resultList` 非空，首条同时有 `id`、`freeSign`、`duration`（200~400）。
2. `checkRight` 返回 `status` 为 `0/1/7` 之一（不是 `3` 时）。
3. `audioUrl` 返回 `audioHttpsUrl`，`HEAD` 请求返回 `200/206`。
4. 把 `sign` 改成空串再请求 `audioUrl`，应返回签名错误——确认必须签名。
5. `pn=0` 与 `pn=1` 结果不同，确认页码是 0 基。
6. `loginStart('qr')` 的 `url` 能被波点 App 识别；`qrCodeStatus` 最终到 `3`，`users/login` 返回 `token`。

## 13. 风险
- `sign` 的排序对象是**编码后 query 的字符**，不是参数键；改编码方式（例如把空格编成 `%20`）会直接签名失败。
- 设备号必须持久化；每次启动都换 `devid` 会触发风控。
- 波点与酷我共用曲库 id，但版权状态不同；酷我能播不代表波点能播，仍以 `checkRight` 为准。
- 歌词复用酷我接口属于工程取舍：波点原生的 `mobi.s` 是逐字时间轴 + 自定义编码，PM 里实现成本高且收益低。
