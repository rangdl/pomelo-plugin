# QQ 音乐插件实施方案

> 目标：`pm.source.qq`，源 key `qq`。搜索/取链/歌词/榜单/推荐/专辑/歌单/评论均已可实施，其中**除取链的高音质档位外，其余只读能力全部匿名可用**；登录默认采用 **Cookie 表单导入**。宿主已支持 `redirect: 'manual'`，QQ 扫码登录可按 §9 的跳转循环实现，但本方案暂不默认实现。
>
> **2026-12-14 更正**：早先「歌单/专辑/评论要 `g_tk`，不做」的结论已被实测推翻，详见 §12。
## 1. 结论与范围
| 能力 | 是否实现 | 说明 |
|---|---|---|
| 搜索（music） | ✅ | `c.y.qq.com/soso/fcgi-bin/client_search_cp` |
| 取链 | ✅ | `u.y.qq.com/cgi-bin/musicu.fcg`：匿名 `CgiGetVkey`，登录 `UrlGetVkey` |
| 歌词 | ✅ | `c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg` |
| 登录（Cookie 导入） | ✅ | 表单填 `uin` + `qm_keyst` |
| 登录（App 扫码） | ✅ 宿主已支持 | `redirect: 'manual'` + `location` 头可逐跳收集 Cookie；见 §9 |
| 曲目详情 | ✅ | 复用搜索结果字段，不额外发请求 |
| 榜单 | ✅ | `musicu` `GetDetail` + 逐曲 `get_song_detail` 补 songmid（§10） |
| 歌单推荐 | ✅ | `PlaylistSquare.GetRecommendFeed`（§11） |
| 专辑详情 | ✅ | `fcg_v8_album_info_cp.fcg`，**匿名可用**，直接返回完整曲目列表（§12.1） |
| 歌单详情 | ✅ | `fcg_ucc_getcdinfo_byids_cp.fcg`，**匿名可用**，`song_begin`/`song_num` 分页（§12.2） |
| 评论 | ✅ | `fcg_global_comment_h5.fcg`，**匿名可用**，只读（§12.3） |
| 歌手详情 / 歌手作品 | ❌（v1） | 老接口 `fcg_v8_singer_track_cp.fcg` 已 **404 废弃**，`musicu` 路线待验证（§12.4） |
| 写操作（收藏/关注/上传） | ❌（v1） | 确实需要 `g_tk`，本期不做 |

参考来源（4 套独立实现）：

- Coda → `QQMusicAuth.swift`（扫码全流程、`hash33/hash5381`、OAuth、`QQConnectLogin.LoginServer.QQLogin`）、`QQMusicAPI.swift`（搜索/取链/歌词）
- MyGo Music → `qq.js`（`client_search_cp`、musicu 封装、`g_tk`）
- Listen1 → `qq.js`（搜索字段、歌词）
- `fuzz1og/mplayer` → `qqDirect.ts`（musicu 请求形状、vkey 字段）

## 2. 插件声明
```ts
// src/qq/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getAlbumInfo,
  getMusicSheetInfo,
  getComment,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.qq',
  name: 'QQ 音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: 'QQ 音乐搜索、播放与歌词',
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'getAlbumInfo',
    'getMusicSheetInfo',
    'getComment',
    'loginStart',
    'loginPoll',
    'loginRefresh',
    'loginLogout',
  ],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'qq',
      name: 'QQ 音乐',
      qualities: ['flac24bit', 'flac', '320k', '128k'],
    },
  ],
  login: {
    description: '从 y.qq.com 登录后的 Cookie 中复制 uin 与 qm_keyst',
    methods: [
      {
        id: 'cookie',
        type: 'form',
        label: 'Cookie 登录',
        fields: [
          { key: 'uin', label: 'QQ 号（uin 或 wxuin）', required: true, placeholder: '例如 123456789' },
          { key: 'qm_keyst', label: 'qm_keyst', type: 'secret', required: true },
          { key: 'qqmusic_key', label: 'qqmusic_key（可选）', type: 'secret' },
          { key: 'loginType', label: '登录类型（1 微信 / 2 QQ）', type: 'number', placeholder: '2' },
        ],
      },
    ],
  },
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getAlbumInfo,
  getMusicSheetInfo,
  getComment,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
};

pm.definePlugin(plugin);
```

