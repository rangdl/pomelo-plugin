# 网易云音乐（Netease）插件实施方案

> 目标：`pm.source.netease`，源 key `ne`。搜索/歌词/歌单/专辑/推荐走**明文接口**；取链与扫码登录走 **eapi**（AES-128-ECB + MD5，PM 的 `ctx.crypto` 刚好够用，不需要 RSA）。

## 1. 结论与范围

| 能力 | 是否实现 | 端点 |
|---|---|---|
| 搜索（music/artist/sheet） | ✅ | `music.163.com/api/cloudsearch/pc`（明文 POST） |
| 取链 | ✅ | eapi `/api/song/enhance/player/url/v1` |
| 歌词 | ✅ | `music.163.com/api/song/lyric`（明文 GET） |
| 歌单详情 | ✅ | `api/playlist/detail` + `api/song/detail` |
| 专辑详情 | ✅ | `api/v1/album/{id}` |
| 榜单 | ✅ | 用歌单 id（热歌榜 3778678 / 新歌榜 3779629） |
| 首页推荐 | ✅ | `api/personalized/playlist` |
| 扫码登录 | ✅ | eapi `login/qrcode/unikey` + `client/login` |
| 评论 | ❌（v1） | 需要额外加密/风控，收益低，先不做 |

参考来源（4 套独立实现）：

- `fuzz1og/mplayer` → `neteaseDirect.ts` + `neteaseWeapi.ts`（明文端点、字段、降级）
- MyGo Music → `netease.js`（eapi、扫码、`MUSIC_U`、风控码）
- Coda → `NeteaseAPI.swift` / `NeteaseCrypto.swift` / `NeteaseClient.swift`
- Listen1 → `netease.js`

> 为什么不用 weapi：weapi 的 `encSecKey` 需要**无填充 RSA**，而 PM 的 `ctx.crypto.rsaEncrypt` 是 PKCS#1 填充，算不出正确结果。eapi 只需要 AES-ECB + MD5，且 MyGo 已验证可用。

## 2. 插件声明

```ts
// src/netease/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getMusicSheetInfo,
  getAlbumInfo,
  getTopLists,
  getTopListDetail,
  getRecommend,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.netease',
  name: '网易云音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '网易云音乐搜索、播放、歌词、歌单与扫码登录',
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'getMusicSheetInfo',
    'getAlbumInfo',
    'getTopLists',
    'getTopListDetail',
    'getRecommend',
    'loginStart',
    'loginPoll',
    'loginRefresh',
    'loginLogout',
  ],
  searchTypes: ['music', 'artist', 'sheet'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'ne',
      name: '网易云音乐',
      qualities: ['flac24bit', 'flac', '320k', '128k'],
      idSpace: 'shared',
    },
  ],
  login: {
    description: '使用网易云音乐 App 扫码登录，可播放会员/无损曲目',
    methods: [{ id: 'qr', type: 'qr', label: 'App 扫码登录', pollIntervalMs: 1500 }],
  },
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getMusicSheetInfo,
  getAlbumInfo,
  getTopLists,
  getTopListDetail,
  getRecommend,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
};

pm.definePlugin(plugin);
```

## 3. 常量、eapi 加密与明文请求