## 3. 常量与请求封装
```ts
// src/qq/api.ts（常量与工具）
import type {
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  Track,
} from '../types';

const SEARCH_URL = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const LYRIC_URL = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg';
const MUSICU = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const STREAM_BASE = 'https://dl.stream.qqmusic.qq.com/';
const PAGE_SIZE = 30;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  Referer: 'https://y.qq.com/',
  Accept: 'application/json, text/plain, */*',
};

type Credential = {
  uin: string;
  loginKey: string;
  loginType: number;
  qqmusicKey?: string;
  qmKeyst?: string;
};

/** ctx.auth 的形态是 { credentials, profile, loggedAt }；兼容测试宿主可能直接平铺凭证。 */
function credentials(ctx: PluginCtx): Record<string, any> {
  const auth = (ctx.auth || {}) as Record<string, any>;
  return (auth.credentials as Record<string, any>) || auth;
}

function credentialOf(ctx: PluginCtx): Credential | null {
  const auth = credentials(ctx);
  const uin = String(auth.uin || '').replace(/^o/, '');
  const qmKeyst = String(auth.qm_keyst || '');
  const qqmusicKey = String(auth.qqmusic_key || '');
  const loginKey = qmKeyst || qqmusicKey;
  if (!uin || !loginKey) return null;
  return {
    uin,
    loginKey,
    loginType: Number(auth.loginType || 2) || 2,
    qqmusicKey: qqmusicKey || undefined,
    qmKeyst: qmKeyst || undefined,
  };
}

function guid(): string {
  let out = '';
  for (let i = 0; i < 10; i += 1) out += Math.floor(Math.random() * 10).toString();
  return out;
}

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  if (text.startsWith('//')) return `https:${text}`;
  return text.replace(/^http:\/\//, 'https://');
}

/** 搜索/歌词接口可能返回 JSONP，统一剥壳。 */
function parseMaybeJsonp(text: string): Record<string, any> {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('(');
    const end = trimmed.lastIndexOf(')');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start + 1, end));
    }
    throw new Error('QQ 响应不是 JSON/JSONP');
  }
}

async function getJsonp(
  ctx: PluginCtx,
  url: string,
  params: Record<string, string | number>,
): Promise<Record<string, any>> {
  // 加 format=json 让服务端直接返回 JSON；仍保留剥壳兜底
  const res = await ctx.http.get<string>(url, {
    params: { ...params, format: 'json' },
    headers: HEADERS,
    responseType: 'text',
    timeout: 20000,
  });
  return parseMaybeJsonp(String(res.data || ''));
}

async function musicu(
  ctx: PluginCtx,
  payload: Record<string, any>,
): Promise<Record<string, any>> {
  const res = await ctx.http.post<Record<string, any>>(MUSICU, payload, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://y.qq.com/',
      'Content-Type': 'application/json',
    },
    timeout: 20000,
  });
  const body = res.data || {};
  if (Number(body.code) !== 0) {
    throw ctx.error('UPSTREAM_ERROR', `QQ musicu code=${String(body.code)}`, { retryable: true });
  }
  return body;
}
```

## 4. 字段映射
| 宿主字段 | QQ 字段 | 处理 |
|---|---|---|
| `Track.id` | `songmid` | |
| `Track.title` | `songname` | |
| `Track.artists` | `singer[].name` | |
| `Track.album` | `albumname` | |
| `Track.duration` | `interval` | 已是秒 |
| `Track.cover` | `albummid` | 拼 `y.gtimg.cn/music/photo_new/T002R300x300M000{mid}.jpg` |
| `extra.mediaMid` | `media_mid` / `file.media_mid` | 取链 filename 必带 |
| `extra.songid` | `songid` | 旧接口备用 |

## 5. 搜索
```http
GET https://c.y.qq.com/soso/fcgi-bin/client_search_cp
  ?ct=24&qqmusic_ver=1298&remoteplace=txt.yqq.top&t=0&aggr=1&cr=1
  &catZhida=0&lossless=0&flag_qc=0&p=1&n=30&w=<关键词>&g_tk=5381&format=json
```

响应：

```json
{
  "code": 0,
  "data": {
    "song": {
      "totalnum": 100,
      "list": [
        {
          "songmid": "0039MnYb0qxYhV",
          "songid": 123,
          "songname": "歌名",
          "singer": [{ "name": "歌手" }],
          "albumname": "专辑",
          "albummid": "002...",
          "interval": 240,
          "media_mid": "0039MnYb0qxYhV"
        }
      ]
    }
  }
}
```

```ts
function toTrack(raw: Record<string, any>): Track | null {
  const mid = String(raw.songmid || raw.mid || '');
  if (!mid) return null;
  const mediaMid = String(raw.media_mid || raw.file?.media_mid || mid);

  return {
    id: mid,
    title: String(raw.songname || raw.name || raw.title || ''),
    artists: Array.isArray(raw.singer)
      ? raw.singer.map((item: any) => String(item?.name || '')).filter(Boolean)
      : [],
    album: raw.albumname ? String(raw.albumname) : undefined,
    duration: Number(raw.interval || 0) || undefined,
    cover: raw.albummid
      ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${raw.albummid}.jpg`
      : undefined,
    extra: {
      songmid: mid,
      mediaMid,
      songid: raw.songid ? String(raw.songid) : undefined,
      albumMid: raw.albummid ? String(raw.albummid) : undefined,
    },
  };
}

export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const body = await getJsonp(ctx, SEARCH_URL, {
    ct: 24,
    qqmusic_ver: 1298,
    remoteplace: 'txt.yqq.top',
    t: 0,
    aggr: 1,
    cr: 1,
    catZhida: 0,
    lossless: 0,
    flag_qc: 0,
    p: page,
    n: PAGE_SIZE,
    w: params.query,
    g_tk: 5381,
  });

  const list = body?.data?.song?.list;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', 'QQ 搜索响应缺少 data.song.list', { retryable: true });
  }

  const items = list.map(toTrack).filter((item: Track | null): item is Track => !!item);
  const total = Number(body?.data?.song?.totalnum || 0);
  return { items, hasMore: total > 0 ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE };
}
```

## 6. 取链
```json
POST https://u.y.qq.com/cgi-bin/musicu.fcg
{
  "comm": { "uin": 0, "format": "json", "ct": 24, "cv": 0 },
  "req_0": {
    "module": "vkey.GetVkeyServer",
    "method": "CgiGetVkey",
    "param": {
      "guid": "0123456789",
      "songmid": ["<songmid>"],
      "songtype": [0],
      "uin": "0",
      "loginflag": 1,
      "platform": "20"
    }
  }
}
```

响应 `req_0.data.midurlinfo[0].purl`，拼 `https://dl.stream.qqmusic.qq.com/`。

```json
POST https://u.y.qq.com/cgi-bin/musicu.fcg
{
  "comm": {
    "uin": 123456789, "format": "json", "ct": 24, "cv": 0,
    "authst": "<qm_keyst>", "tmeLoginType": 2
  },
  "req_0": {
    "module": "music.vkey.GetVkey",
    "method": "UrlGetVkey",
    "param": {
      "guid": "0123456789",
      "songmid": ["<songmid>"],
      "songtype": [0],
      "uin": "123456789",
      "loginflag": 1,
      "platform": "20",
      "authst": "<qm_keyst>",
      "filename": ["M800<songmid><mediaMid>.mp3"]
    }
  }
}
```

filename 前缀：

| 宿主 quality | 前缀 | 扩展名 |
|---|---|---|
| `128k` | `M500` | `mp3` |
| `320k` | `M800` | `mp3` |
| `flac` | `F000` | `flac` |
| `flac24bit` | `RS01` | `flac` |

```ts
const FILE_SPEC: Record<string, { prefix: string; ext: string; quality: string }> = {
  '128k': { prefix: 'M500', ext: 'mp3', quality: '128k' },
  '320k': { prefix: 'M800', ext: 'mp3', quality: '320k' },
  flac: { prefix: 'F000', ext: 'flac', quality: 'flac' },
  flac24bit: { prefix: 'RS01', ext: 'flac', quality: 'flac24bit' },
};

type VkeyResult = { url: string; quality: string };

async function requestVkey(
  ctx: PluginCtx,
  track: Track,
  level: string,
  credential: Credential | null,
): Promise<VkeyResult> {
  const spec = FILE_SPEC[level] || FILE_SPEC['128k'];
  const songmid = String(track.id || track.extra?.songmid || '');
  const mediaMid = String(track.extra?.mediaMid || songmid);
  const g = guid();

  // 未登录只能走 CgiGetVkey 的 M500；请求更高档没有意义
  if (!credential) {
    const body = await musicu(ctx, {
      comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
      req_0: {
        module: 'vkey.GetVkeyServer',
        method: 'CgiGetVkey',
        param: {
          guid: g,
          songmid: [songmid],
          songtype: [0],
          uin: '0',
          loginflag: 1,
          platform: '20',
        },
      },
    });
    const purl = body?.req_0?.data?.midurlinfo?.[0]?.purl;
    const url = purl ? https(purl.startsWith('http') ? purl : `${STREAM_BASE}${purl}`) : '';
    return { url, quality: '128k' };
  }

  const filename = `${spec.prefix}${songmid}${mediaMid}.${spec.ext}`;
  const body = await musicu(ctx, {
    comm: {
      uin: Number(credential.uin) || 0,
      format: 'json',
      ct: 24,
      cv: 0,
      authst: credential.loginKey,
      tmeLoginType: credential.loginType,
    },
    req_0: {
      module: 'music.vkey.GetVkey',
      method: 'UrlGetVkey',
      param: {
        guid: g,
        songmid: [songmid],
        songtype: [0],
        uin: credential.uin,
        loginflag: 1,
        platform: '20',
        authst: credential.loginKey,
        filename: [filename],
      },
    },
  });

  const info = body?.req_0?.data?.midurlinfo?.[0];
  const purl = info?.purl;
  const url = purl ? https(purl.startsWith('http') ? purl : `${STREAM_BASE}${purl}`) : '';
  return { url, quality: spec.quality };
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const credential = credentialOf(ctx);
  const priority =
    params.quality === 'flac24bit'
      ? ['flac24bit', 'flac', '320k', '128k']
      : params.quality === 'flac'
        ? ['flac', '320k', '128k']
        : params.quality === '320k'
          ? ['320k', '128k']
          : ['128k'];

  for (const level of priority) {
    // 匿名时 requestVkey 内部会自动落到 M500，不重复试高档
    if (!credential && level !== '128k') continue;

    const result = await requestVkey(ctx, params.track, level, credential);
    if (result.url) {
      return {
        url: result.url,
        quality: result.quality,
        headers: {
          Referer: 'https://y.qq.com/',
          'User-Agent': UA,
        },
      };
    }
  }

  return null; // 版权/VIP 限制
}
```

## 7. 歌词
```http
GET https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg
  ?songmid=<songmid>&format=json&nobase64=1&g_tk=5381
Referer: https://y.qq.com/portal/player.html
```