```ts
// src/netease/api.ts（常量与工具）
import type {
  Album,
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  RecommendGroup,
  Sheet,
  TopList,
  Track,
} from '../types';

const SITE = 'https://music.163.com';
const EAPI_HOST = 'https://interfacepc.music.163.com';
const EAPI_KEY = 'e82ckenh8dichen8'; // 客户端协议固定密钥，不是用户凭证
const EAPI_SEP = '36cd479b6b5';
const PAGE_SIZE = 30;

const EAPI_CLIENT = {
  osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
  os: 'pc',
  appver: '3.1.17.204416',
  versioncode: '140',
  resolution: '1920x1080',
  channel: 'netease',
};

const EAPI_UA = `Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/${EAPI_CLIENT.appver}`;

const PLAIN_HEADERS: Record<string, string> = {
  accept: 'application/json, text/javascript, */*; q=0.01',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: `${SITE}/`,
};

// QuickJS 不保证有 atob，用纯 JS 解码后再转 hex。
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64ToHex(base64: string): string {
  const clean = String(base64).replace(/[\s=]+/g, '');
  let hex = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = B64_CHARS.indexOf(clean[i]);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      hex += ((buffer >> bits) & 0xff).toString(16).padStart(2, '0');
    }
  }
  return hex;
}

function deviceId(ctx: PluginCtx): string {
  const cached = ctx.cache.get<string>('device');
  if (cached) return cached;
  let raw = '';
  for (let i = 0; i < 32; i += 1) raw += Math.floor(Math.random() * 16).toString(16);
  ctx.cache.set('device', raw, 365 * 24 * 60 * 60 * 1000);
  return raw;
}

/** ctx.auth 的形态是 { credentials, profile, loggedAt }；兼容测试宿主可能直接平铺凭证。 */
function credentials(ctx: PluginCtx): Record<string, any> {
  const auth = (ctx.auth || {}) as Record<string, any>;
  return (auth.credentials as Record<string, any>) || auth;
}

function cookieOf(ctx: PluginCtx): string {
  const auth = credentials(ctx);
  return ['MUSIC_U', '__csrf', 'NMTID']
    .filter((key) => typeof auth[key] === 'string' && auth[key])
    .map((key) => `${key}=${encodeURIComponent(String(auth[key]))}`)
    .join('; ');
}

/** 宿主 set-cookie（数组，每个元素一条完整 Cookie）→ 需要的 cookie。 */
function pickCookies(headers: unknown, names: string[]): Record<string, string> {
  const lines = Array.isArray(headers) ? headers.map(String) : [String(headers || '')];
  const out: Record<string, string> = {};
  for (const line of lines) {
    for (const name of names) {
      const matched = line.match(new RegExp(`^\\s*${name}=([^;]*)`));
      if (matched && matched[1]) out[name] = matched[1];
    }
  }
  return out;
}

/**
 * eapi：
 *   text   = `${path}-36cd479b6b5-${json}-36cd479b6b5-${md5(`nobody${path}use${json}md5forencrypt`)}`
 *   params = aes-128-ecb(text, 'e82ckenh8dichen8') → base64 → hex 大写
 *   POST   = {EAPI_HOST}/eapi/<path 去掉 /api/>，body `params=<hex>`
 *   Cookie = header 里所有字段的 `k=v; ...`（网易桌面端协议要求）
 */
async function eapi<T = Record<string, any>>(
  ctx: PluginCtx,
  path: string,
  params: Record<string, unknown>,
): Promise<T> {
  const now = Date.now();
  const header: Record<string, string> = {
    ...EAPI_CLIENT,
    deviceId: deviceId(ctx),
    mobilename: '',
    buildver: String(Math.floor(now / 1000)),
    requestId: `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`,
    __csrf: '',
  };

  const auth = credentials(ctx);
  for (const key of ['MUSIC_U', '__csrf', 'NMTID']) {
    if (typeof auth[key] === 'string' && auth[key]) header[key] = String(auth[key]);
  }

  const text = JSON.stringify({ ...params, header, e_r: false });
  const digest = ctx.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const plain = `${path}-${EAPI_SEP}-${text}-${EAPI_SEP}-${digest}`;
  const encrypted = b64ToHex(
    ctx.crypto.aesEncrypt(plain, EAPI_KEY, '', 'aes-128-ecb'),
  ).toUpperCase();

  const url = `${EAPI_HOST}${path.replace(/^\/api\//, '/eapi/')}`;
  const cookie = Object.keys(header)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(header[key])}`)
    .join('; ');

  const res = await ctx.http.post<T>(
    url,
    `params=${encrypted}`,
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': EAPI_UA,
        Referer: `${SITE}/`,
        Cookie: cookie,
      },
      timeout: 20000,
    },
  );
  return res.data;
}

async function plainGet<T = Record<string, any>>(
  ctx: PluginCtx,
  path: string,
  params?: Record<string, string | number>,
): Promise<T> {
  const res = await ctx.http.get<T>(`${SITE}${path}`, {
    params,
    headers: { ...PLAIN_HEADERS, ...(credentials(ctx).MUSIC_U ? { Cookie: cookieOf(ctx) } : {}) },
    timeout: 20000,
  });
  return res.data;
}

async function plainPost<T = Record<string, any>>(
  ctx: PluginCtx,
  path: string,
  form: Record<string, string | number>,
): Promise<T> {
  const res = await ctx.http.post<T>(`${SITE}${path}`, form, {
    form: true,
    headers: { ...PLAIN_HEADERS, ...(credentials(ctx).MUSIC_U ? { Cookie: cookieOf(ctx) } : {}) },
    timeout: 20000,
  });
  return res.data;
}

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  return text.replace(/^http:\/\//, 'https://');
}

function assertCode(ctx: PluginCtx, body: Record<string, any>, label: string): void {
  if (Number(body?.code) !== 200) {
    throw ctx.error('UPSTREAM_ERROR', `${label} code=${String(body?.code)}`, { retryable: true });
  }
}
```

> `ctx.http.post` 的对象 body 默认按 JSON 发送；这里显式 `form: true`，宿主会转 `x-www-form-urlencoded`。eapi 的 body 已经是字符串 `params=...`，不会再被处理。

## 4. 字段映射

```ts
function toTrack(raw: Record<string, any>): Track | null {
  const id = raw?.id ?? raw?.songId;
  if (!id) return null;
  const artists = raw.ar || raw.artists || [];
  const album = raw.al || raw.album || {};
  return {
    id: String(id),
    title: String(raw.name || raw.songName || ''),
    artists: Array.isArray(artists)
      ? artists.map((item: any) => String(item?.name || '')).filter(Boolean)
      : [],
    album: album?.name ? String(album.name) : undefined,
    duration: raw.dt ? Math.floor(Number(raw.dt) / 1000) : Math.floor(Number(raw.duration || 0) / 1000) || undefined,
    cover: https(album?.picUrl || raw.picUrl) || undefined,
    extra: {
      albumId: album?.id ? String(album.id) : undefined,
      fee: raw.fee,
      privilege: raw.privilege,
    },
  };
}
```

## 5. 搜索

```http
POST https://music.163.com/api/cloudsearch/pc
Content-Type: application/x-www-form-urlencoded

s=<关键词>&type=<1|100|1000>&limit=30&offset=<(page-1)*30>
```

`type`：`1` 单曲、`100` 歌手、`1000` 歌单。`limit` 上限 100，超过直接 `code=400`。

```ts
export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track | Sheet | any>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const type = params.type === 'artist' ? 100 : params.type === 'sheet' ? 1000 : 1;

  const body = await plainPost<Record<string, any>>(ctx, '/api/cloudsearch/pc', {
    s: params.query,
    type,
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  assertCode(ctx, body, '网易云搜索');

  const result = body.result || {};

  if (type === 1) {
    const items = (result.songs || []).map(toTrack).filter((item: Track | null): item is Track => !!item);
    return { items, hasMore: Number(result.songCount || 0) > page * PAGE_SIZE };
  }

  if (type === 100) {
    const items = (result.artists || []).map((raw: any) => ({
      id: String(raw.id),
      name: String(raw.name || ''),
      avatar: https(raw.picUrl || raw.img1v1Url) || undefined,
    }));
    return { items, hasMore: Number(result.artistCount || 0) > page * PAGE_SIZE };
  }

  const items = (result.playlists || []).map((raw: any) => ({
    id: String(raw.id),
    title: String(raw.name || ''),
    cover: https(raw.coverImgUrl || raw.picUrl) || undefined,
    creator: raw.creator?.nickname,
    trackCount: raw.trackCount,
    description: raw.description,
  }));
  return { items, hasMore: Number(result.playlistCount || 0) > page * PAGE_SIZE };
}
```

## 6. 取链（eapi）

```http
POST https://interfacepc.music.163.com/eapi/song/enhance/player/url/v1
body: params=<hex>
```

加密前的 JSON：

```json
{ "ids": "[123456]", "level": "exhigh", "encodeType": "mp3", "e_r": false, "header": { ... } }
```

`ids` 是**字符串形式的数组**，不是数组。

```ts
const LEVELS: Record<string, string> = {
  '128k': 'standard',
  '320k': 'exhigh',
  flac: 'lossless',
  flac24bit: 'hires',
};

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const id = Number(params.track.id);
  if (!Number.isFinite(id)) return null;

  const priority =
    params.quality === 'flac24bit'
      ? ['hires', 'lossless', 'exhigh', 'standard']
      : params.quality === 'flac'
        ? ['lossless', 'exhigh', 'standard']
        : params.quality === '320k'
          ? ['exhigh', 'standard']
          : ['standard'];

  for (const level of priority) {
    const body = await eapi<Record<string, any>>(ctx, '/api/song/enhance/player/url/v1', {
      ids: JSON.stringify([id]),
      level,
      encodeType: level === 'lossless' || level === 'hires' ? 'flac' : 'mp3',
    });
    assertCode(ctx, body, '网易云取链');

    const item = Array.isArray(body.data) ? body.data[0] : null;
    const url = https(item?.url);
    if (!url) continue;

    const actualLevel = String(item.level || level);
    const quality =
      actualLevel === 'hires'
        ? 'flac24bit'
        : actualLevel === 'lossless'
          ? 'flac'
          : Number(item.br) >= 300000
            ? '320k'
            : '128k';

    return {
      url,
      quality,
      headers: {
        Referer: `${SITE}/`,
        'User-Agent': PLAIN_HEADERS['User-Agent'],
      },
    };
  }

  return null; // VIP / 无版权
}
```

## 7. 歌词

```http
GET https://music.163.com/api/song/lyric?id=<id>&lv=1&kv=1&tv=-1
```

响应：`lrc.lyric` 主歌词，`tlyric.lyric` 翻译。两者都返回给宿主，由宿主决定显示方式。

```ts
export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<{ lyric: string; translation?: string }> {
  const body = await plainGet<Record<string, any>>(ctx, '/api/song/lyric', {
    id: params.track.id,
    lv: 1,
    kv: 1,
    tv: -1,
  });
  ASSERT_OPTIONAL(body);
  return {
    lyric: String(body?.lrc?.lyric || ''),
    translation: body?.tlyric?.lyric ? String(body.tlyric.lyric) : undefined,
  };
}

// 歌词接口没歌词时也可能 code=200 + lrc.lyric=''，不要因为空歌词抛错
function ASSERT_OPTIONAL(_body: Record<string, any>): void {}
```

## 8. 歌单、专辑、榜单、推荐

### 8.1 歌单

```http
GET https://music.163.com/api/playlist/detail?id=<playlistId>
```

响应 `result.playlist`：`name`、`coverImgUrl`、`trackCount`、`trackIds[{id}]`、可能带 `tracks`（通常不完整）。

分页策略：按 `trackIds` 切片（每页 100），再批量查 `api/song/detail?ids=[...]` 补全曲目。

```http
GET https://music.163.com/api/song/detail?ids=[1,2,3]
```

```ts
const SHEET_PAGE = 100;

export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const detail = await plainGet<Record<string, any>>(ctx, '/api/playlist/detail', {
    id: params.sheet.id,
  });
  const playlist = detail?.result?.playlist || detail?.playlist;
  if (!playlist) throw ctx.error('UPSTREAM_ERROR', '网易云歌单不存在', { retryable: false });

  const ids: string[] = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.map((item: any) => String(item.id))
    : Array.isArray(playlist.tracks)
      ? playlist.tracks.map((item: any) => String(item.id))
      : [];

  const slice = ids.slice((page - 1) * SHEET_PAGE, page * SHEET_PAGE);
  if (!slice.length) return { items: [], hasMore: false };

  const songs = await plainGet<Record<string, any>>(ctx, '/api/song/detail', {
    ids: JSON.stringify(slice.map(Number)),
  });
  const items = (songs.songs || []).map(toTrack).filter((item: Track | null): item is Track => !!item);

  return { items, hasMore: page * SHEET_PAGE < ids.length };
}
```

### 8.2 专辑

```http
GET https://music.163.com/api/v1/album/<albumId>
```

响应 `{ code: 200, album: {...}, songs: [...] }`。**不要**用 `/api/album/{id}`，mplayer 实测会 `code=-462`。

```ts
export async function getAlbumInfo(
  ctx: PluginCtx,
  params: { album: Album; page: number },
): Promise<Page<Track>> {
  const body = await plainGet<Record<string, any>>(ctx, `/api/v1/album/${params.album.id}`);
  assertCode(ctx, body, '网易云专辑');
  const items = (body.songs || []).map(toTrack).filter((item: Track | null): item is Track => !!item);

  // 专辑接口一次返回全部曲目；分页在本地切
  const page = Math.max(1, Math.floor(params.page || 1));
  const start = (page - 1) * PAGE_SIZE;
  return { items: items.slice(start, start + PAGE_SIZE), hasMore: start + PAGE_SIZE < items.length };
}
```

### 8.3 榜单

榜单本质是官方歌单：

```ts
const TOPLISTS: TopList[] = [
  { id: '3778678', title: '热歌榜' },
  { id: '3779629', title: '新歌榜' },
];
```

```ts
export async function getTopLists(
  _ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<TopList[]> {
  return TOPLISTS;
}

export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  return getMusicSheetInfo(ctx, {
    sheet: { id: params.topList.id, title: params.topList.title },
    page: params.page,
  });
}
```

### 8.4 首页推荐

```http
GET https://music.163.com/api/personalized/playlist?limit=12
```

```ts
export async function getRecommend(
  ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<RecommendGroup[]> {
  const body = await plainGet<Record<string, any>>(ctx, '/api/personalized/playlist', {
    limit: 12,
  });
  const list = Array.isArray(body?.result) ? body.result : [];
  return [
    {
      title: '推荐歌单',
      items: list.map((raw: any) => ({
        id: String(raw.id),
        title: String(raw.name || ''),
        cover: https(raw.picUrl) || undefined,
        trackCount: raw.trackCount,
        description: raw.copywriter || raw.description,
      })),
    },
  ];
}
```

## 9. 扫码登录

```text
1. eapi POST /api/login/qrcode/unikey  { type: 3 }
        → { code:200, unikey }
2. 二维码内容：https://music.163.com/login?codekey=<unikey>
3. eapi POST /api/login/qrcode/client/login  { key: <unikey>, type: 3 }
        code: 800 过期 / 801 等待 / 802 已扫待确认 / 803 成功
4. 803 时响应 Set-Cookie 里有 MUSIC_U / __csrf / NMTID
```

```ts
type NeSession = { unikey: string; createdAt: number };
const LOGIN_TTL = 3 * 60 * 1000;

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

  const body = await eapi<Record<string, any>>(ctx, '/api/login/qrcode/unikey', { type: 3 });
  const unikey = String(body?.unikey || '');
  if (Number(body?.code) !== 200 || !unikey) {
    return { status: 'error', message: '网易云未返回二维码', errorCode: 'UPSTREAM_ERROR' };
  }

  const session = randomId();
  ctx.cache.set(`login:${session}`, { unikey, createdAt: Date.now() } as NeSession, LOGIN_TTL);

  return {
    status: 'waiting',
    session,
    url: `${SITE}/login?codekey=${encodeURIComponent(unikey)}`,
    message: '请用网易云音乐 App 扫码，并在手机上确认',
  };
}

export async function loginPoll(
  ctx: PluginCtx,
  params: { session: string },
): Promise<LoginResult> {
  const state = ctx.cache.get<NeSession>(`login:${params.session}`);
  if (!state || Date.now() - state.createdAt > LOGIN_TTL) {
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }

  // eapi 的响应头需要在 post 之后取，这里直接复用底层请求，拿到 headers
  const now = Date.now();
  const header: Record<string, string> = {
    ...EAPI_CLIENT,
    deviceId: deviceId(ctx),
    mobilename: '',
    buildver: String(Math.floor(now / 1000)),
    requestId: `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`,
    __csrf: '',
  };
  const path = '/api/login/qrcode/client/login';
  const text = JSON.stringify({ key: state.unikey, type: 3, header, e_r: false });
  const digest = ctx.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const plain = `${path}-${EAPI_SEP}-${text}-${EAPI_SEP}-${digest}`;
  const encrypted = b64ToHex(ctx.crypto.aesEncrypt(plain, EAPI_KEY, '', 'aes-128-ecb')).toUpperCase();

  const res = await ctx.http.post<Record<string, any>>(
    `${EAPI_HOST}/eapi/login/qrcode/client/login`,
    `params=${encrypted}`,
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': EAPI_UA,
        Referer: `${SITE}/`,
        Cookie: Object.keys(header)
          .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(header[key])}`)
          .join('; '),
      },
      timeout: 20000,
    },
  );

  const code = Number(res.data?.code);
  if (code === 800) {
    ctx.cache.remove(`login:${params.session}`);
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }
  if (code === 801) return { status: 'waiting', session: params.session };
  if (code === 802) return { status: 'scanned', session: params.session, message: '已扫码，请在手机上确认' };

  if (code !== 803) {
    return { status: 'error', message: '网易云登录失败', errorCode: 'UPSTREAM_ERROR' };
  }

  const cookies = pickCookies(res.headers['set-cookie'], [
    'MUSIC_U',
    '__csrf',
    'NMTID',
  ]);
  if (!cookies.MUSIC_U) {
    return { status: 'error', message: '网易云未返回 MUSIC_U', errorCode: 'UPSTREAM_ERROR' };
  }

  ctx.cache.remove(`login:${params.session}`);
  return {
    status: 'confirmed',
    session: params.session,
    credentials: cookies,
    profile: {},
  };
}