响应：`{ retcode: 0, code: 0, lyric: "[00:00.00]...", trans: "..." }`。`nobase64=1` 时 `lyric/trans` 是明文；若仍拿到 base64（不含 `[`），用下面的纯 JS 解码器解一次。

```ts
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64ToBytes(input: string): Uint8Array {
  const clean = String(input).replace(/[\s=]+/g, '');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = B64_CHARS.indexOf(clean[i]);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      i += 1;
    } else if (first < 0xe0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((first & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (first < 0xf0 && i + 2 < bytes.length) {
      out += String.fromCharCode(
        ((first & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else if (i + 3 < bytes.length) {
      let code =
        ((first & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function decodeMaybeBase64(text: string): string {
  const value = String(text || '');
  if (!value || value.includes('[')) return value;
  try {
    return utf8Decode(base64ToBytes(value));
  } catch {
    return value;
  }
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<{ lyric: string; translation?: string }> {
  const songmid = String(params.track.id || params.track.extra?.songmid || '');
  if (!songmid) return { lyric: '' };

  const body = await getJsonp(ctx, LYRIC_URL, {
    songmid,
    nobase64: 1,
    g_tk: 5381,
  });

  if (Number(body.retcode ?? body.code ?? 0) !== 0) return { lyric: '' };
  return {
    lyric: decodeMaybeBase64(String(body.lyric || '')),
    translation: body.trans ? decodeMaybeBase64(String(body.trans)) : undefined,
  };
}

export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  return params.track;
}
```

## 8. 曲目详情

`getMusicInfo` 不额外发请求：搜索响应已带齐标题、歌手、专辑、封面、时长，直接原样返回 `track`。

```ts
export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  return params.track;
}
```

## 9. 登录

### 9.1 Cookie 表单导入（默认实现）

宿主对 `type:'form'` 的交互：先展示 `fields`，用户填写后调用 `loginStart({ method:'cookie', inputs })`。因此在 `loginStart` 里直接校验并返回 `confirmed`。

```ts
export async function loginStart(
  ctx: PluginCtx,
  params: { method: string; inputs?: Record<string, any> },
): Promise<LoginResult> {
  if (params.method !== 'cookie') {
    return {
      status: 'error',
      message: '本插件未实现 QQ 扫码登录，请使用 Cookie 登录',
      errorCode: 'UNSUPPORTED',
    };
  }

  const inputs = params.inputs || {};
  const uin = String(inputs.uin || '').replace(/^o/, '').trim();
  const qmKeyst = String(inputs.qm_keyst || '').trim();
  const qqmusicKey = String(inputs.qqmusic_key || '').trim();
  const loginType = Number(inputs.loginType || 2) === 1 ? 1 : 2;

  if (!/^\d{5,}$/.test(uin)) {
    return { status: 'error', message: 'uin 必须是纯数字 QQ 号', errorCode: 'INVALID_SETTINGS' };
  }
  if (!qmKeyst && !qqmusicKey) {
    return { status: 'error', message: '请至少填写 qm_keyst 或 qqmusic_key', errorCode: 'INVALID_SETTINGS' };
  }

  return {
    status: 'confirmed',
    credentials: {
      uin,
      qm_keyst: qmKeyst || qqmusicKey,
      ...(qqmusicKey ? { qqmusic_key: qqmusicKey } : {}),
      loginType,
    },
    profile: { userId: uin },
  };
}

export async function loginPoll(
  _ctx: PluginCtx,
  _params: { session: string },
): Promise<LoginResult> {
  return { status: 'error', message: 'Cookie 登录不需要轮询', errorCode: 'UNSUPPORTED' };
}

export async function loginRefresh(ctx: PluginCtx): Promise<LoginResult> {
  const credential = credentialOf(ctx);
  if (!credential) return { status: 'expired', message: 'QQ 登录已失效，请重新粘贴 Cookie' };
  // Cookie 无法续期；能读到凭证就交给宿主重试一次，失败后会重新弹登录
  return { status: 'confirmed', credentials: credentials(ctx), profile: { userId: credential.uin } };
}

export async function loginLogout(
  _ctx: PluginCtx,
  _params: Record<string, never>,
): Promise<Record<string, never>> {
  return {};
}
```

Coda 的扫码流程是：

```text
ptqrshow → ptqrlogin(拿到 callback URL)
        → GET callback URL（302 → check_sig → 302 → graph authorize → 302 → y.qq.com?code=...）
            每一跳都要收集 Set-Cookie（p_skey 在 graph.qq.com 域，y.qq.com 的 p_skey 不能混用）
        → 从最后一跳的 Location/URL 里取 code
        → POST musicu QQConnectLogin.LoginServer.QQLogin { code } → musickey
```

PM 的实现方式：

1. 每一跳请求都传 `redirect: 'manual'`，宿主会返回 3xx 原始响应；
2. 从 `res.headers.location` 取下一跳地址（可能是相对路径，需要按当前 URL 解析）；
3. 从 `res.headers['set-cookie']` 收集该域下的 Cookie（数组，保留每个完整值）；
4. 循环到不再 3xx，从最终 `location` / 查询串里取 `code`，再调 `QQLogin`。

宿主不返回 `response.url`，但 manual 模式下每跳的 `location` 已经足够拼出完整链路。本方案默认仍用 Cookie 表单，扫码流程留作可选实现（`login.methods` 里增加 `qr` 即可）。

### 9.2 App 扫码（可选实现，宿主已具备能力）

## 10. 榜单

榜单列表直接内置（接口 `fcg_myqq_toplist.fcg` 可用，但返回 60+ 个且含大量运营位，内置常用榜单更可控）。

```ts
const TOP_LISTS: TopList[] = [
  { id: '4', title: '流行指数榜' },
  { id: '26', title: '热歌榜' },
  { id: '27', title: '新歌榜' },
  { id: '62', title: '飙升榜' },
  { id: '58', title: '说唱榜' },
  { id: '28', title: '网络歌曲榜' },
  { id: '5', title: '内地榜' },
  { id: '3', title: '欧美榜' },
  { id: '59', title: '香港地区榜' },
  { id: '61', title: '台湾地区榜' },
  { id: '16', title: '韩国榜' },
  { id: '17', title: '日本榜' },
  { id: '29', title: '影视金曲榜' },
  { id: '60', title: '抖快榜' },
  { id: '63', title: 'DJ舞曲榜' },
  { id: '65', title: '国风热歌榜' },
  { id: '72', title: '动漫音乐榜' },
  { id: '73', title: '游戏音乐榜' },
];

export async function getTopLists(): Promise<TopList[]> {
  return TOP_LISTS;
}
```

榜单详情用 `musicu` 的 `GetDetail`，**匿名可用**：

```http
POST https://u.y.qq.com/cgi-bin/musicu.fcg
Content-Type: application/json

{
  "toplist": {
    "module": "musicToplist.ToplistInfoServer",
    "method": "GetDetail",
    "param": { "topid": 26, "num": 300, "period": "" }
  },
  "comm": { "uin": 0, "format": "json", "ct": 20, "cv": 1859 }
}
```

响应路径：`toplist.data.data.song[]`，`totalNum` 是总曲数。**注意这里是 `song` 不是 `songInfoList`**（参考项目的旧代码用 `songInfoList`，当前接口已改）。

`song[]` 的元素是精简结构，只有 `songId` / `title` / `singerName` / `albumMid` / `cover` / `interval` 等展示字段，**没有 `mid`（songmid）**，而取链必须用 songmid。因此榜单曲目要补一次详情：

```http
POST https://u.y.qq.com/cgi-bin/musicu.fcg

{
  "comm": { "uin": 0, "format": "json", "ct": 24, "cv": 0 },
  "req_0": {
    "module": "music.pf_song_detail_svr",
    "method": "get_song_detail",
    "param": { "song_id": 104814582 }
  }
}
```

`req_0.data.track_info` 里有 `mid` / `singer[]` / `album.mid` / `interval`，再走 §4 的 `toTrack` 归一。

```ts
export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const body = await musicu(ctx, {
    toplist: {
      module: 'musicToplist.ToplistInfoServer',
      method: 'GetDetail',
      param: { topid: Number(params.topList.id), num: 300, period: '' },
    },
    comm: { uin: 0, format: 'json', ct: 20, cv: 1859 },
  });

  const data = body?.toplist?.data?.data || {};
  const list: any[] = Array.isArray(data.song) ? data.song : [];
  const slice = list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // song[] 没有 songmid，必须按 songId 补详情才能取链
  const items: Track[] = [];
  for (const raw of slice) {
    const songId = raw?.songId ?? raw?.id;
    if (!songId) continue;
    try {
      const detail = await musicu(ctx, {
        comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
        req_0: {
          module: 'music.pf_song_detail_svr',
          method: 'get_song_detail',
          param: { song_id: Number(songId) },
        },
      });
      const track = toTrack(detail?.req_0?.data?.track_info || {});
      if (track) items.push(track);
    } catch {
      // 单曲详情失败不影响整页
    }
  }

  return { items, hasMore: page * PAGE_SIZE < Number(data.totalNum || list.length) };
}
```

> 逐条补详情是 N 次请求。榜单一次 300 首、每页 30 首，单页最多 30 次请求，在 45s 超时内可接受。若要压缩成 1 次请求，可改为按 `songId` 批量查 `musicu` 的 `music.trackInfo.UniformRuleCtrl`——但该接口当前返回 `code:10006`（已停用），所以只能逐条。

## 11. 歌单推荐

歌单广场用 `PlaylistSquare.GetRecommendFeed`，匿名可用：

```http
POST https://u.y.qq.com/cgi-bin/musicu.fcg

{
  "comm": { "cv": 1602, "ct": 20, "format": "json" },
  "req_0": {
    "module": "music.playlist.PlaylistSquare",
    "method": "GetRecommendFeed",
    "param": { "From": 0, "Size": 12 }
  }
}
```

响应有两种结构，都要兼容：

- `req_0.data.List[].Playlist.basic`：`tid`、`title`、`cover.default_url`、`song_cnt`、`creator.nick`
- `req_0.data.v_playlist[]`：`tid`、`title`、`cover_url_medium`、`song_cnt`、`creator_info.nick`