export async function loginRefresh(ctx: PluginCtx): Promise<LoginResult> {
  const current = credentials(ctx);
  if (!current.MUSIC_U) return { status: 'expired', message: '登录已失效' };

  try {
    const body = await eapi<Record<string, any>>(ctx, '/api/nuser/account/get', {});
    if (Number(body?.code) !== 200) return { status: 'expired', message: '登录已失效，请重新扫码' };
    const profile = body?.profile || {};
    return {
      status: 'confirmed',
      credentials: {
        MUSIC_U: String(current.MUSIC_U),
        ...(body?.account?.csrfToken ? { __csrf: String(body.account.csrfToken) } : {}),
      },
      profile: {
        nickname: profile.nickname,
        avatar: https(profile.avatarUrl),
        userId: profile.userId ? String(profile.userId) : undefined,
        vip: Number(profile.vipType || 0) > 0,
      },
    };
  } catch {
    return { status: 'expired', message: '登录已失效，请重新扫码' };
  }
}

export async function loginLogout(
  _ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<Record<string, never>> {
  return {};
}
```

## 10. 音质映射

| 宿主 quality | eapi level | encodeType | 实际声明 |
|---|---|---|---|
| `128k` | `standard` | `mp3` | 按 `br` |
| `320k` | `exhigh` | `mp3` | 按 `br` |
| `flac` | `lossless` | `flac` | `lossless` |
| `flac24bit` | `hires` | `flac` | `hires` |

匿名账号通常只拿到 `standard`；会员档位失败会自动降档，不抛错。

## 11. 错误与降级

| 场景 | 处理 |
|---|---|
| 明文接口 `code != 200` | `UPSTREAM_ERROR`，带 code |
| eapi `code == -460/460` | 风控；`retryable: true`，提示稍后重试 |
| eapi `code == 301/302/401` | 抛 `AUTH_EXPIRED` |
| 取链 `url` 为空 | 降档；全空返回 `null` |
| 歌单 `tracks` 不完整 | 用 `trackIds` + `song/detail` 补全 |
| 歌词为空 | 返回 `{ lyric: '' }`，不抛错 |

## 12. 首轮联调断言

1. `search('周杰伦', 1, 'music')` 返回 `result.songs`，首条 `ar[].name` 非空、`dt` 是毫秒。
2. 取首条 id 调 `getMediaSource(quality:'320k')`，`data[0].url` 以 `http` 开头；`HEAD` 返回 `200/206`。
3. 歌词接口返回 `lrc.lyric` 以 `[` 开头（纯音乐可能为空）。
4. `getMusicSheetInfo` 对热歌榜 `3778678` 第 1 页返回 100 条，第 2 页内容不同。
5. `loginStart('qr')` 的 `url` 能被网易云 App 识别；`loginPoll` 依次 801 → 802 → 803，`credentials.MUSIC_U` 非空。
6. 把 `MUSIC_U` 删掉再调 `loginRefresh`，返回 `expired`。

## 13. 风险

- 明文 `playlist/detail` 有时只给 `trackIds`，一定走 `song/detail` 补全，不要假设 `tracks` 完整。
- eapi 的 Cookie 头里塞了整个 header（网易桌面端协议），少字段可能触发 `-460`；不要"优化"掉。
- `deviceId` 必须持久化；每次换设备号会增加风控概率。
- `hires` 只有部分账号/曲目可用，失败降档即可，不要把它当作必得档位。