```ts
export async function getRecommend(ctx: PluginCtx): Promise<RecommendGroup[]> {
  const body = await musicu(ctx, {
    comm: { cv: 1602, ct: 20, format: 'json' },
    req_0: {
      module: 'music.playlist.PlaylistSquare',
      method: 'GetRecommendFeed',
      param: { From: 0, Size: 12 },
    },
  });

  const data = body?.req_0?.data || {};
  let items: Sheet[] = [];

  if (Array.isArray(data.List) && data.List.length) {
    items = data.List.map((row: any) => {
      const basic = row?.Playlist?.basic || row;
      return {
        id: String(basic.tid || basic.id || ''),
        title: String(basic.title || basic.name || ''),
        cover: https(basic.cover?.default_url || basic.cover?.url) || undefined,
        creator: basic.creator?.nick,
        trackCount: basic.song_cnt,
      };
    });
  } else if (Array.isArray(data.v_playlist)) {
    items = data.v_playlist.map((row: any) => ({
      id: String(row.tid || ''),
      title: String(row.title || row.name || ''),
      cover: https(row.cover_url_medium || row.coverUrl) || undefined,
      creator: row.creator_info?.nick,
      trackCount: row.song_cnt,
    }));
  }

  const filtered = items.filter((item) => item.id && item.title);
  return filtered.length ? [{ title: '推荐歌单', items: filtered }] : [];
}
```

> 推荐位的条目点开时宿主会调 `getMusicSheetInfo`。歌单详情**匿名可用**（见 §12.2），因此推荐位可以正常展开，不需要额外登录态。

## 12. 其他能力

> **更正（2026-12-14 实测）**：早先本文把「歌单/专辑/评论」统一判为「要 `g_tk`，不做」，这是**错的**。实测这三类**只读**接口匿名（`uin=0`、仅带 `g_tk=5381` 这个固定常量）都能返回 `code:0` 的完整数据。真正需要登录态 `g_tk` 的是**写操作**（收藏、关注、上传）。
>
> 另外，`g_tk=5381` 是 QQ 网页端匿名访问时使用的**固定值**（对空 skey 做 `hash33` 的结果），不是用户凭证，直接写死即可。

| 能力 | 结论 | 依据 |
|---|---|---|
| 专辑详情 | ✅ 可实现 | `fcg_v8_album_info_cp.fcg`，匿名返回完整曲目（§12.1） |
| 歌单详情 | ✅ 可实现 | `fcg_ucc_getcdinfo_byids_cp.fcg`，匿名 + 分页（§12.2） |
| 评论（只读） | ✅ 可实现 | `fcg_global_comment_h5.fcg`，匿名可用（§12.3） |
| 歌手详情 / 作品 | ❌ v1 不做 | 老接口已 404；`musicu` 路线未验证（§12.4） |
| 歌单 / 专辑搜索 | ❌ v1 不做 | 搜索接口 `t=2/8` 返回结构与 `data.song.list` 不同，需另写映射 |
| 写操作 | ❌ v1 不做 | 收藏/关注/上传确实需要登录态 `g_tk` |
| 导入（歌单/曲目） | ✅ 依赖 §12.2 | 歌单详情可用后，导入只是把曲目批量入队 |

> 榜单与歌单推荐走 `musicu`，与取链共用同一套请求封装，**不需要 `g_tk`**。

### 12.1 专辑详情

```text
GET https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg
  ?albummid=<albummid>&format=json&g_tk=5381
Referer: https://y.qq.com/
```

响应 `data` 里直接带完整曲目列表，**不需要再逐首补 songmid**（这点和榜单不同，榜单 §10 要补）：

| 字段 | 含义 |
|---|---|
| `data.name` | 专辑名 |
| `data.aDate` | 发行日期，`YYYY-MM-DD` |
| `data.company` | 唱片公司 |
| `data.total_song_num` | 曲目总数 |
| `data.list[]` | 曲目数组 |
| `data.list[].songmid` | **songmid**，取链直接用 |
| `data.list[].songname` | 歌名 |
| `data.list[].interval` | 时长（秒） |
| `data.list[].media_mid` | 实测为 `null`，取链时要回落到 `songmid` |

注意 `data.list[].media_mid` 在专辑接口里**实测返回 `null`**，而 `filename` 拼接用的是 `media_mid`。按 §16 的风险条目，取链必须「`media_mid` 缺失时回落 `songmid`」，否则专辑来的曲目会全部拼错 filename。

```ts
export async function getAlbumInfo(
  ctx: PluginCtx,
  params: { album: { id: string } },
): Promise<AlbumInfo> {
  const albummid = params.album.id;
  const res = await ctx.http.get<AnyRecord>(
    'https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg',
    {
      params: { albummid, format: 'json', g_tk: 5381 },
      headers: { Referer: 'https://y.qq.com/' },
      timeout: 15000,
    },
  );
  const data = res.data?.data;
  if (res.status !== 200 || !data) throw ctx.error('NOT_FOUND', 'QQ 专辑不存在');
  const tracks: Track[] = (data.list || []).map((item: AnyRecord) => ({
    id: String(item.songmid),
    sourceKey: 'qq',
    title: String(item.songname || '未知曲目'),
    artists: (item.singer || []).map((s: AnyRecord) => String(s.name)),
    album: String(data.name || ''),
    duration: Number(item.interval || 0) * 1000,
    cover: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albummid}.jpg`,
    extra: { mediaMid: item.media_mid || item.songmid, albumMid: albummid },
  }));
  return {
    id: albummid,
    title: String(data.name || ''),
    cover: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albummid}.jpg`,
    description: data.company || undefined,
    publishDate: data.aDate || undefined,
    tracks,
  };
}
```

### 12.2 歌单详情

```text
GET https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg
  ?type=1&json=1&utf8=1&onlysong=0&new_format=1
  &disstid=<歌单id>&format=json&g_tk=5381
  &song_begin=<偏移>&song_num=<每页条数>
Referer: https://y.qq.com/
```

**坑：字段命名与专辑接口完全不同。** 歌单里的曲目用 `mid` 而不是 `songmid`，用 `name` 而不是 `songname`：

| 字段 | 含义 |
|---|---|
| `cdlist[0].dissname` | 歌单名 |
| `cdlist[0].logo` | 封面 |
| `cdlist[0].nick` | 创建者昵称 |
| `cdlist[0].total_song_num` | 曲目总数 |
| `cdlist[0].songlist[]` | 曲目数组（分页生效） |
| `cdlist[0].songlist[].mid` | **songmid**（不是 `songmid`） |
| `cdlist[0].songlist[].name` | 歌名（不是 `songname`） |
| `cdlist[0].songlist[].singer[]` | `{ id, mid, name }` |
| `cdlist[0].songlist[].album` | `{ id, mid, name }` 对象，不是字符串 |
| `cdlist[0].songlist[].interval` | 时长（秒） |

分页实测有效：`song_begin=0` 与 `song_begin=30` 返回不同的 10 条。`total_song_num` 给总数，据此判断 `hasMore`。

```ts
export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: { id: string }; page?: number },
): Promise<SheetInfo> {
  const disstid = params.sheet.id;
  const page = Math.max(1, Number(params.page || 1));
  const pageSize = 30;
  const res = await ctx.http.get<AnyRecord>(
    'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg',
    {
      params: {
        type: 1, json: 1, utf8: 1, onlysong: 0, new_format: 1,
        disstid, format: 'json', g_tk: 5381,
        song_begin: (page - 1) * pageSize, song_num: pageSize,
      },
      headers: { Referer: 'https://y.qq.com/' },
      timeout: 15000,
    },
  );
  const cd = res.data?.cdlist?.[0];
  if (res.status !== 200 || !cd) throw ctx.error('NOT_FOUND', 'QQ 歌单不存在');
  const tracks: Track[] = (cd.songlist || []).map((item: AnyRecord) => ({
    id: String(item.mid),                       // 注意：是 mid，不是 songmid
    sourceKey: 'qq',
    title: String(item.name || '未知曲目'),      // 注意：是 name，不是 songname
    artists: (item.singer || []).map((s: AnyRecord) => String(s.name)),
    album: String(item.album?.name || ''),
    duration: Number(item.interval || 0) * 1000,
    cover: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${item.album?.mid || ''}.jpg`,
    extra: { mediaMid: item.mid, albumMid: item.album?.mid },
  }));
  const total = Number(cd.total_song_num || 0);
  return {
    id: disstid,
    title: String(cd.dissname || ''),
    cover: cd.logo || undefined,
    creator: cd.nick || undefined,
    tracks,
    hasMore: page * pageSize < total,
  };
}
```

### 12.3 评论（只读）

```text
GET https://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg
  ?g_tk=5381&loginUin=0&hostUin=0&format=json
  &inCharset=utf8&outCharset=utf-8&notice=0
  &platform=yqq.json&needNewCode=0
  &cid=205360772&reqtype=2&biztype=1
  &topid=<songmid>&cmd=6&needmusiccrit=0
  &pagenum=<页号，0 基>&pagesize=<每页条数>
Referer: https://y.qq.com/
```

响应 `comment.commentlist[]`，`comment.commenttotal` 给总数。实测 `topid` 传 songmid 可用（如 `97773` 返回 4000 条）。**`pagenum` 是 0 基。**

| 字段 | 含义 |
|---|---|
| `comment.commenttotal` | 评论总数 |
| `comment.commentlist[].rootcommentcontent` | 正文 |
| `comment.commentlist[].nick` | 昵称 |
| `comment.commentlist[].praisenum` | 点赞数 |
| `comment.commentlist[].time` | 时间戳（秒） |

> 曲目无评论时返回 `code:0` 且 `commenttotal:0`，属正常情况，不要当错误。

### 12.4 歌手：v1 不做

老接口 `fcg_v8_singer_track_cp.fcg`（`singermid` + `begin`/`num`）实测**已返回 404**，无论参数怎么补都拿不到数据。Coda / MyGo 里仍在用这个接口的代码已经过时。

若后续要做歌手，只能走 `musicu` 的 `music.SingerInfoServer` / `music.SingerSongList` 模块，**尚未实测验证**，不在 v1 范围。`singer` 搜索（`client_search_cp` 的 `t=1`）本身仍可用，只是拿不到作品列表。


## 13. 音质映射

| 宿主 quality | filename 前缀 | 匿名 | 登录 | 声明音质 |
|---|---|---|---|---|
| `128k` | `M500…mp3` | ✅ | ✅ | `128k` |
| `320k` | `M800…mp3` | ❌ 自动落回 128k | ✅ | `320k` |
| `flac` | `F000…flac` | ❌ 自动落回 128k | ✅ | `flac` |
| `flac24bit` | `RS01…flac` | ❌ 自动落回 128k | ✅ | `flac24bit` |

匿名时 `requestVkey` 内部固定走 `CgiGetVkey`，只会拿到 `M500`；`getMediaSource` 在匿名分支直接跳过高于 `128k` 的档位，不会发出无效请求，也不会返回假的高档位标记。

## 14. 错误与降级
| 场景 | 处理 |
|---|---|
| 搜索 `code != 0` | `UPSTREAM_ERROR` |
| musicu 顶层 `code != 0` | `UPSTREAM_ERROR` |
| `req_0.code != 0` | 视为该档不可用，降档 |
| `purl` 为空 | 降档；全空返回 `null` |
| 登录凭证过期 | `loginRefresh` 返回 `expired`，宿主重新弹表单 |
| 歌词 `retcode != 0` | 返回空歌词，不抛错 |
| 已登录但 `purl` 全空 | 先降档；仍空返回 `null`，不抛 `AUTH_EXPIRED`（Cookie 可能只是过期，宿主会引导重登） |
| Cookie 缺失 `uin` 或 `qm_keyst` | 视为未登录，按匿名链路取链 |

## 15. 首轮联调断言
1. 搜索“周杰伦”，`data.song.list` 非空，首条 `songmid` 长度 14、`interval` 为秒。
2. 匿名 `getMediaSource('128k')` 返回 `dl.stream.qqmusic.qq.com` 的 URL，`HEAD` 返回 `200/206`。
3. 匿名请求 `320k` 时必须自动落回 `128k`，不能返回 320k 的假标记。
4. 歌词 `nobase64=1` 返回以 `[` 开头；若返回 base64，`decodeMaybeBase64` 能还原。
5. 粘贴正确 Cookie 后，`getMediaSource('320k')` 的 filename 以 `M800` 开头且 `purl` 非空。
6. 清空 `qm_keyst` 后调 `loginRefresh`，返回 `expired`。
7. `getTopListDetail('26', 1)` 返回 30 条，首条 `id` 是 14 位 songmid，且 `extra.mediaMid` 非空。
8. `getRecommend()` 返回 1 组 12 个歌单，每个都有 `id`、`title`、`cover`。
9. `getAlbumInfo('000MkMni19ClKG')` 匿名返回 `data.list` 非空（实测 11 首），首条 `songmid` 长度 14；`media_mid` 为 `null`，`extra.mediaMid` 必须已回落成 `songmid`。
10. `getMusicSheetInfo('7011264340', 1)` 匿名返回 `code:0`，`songlist[0].mid` 非空（**不是** `songmid` 字段），`songlist[0].name` 非空（**不是** `songname`）。
11. 同一歌单请求 `page=1` 与 `page=2`，首条 `id` 不同，`hasMore` 在 `page * 30 < total_song_num` 时为 `true`。
12. 评论接口 `topid=97773` 匿名返回 `code:0`、`commenttotal > 0`；`topid` 传一首无评论的歌时 `commenttotal` 为 `0`，不抛错。
13. `fcg_v8_singer_track_cp.fcg` 返回 404，确认该接口已废弃，代码里不应再出现。

## 16. 风险
- `media_mid` 不是 `songmid` 时，filename 拼错会直接 `purl` 为空；必须优先用搜索结果里的 `media_mid`。**专辑详情接口实测 `media_mid` 返回 `null`**，必须回落到 `songmid`，否则整张专辑的曲目都取不到链。
- **歌单详情与专辑详情的曲目字段命名不一致**：歌单用 `mid`/`name`，专辑用 `songmid`/`songname`，`album` 一个是对象一个是字符串。两套映射不能共用，写错会静默拿到 `undefined`。
- `g_tk=5381` 是匿名固定值，不是用户凭证；不要把它当成登录态传 `uin`。一旦传了非零 `uin` 但 `skey` 不匹配，接口会返回空数据而不是报错。
- QQ 对匿名 vkey 有频控，连续取链失败时不要无限重试；`UPSTREAM_ERROR` 的 `retryable` 交给宿主兜底链。
- Cookie 导入的 `uin` 若是微信登录，Cookie 里可能是 `wxuin`；表单允许用户填 `wxuin`，同时 `loginType` 选 1。
- 版权曲目即使登录也可能 `purl` 为空，这是平台限制，不是插件 bug。
- 老接口（`fcg_v8_singer_track_cp.fcg`）会在没有任何公告的情况下返回 404。参考项目里仍在使用它的代码已经过时，照抄会直接踩空。
