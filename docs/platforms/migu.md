# 咪咕音乐（Migu）插件实施方案

> 目标：`pm.source.migu`，源 key `mg`。匿名可搜索/取链/歌词；扫码登录后可读 `pacmtoken`，用于 HQ/SQ 与会话型接口。
## 1. 结论与范围
| 能力 | 是否实现 | 说明 |
|---|---|---|
| 搜索（music） | ✅ | `c.musicapp.migu.cn/v1.0/content/search_all.do` |
| 取链 | ✅ | `strategy/listen-url/h5/v2.4`，响应为二进制 XOR 加密 |
| 歌词 | ✅ | 搜索结果自带 `lyricUrl`，直接下载 LRC |
| 扫码登录 | ✅ | passport `qrcLogin` → `qrcquery` → `token-validate` 拿 `pacmtoken` |
| 曲目详情 | ✅ | 复用搜索结果字段，不额外发请求 |
| 榜单 | ✅ | `MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=`（§10） |
| 歌单推荐 | ✅ | `pc/bmw/page-data/playlist-square-recommend/v1.0`（§11） |
| 歌单详情 | ✅ | `MIGUM3.0/resource/playlist/song/v2.0`（§12） |
| 专辑/歌手 | ❌（v1） | 端点存在但字段多，先不做 |
| 评论 | ❌（v1） | 与播放主链路无关，不做 |
| 导入（歌单/曲目） | ❌（v1） | 依赖歌单/专辑详情 |

参考来源（3 套独立实现）：

- `fuzz1og/mplayer` → `miguDirect.ts`（搜索、h5 v2.4、XOR 解密）
- MyGo Music → `migu.js`（passport 扫码、`pacmtoken`、toneFlag 阶梯、pc v2.0 备选）
- Listen1 → `migu.js`（搜索字段兼容）

## 2. 插件声明
```ts
// src/migu/index.ts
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
  id: 'pm.source.migu',
  name: '咪咕音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '咪咕音乐搜索、播放、歌词与扫码登录',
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
      key: 'mg',
      name: '咪咕音乐',
      // SQ=无损 FLAC，HQ=320k，PQ=128k；匿名通常只有 PQ，宿主会按顺序降档
      qualities: ['flac', '320k', '128k'],
      idSpace: 'shared',
    },
  ],
  login: {
    description: '使用咪咕音乐 App 扫码登录，可提升可用音质',
    methods: [
      {
        id: 'qr',
        type: 'qr',
        label: 'App 扫码登录',
        pollIntervalMs: 1500,
      },
    ],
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

## 3. 常量、请求头与 XOR 解密
```ts
// src/migu/api.ts（常量与工具）
import type {
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  Track,
} from '../types';

const SEARCH_URL = 'https://c.musicapp.migu.cn/v1.0/content/search_all.do';
const LISTEN_URL = 'https://c.musicapp.migu.cn/strategy/listen-url/h5/v2.4';
const TOKEN_VALIDATE = 'https://c.musicapp.migu.cn/user/h5/token-validate/v3.0';
const PASSPORT = 'https://passport.migu.cn';
const QR_SOURCE = '204040';
const WEB_SOURCE = '220029';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const BASE_HEADERS: Record<string, string> = {
  ua: 'Android_migu',
  version: '6.8.8',
  channel: '1000143',
  Origin: 'http://h5.nf.migu.cn',
  Referer: 'http://h5.nf.migu.cn/',
  'User-Agent': UA,
};

/** 咪咕 XOR 换位流密钥。 */
const XOR_KEY = 'Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP';

/** ctx.auth 的形态是 { credentials, profile, loggedAt }；兼容测试宿主可能直接平铺凭证。 */
function credentials(ctx: PluginCtx): Record<string, any> {
  const auth = (ctx.auth || {}) as Record<string, any>;
  return (auth.credentials as Record<string, any>) || auth;
}

function tokenOf(ctx: PluginCtx): string {
  const value = credentials(ctx).pacmtoken;
  return typeof value === 'string' ? value : '';
}

function authHeaders(ctx: PluginCtx): Record<string, string> {
  const token = tokenOf(ctx);
  if (!token) return {};
  return { Cookie: `pacmtoken=${token}`, pacmtoken: token };
}

// QuickJS 不保证有 atob / TextDecoder，这里用纯 JS 实现，直接照抄即可。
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

/** 二进制响应：base64 → Uint8Array → 可选 XOR 解密 → UTF-8 文本。 */
function decodeBody(base64: string): string {
  const raw = base64ToBytes(base64);

  let bytes = raw;
  if (raw.length >= 4 && raw[0] === 0xab && raw[1] === 0xcd && raw[2] === 0x01) {
    const seed = raw[3];
    bytes = new Uint8Array(raw.length - 4);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (raw[i + 4] + seed - XOR_KEY.charCodeAt(i % XOR_KEY.length)) & 0xff;
    }
  }
  return utf8Decode(bytes);
}

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  if (text.startsWith('//')) return `https:${text}`;
  return text.replace(/^http:\/\//, 'https://');
}

function imageOf(raw: Record<string, any>): string {
  const items = raw.imgItems;
  if (Array.isArray(items) && items.length > 0) {
    const pick = items.find((item) => item?.imgSizeType === '02') || items[0];
    return https(pick?.img);
  }
  const albumImgs = raw.albumImgs;
  if (Array.isArray(albumImgs) && albumImgs.length > 0) return https(albumImgs[0]?.img);
  return https(raw.albumPic);
}

function artistsOf(raw: Record<string, any>): string[] {
  const source = raw.singers ?? raw.singer ?? raw.artists ?? [];
  if (Array.isArray(source)) {
    return source
      .map((item) => (typeof item === 'string' ? item : item?.name || item?.singerName || ''))
      .map((name) => String(name).trim())
      .filter(Boolean);
  }
  return String(source || '')
    .split(/[&、,，/]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function toTrack(raw: Record<string, any>): Track | null {
  const id = String(raw.contentId ?? raw.songId ?? raw.id ?? '');
  if (!id) return null;

  const album =
    (typeof raw.album === 'string' ? raw.album : raw.album?.name) ||
    raw.albums?.[0]?.name ||
    raw.albumTitle ||
    '';

  return {
    id,
    title: String(raw.songName ?? raw.name ?? ''),
    artists: artistsOf(raw),
    album: album || undefined,
    // search_all.do 的 duration 是秒；auditionList/取链返回的 interval 是毫秒
    duration:
      raw.interval != null
        ? Math.floor(Number(raw.interval) / 1000) || undefined
        : Math.floor(Number(raw.duration ?? 0)) || undefined,
    cover: imageOf(raw) || undefined,
    extra: {
      // 取链必须带 copyrightId + resourceType；搜索结果里能拿到，必须保存
      copyrightId: raw.copyrightId ? String(raw.copyrightId) : undefined,
      resourceType: raw.resourceType ? String(raw.resourceType) : '2',
      lyricUrl: https(raw.lyricUrl),
      toneFlag: raw.toneFlag ? String(raw.toneFlag) : undefined,
    },
  };
}
```

## 4. 字段映射
| 宿主字段 | 咪咕字段 | 处理 |
|---|---|---|
| `Track.id` | `contentId` | |
| `Track.title` | `songName` | |
| `Track.artists` | `singers[].name` / `singer` | 字符串时按分隔符拆 |
| `Track.album` | `album.name` / `albums[0].name` / `albumTitle` | |
| `Track.duration` | `interval` | 毫秒 → 秒 |
| `Track.cover` | `imgItems[imgSizeType=02].img` | `//` → `https:` |
| `extra.copyrightId` | `copyrightId` | 取链需要 |
| `extra.resourceType` | `resourceType` | 缺省 `2` |
| `extra.lyricUrl` | `lyricUrl` | |

## 5. 搜索
```http
GET https://c.musicapp.migu.cn/v1.0/content/search_all.do
  ?text=<关键词>&pageNo=1&pageSize=30&isCopyright=1&sort=1
  &searchSwitch={"song":1,"album":0,"singer":0,"tagSong":0,"mvSong":0,"songlist":0,"bestShow":1}
```

`searchSwitch` 由宿主 `params` 自动编码。响应：

```json
{
  "code": "000000",
  "songResultData": { "result": [ { "contentId": "...", "songName": "...", "singers": [{"name":"..."}], "album": {"name":"..."}, "imgItems": [{"img":"//...","imgSizeType":"02"}], "lyricUrl": "http://...", "interval": 240000, "copyrightId": "...", "resourceType": "2" } ] }
}
```

旧响应是 `data.songList`，两种都兼容。

```ts
export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(SEARCH_URL, {
    params: {
      text: params.query,
      pageNo: page,
      pageSize: 30,
      isCopyright: 1,
      sort: 1,
      searchSwitch: JSON.stringify({
        song: 1,
        album: 0,
        singer: 0,
        tagSong: 0,
        mvSong: 0,
        songlist: 0,
        bestShow: 1,
      }),
    },
    headers: BASE_HEADERS,
    timeout: 20000,
  });

  const body = res.data;
  if (String(body?.code) !== '000000') {
    throw ctx.error('UPSTREAM_ERROR', `咪咕搜索 code=${String(body?.code)}`, { retryable: true });
  }

  const list = body.songResultData?.result || body.data?.songList || [];
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '咪咕搜索响应缺少歌曲列表', { retryable: true });
  }

  const items = list.map(toTrack).filter((item): item is Track => !!item);
  return { items, hasMore: items.length >= 30 };
}
```

## 6. 取链
```http
GET https://c.musicapp.migu.cn/strategy/listen-url/h5/v2.4
  ?contentId=<id>&resourceType=2&netType=01&toneFlag=<PQ|HQ|SQ>&scene=
```

额外请求头：

```http
signature: 1
birth: h5page
Content-Type: application/json
```

登录后附加 `Cookie: pacmtoken=...` 与同名请求头。

响应是二进制流，可能以 `AB CD 01` 开头（加密）或直接是 JSON 文本。必须用 `responseType: 'base64'`。

解密后的 JSON：

```json
{ "code": "000000", "data": { "url": "https://...flac" } }
```

```ts
const TONE_LADDER: Record<string, string[]> = {
  flac: ['SQ', 'HQ', 'PQ'],
  '320k': ['HQ', 'PQ'],
  '128k': ['PQ'],
};

async function listenOnce(
  ctx: PluginCtx,
  track: Track,
  toneFlag: string,
): Promise<{ url: string; flag: string }> {
  const res = await ctx.http.get<string>(LISTEN_URL, {
    params: {
      contentId: track.id,
      resourceType: String(track.extra?.resourceType ?? '2'),
      netType: '01',
      toneFlag,
      scene: '',
    },
    headers: {
      ...BASE_HEADERS,
      ...authHeaders(ctx),
      signature: '1',
      birth: 'h5page',
      'Content-Type': 'application/json',
    },
    responseType: 'base64',
    timeout: 20000,
  });

  const text = decodeBody(res.data);
  let body: Record<string, any>;
  try {
    body = JSON.parse(text);
  } catch {
    throw ctx.error('UPSTREAM_ERROR', '咪咕取链响应无法解析', { retryable: true });
  }

  if (String(body.code) !== '000000') {
    return { url: '', flag: toneFlag };
  }
  return { url: https(body.data?.url), flag: toneFlag };
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const track = params.track;
  if (!track.id) return null;

  const ladder = TONE_LADDER[params.quality] ?? ['PQ'];
  for (const flag of ladder) {
    const result = await listenOnce(ctx, track, flag);
    if (result.url) {
      return {
        url: result.url,
        quality: flag === 'SQ' ? 'flac' : flag === 'HQ' ? '320k' : '128k',
        headers: {
          Referer: 'http://h5.nf.migu.cn/',
          'User-Agent': UA,
          ...(tokenOf(ctx) ? { Cookie: `pacmtoken=${tokenOf(ctx)}` } : {}),
        },
      };
    }
  }

  return null; // 版权/会员限制：交给宿主换源
}
```

> 如果 `h5/v2.4` 某天整体失效，备选是 MyGo 使用的 `POST https://c.musicapp.migu.cn/strategy/pc/listen/v2.0`（参数相同，另带 `copyrightId`，响应为 AES 加密）。本方案不把它作为主路径，避免引入第二套解密。

## 7. 歌词
搜索结果的 `lyricUrl` 就是 LRC 地址（经常是 `http://`），直接取文本。

```ts
export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string> {
  const url = String(params.track.extra?.lyricUrl ?? '');
  if (!url) return '';

  const res = await ctx.http.get<string>(url, {
    responseType: 'text',
    headers: { Referer: 'http://h5.nf.migu.cn/' },
    timeout: 15000,
  });
  return typeof res.data === 'string' ? res.data : '';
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

流程（三套实现中 MyGo 最完整）：

```text
1. GET  passport.migu.cn/login?sourceid=204040&apptype=2&forceAuthn=true
        &isPassive=false&display=wap&relayState=&logintype=3
        → 响应 Set-Cookie: mgnd_session_id / mgnd_session_create / mgnd_session_last_access
2. GET  passport.migu.cn/api/qrcWeb/qrcLogin?sourceid=204040
        → result.qrcUrl（data:image/jpeg;base64,...，直接给宿主当二维码图片）
        → result.qrc_sessionid
3. 每 1.5s GET passport.migu.cn/api/qrcWeb/qrcquery?qrc_sessionid=<sid>
        status: 4074 等待 / 4073 已扫码 / 2000 成功带 token / 4072 过期
4. GET  c.musicapp.migu.cn/user/h5/token-validate/v3.0
        ?token=<token>&type=2&sourceId=220029&activityId=MUSIC-WWW
        → 响应头 pacmtoken 或 Set-Cookie pacmtoken
```

会话数据（passport cookie + `qrc_sessionid`）放 `ctx.cache`，用随机 `session` 作 key 回传给宿主。

```ts
function randomId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** 从宿主 set-cookie（数组，每个元素一条完整 Cookie）里取需要的 cookie。 */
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

function cookieHeader(cookies: Record<string, string>): string {
  return Object.keys(cookies)
    .map((key) => `${key}=${cookies[key]}`)
    .join('; ');
}

type MiguLoginSession = {
  cookies: Record<string, string>;
  qrcSessionId: string;
  createdAt: number;
};

const LOGIN_TTL = 5 * 60 * 1000;

export async function loginStart(
  ctx: PluginCtx,
  params: { method: string },
): Promise<LoginResult> {
  if (params.method !== 'qr') {
    return { status: 'error', message: '不支持的登录方式', errorCode: 'UNSUPPORTED' };
  }

  const loginUrl =
    `${PASSPORT}/login?` +
    new URLSearchParams({
      sourceid: QR_SOURCE,
      apptype: '2',
      forceAuthn: 'true',
      isPassive: 'false',
      display: 'wap',
      relayState: '',
      logintype: '3',
    }).toString();

  const page = await ctx.http.get<string>(loginUrl, {
    responseType: 'text',
    headers: { 'User-Agent': UA, Referer: loginUrl, 'X-Requested-With': 'XMLHttpRequest' },
    timeout: 15000,
  });

  const cookies = pickCookies(page.headers['set-cookie'], [
    'mgnd_session_id',
    'mgnd_session_create',
    'mgnd_session_last_access',
  ]);

  const qr = await ctx.http.get<Record<string, any>>(
    `${PASSPORT}/api/qrcWeb/qrcLogin?sourceid=${QR_SOURCE}`,
    {
      headers: {
        'User-Agent': UA,
        Referer: loginUrl,
        'X-Requested-With': 'XMLHttpRequest',
        ...(Object.keys(cookies).length ? { Cookie: cookieHeader(cookies) } : {}),
      },
      timeout: 15000,
    },
  );

  const qrcUrl = String(qr.data?.result?.qrcUrl || '');
  const qrcSessionId = String(qr.data?.result?.qrc_sessionid || '');
  if (!qrcSessionId) {
    return { status: 'error', message: '咪咕未返回二维码会话', errorCode: 'UPSTREAM_ERROR' };
  }

  const session = randomId();
  const state: MiguLoginSession = { cookies, qrcSessionId, createdAt: Date.now() };
  ctx.cache.set(`login:${session}`, state, LOGIN_TTL);

  return {
    status: 'waiting',
    session,
    image: qrcUrl || undefined,
    message: '请用咪咕音乐 App 扫码登录',
  };
}

export async function loginPoll(
  ctx: PluginCtx,
  params: { session: string },
): Promise<LoginResult> {
  const state = ctx.cache.get<MiguLoginSession>(`login:${params.session}`);
  if (!state) return { status: 'expired', message: '二维码已过期，请重新获取' };
  if (Date.now() - state.createdAt > LOGIN_TTL) {
    ctx.cache.remove(`login:${params.session}`);
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }

  const query = await ctx.http.get<Record<string, any>>(
    `${PASSPORT}/api/qrcWeb/qrcquery?qrc_sessionid=${encodeURIComponent(state.qrcSessionId)}`,
    {
      headers: {
        'User-Agent': UA,
        Referer: `${PASSPORT}/login?sourceid=${QR_SOURCE}`,
        'X-Requested-With': 'XMLHttpRequest',
        ...(Object.keys(state.cookies).length ? { Cookie: cookieHeader(state.cookies) } : {}),
      },
      timeout: 15000,
    },
  );

  const body = query.data || {};
  const status = String(body.status);

  if (status === '4074') return { status: 'waiting', session: params.session };
  if (status === '4073') return { status: 'scanned', session: params.session, message: '已扫码，请在手机上确认' };
  if (status === '4072') {
    ctx.cache.remove(`login:${params.session}`);
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }
  if (status !== '2000') {
    return { status: 'error', message: body.message || '咪咕登录失败', errorCode: 'UPSTREAM_ERROR' };
  }

  const passToken = String(body.result?.token || '');
  if (!passToken) return { status: 'error', message: '咪咕未返回登录令牌', errorCode: 'UPSTREAM_ERROR' };

  const validateUrl =
    `${TOKEN_VALIDATE}?` +
    new URLSearchParams({
      token: passToken,
      type: '2',
      sourceId: WEB_SOURCE,
      activityId: 'MUSIC-WWW',
    }).toString();

  const validated = await ctx.http.get<Record<string, any>>(validateUrl, {
    headers: {
      ua: 'Android_migu',
      version: '6.8.8',
      channel: '1000143',
      'User-Agent': UA,
      Referer: 'https://music.migu.cn/',
      Origin: 'https://music.migu.cn',
    },
    timeout: 15000,
  });

  const headerToken = String(validated.headers['pacmtoken'] || '');
  const cookieToken = pickCookies(validated.headers['set-cookie'], ['pacmtoken']).pacmtoken;
  const bodyToken = String(validated.data?.data?.pacmtoken || validated.data?.data?.pacToken || '');
  const pacmtoken = headerToken || cookieToken || bodyToken;

  if (String(validated.data?.code) !== '000000' || !pacmtoken) {
    return { status: 'error', message: '咪咕登录令牌换取失败', errorCode: 'UPSTREAM_ERROR' };
  }

  ctx.cache.remove(`login:${params.session}`);
  return {
    status: 'confirmed',
    session: params.session,
    credentials: { pacmtoken, sourceId: WEB_SOURCE },
    profile: {},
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
| `credentials.pacmtoken` 缺失 | 未登录 | 匿名只取 `PQ` 档 |
| 取链返回 `290001` 等登录态错误 | 已失效 | 抛 `AUTH_EXPIRED`，宿主引导重新扫码 |
| `token-validate` 非 `000000` | 换取失败 | `loginPoll` 返回 `error`，建议用户重扫 |

`pacmtoken` 由 `token-validate` 一次性换取，没有续期接口；过期后只能重新扫码，因此 `loginRefresh` 不做静默续期，仅判断凭证是否存在。

## 10. 榜单

榜单列表从排行首页接口取，返回结构是「分组 → 榜单」：

```http
GET https://app.c.nf.migu.cn/pc/bmw/rank/rank-index/v1.0
```

响应 `data.contents[]` 每个分组有 `style`（如「咪咕特色榜」）与 `contents[]`，后者每项含 `rankId` / `rankName` / `imageUrl`。整理成 `TopListGroup[]` 直接返回即可。

榜单详情：

```http
GET https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do
  ?columnId=<rankId>&needAll=0
```

响应 `columnInfo.contents[].objectInfo[]`，字段与搜索结果同源：

| 宿主字段 | 咪咕字段 |
|---|---|
| `Track.id` | `contentId` |
| `Track.title` | `songName` |
| `Track.artists` | `singer`（`、` 分隔） / `artists[]` |
| `Track.album` | `album` / `albumName` |
| `Track.duration` | `duration` / `length`（毫秒） |
| `Track.cover` | `albumImgs[]` / `img1` / `img2` / `img3` |
| `extra.copyrightId` | `copyrightId`（取链必带） |
| `extra.lyricUrl` | `lrcUrl` |

```ts
const RANK_INDEX = 'https://app.c.nf.migu.cn/pc/bmw/rank/rank-index/v1.0';
const RANK_DETAIL = 'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do';

export async function getTopLists(ctx: PluginCtx): Promise<TopListGroup[]> {
  const res = await ctx.http.get<Record<string, any>>(RANK_INDEX, {
    headers: BASE_HEADERS,
    timeout: 20000,
  });
  const body = res.data || {};
  if (String(body.code) !== '000000') return [];

  const groups: TopListGroup[] = [];
  for (const section of body?.data?.contents || []) {
    const items: TopList[] = (section?.contents || [])
      .map((raw: AnyRecord): TopList | null => {
        const id = raw?.rankId;
        if (!id) return null;
        return {
          id: String(id),
          title: String(raw.rankName || ''),
          cover: https(raw.imageUrl) || undefined,
        };
      })
      .filter((item: TopList | null): item is TopList => !!item && !!item.title);
    if (items.length) groups.push({ title: String(section.style || '咪咕榜单'), items });
  }
  return groups;
}

export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(RANK_DETAIL, {
    params: { columnId: params.topList.id, needAll: 0 },
    headers: BASE_HEADERS,
    timeout: 20000,
  });
  const body = res.data || {};
  if (String(body.code) !== '000000') {
    throw ctx.error('UPSTREAM_ERROR', `咪咕榜单 code=${String(body.code)}`, { retryable: true });
  }

  // 榜单详情一次返回全部曲目（约 50 首），分页在本地切
  const raw = body?.columnInfo?.contents || [];
  const all = raw
    .map((row: AnyRecord) => toTrack(row?.objectInfo))
    .filter((item: Track | null): item is Track => !!item);

  const start = (page - 1) * PAGE_SIZE;
  return {
    items: all.slice(start, start + PAGE_SIZE),
    hasMore: start + PAGE_SIZE < all.length,
  };
}
```

> 榜单曲目的 `objectInfo` 与搜索结果字段不完全一致：它用 `singer`（字符串，`、` 分隔）而不是 `singers[]`，时长字段是 `duration`/`length`（毫秒）。`toTrack` 里两种都要兼容。

## 11. 歌单推荐

歌单广场的推荐位：

```http
GET https://app.c.nf.migu.cn/pc/bmw/page-data/playlist-square-recommend/v1.0
  ?templateVersion=2&pageNo=1
```

响应嵌套很深：`data.contents[]`（区块）→ `contents[]`（子区块）→ `contents[]`（条目）。条目里**只有带 `action` 的才是歌单**，形如：

```json
{ "action": "mgmusic://song-list-info?id=235045474", "img": "...", "logEvent": { "resourceId": "235045474" } }
```

`action` 里的 `id` 就是 `playlistId`。提取规则：

```ts
const SQUARE = 'https://app.c.nf.migu.cn/pc/bmw/page-data/playlist-square-recommend/v1.0';
const ACTION_ID = /song-list-info\?id=(\d+)/;

export async function getRecommend(ctx: PluginCtx): Promise<RecommendGroup[]> {
  const res = await ctx.http.get<Record<string, any>>(SQUARE, {
    params: { templateVersion: 2, pageNo: 1 },
    headers: BASE_HEADERS,
    timeout: 20000,
  });
  const body = res.data || {};
  if (String(body.code) !== '000000') return [];

  const items: Sheet[] = [];
  const seen = new Set<string>();

  // 递归遍历：条目结构层级不固定，按 action 识别歌单
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const action = typeof node.action === 'string' ? node.action : '';
    const matched = action.match(ACTION_ID);
    if (matched) {
      const id = matched[1];
      if (!seen.has(id)) {
        seen.add(id);
        items.push({
          id,
          title: htmlDecode(node.txt || node.title || ''),
          cover: https(node.img) || undefined,
        });
      }
    }
    Object.keys(node).forEach((key) => walk(node[key]));
  };
  walk(body?.data?.contents);

  return items.length ? [{ title: '推荐歌单', items }] : [];
}
```

> 条目常常没有独立标题（`txt` 是区块标题），此时 `title` 会退化为区块名。真正的歌单名在 §12 的 `getMusicSheetInfo` 里从歌单详情拿；推荐位只负责给出可点的条目。

## 12. 歌单详情

```http
GET https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0
  ?pageNo=<1 基>&pageSize=30&playlistId=<id>
```

响应 `data.songList[]` 与 `data.totalCount`。曲目字段与搜索**不同**，是 v5 结构：

| 宿主字段 | 咪咕 v5 字段 |
|---|---|
| `Track.id` | `contentId` |
| `Track.title` | `songName` |
| `Track.artists` | `singerList[].name` |
| `Track.album` | `album` |
| `Track.duration` | `duration`（毫秒） |
| `Track.cover` | `img1` / `img2` / `img3` |
| `extra.copyrightId` | `copyrightId` |

```ts
const PLAYLIST_SONG = 'https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0';

export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(PLAYLIST_SONG, {
    params: { pageNo: page, pageSize: PAGE_SIZE, playlistId: params.sheet.id },
    headers: BASE_HEADERS,
    timeout: 20000,
  });
  const body = res.data || {};
  if (String(body.code) !== '000000') {
    throw ctx.error(
      body.code === '200002' ? 'NOT_FOUND' : 'UPSTREAM_ERROR',
      `咪咕歌单 code=${String(body.code)}`,
      { retryable: body.code !== '200002' },
    );
  }

  const list = body?.data?.songList || [];
  const total = Number(body?.data?.totalCount || 0);
  const items = list
    .map((raw: AnyRecord) => toTrackV5(raw))
    .filter((item: Track | null): item is Track => !!item);

  return {
    items,
    hasMore: total > 0 ? page * PAGE_SIZE < total : items.length >= PAGE_SIZE,
  };
}
```

注意：歌单详情用的是**手机版 Referer**（`https://m.music.migu.cn/`），与搜索/取链的 `h5.nf.migu.cn` 不同；混用会被返回 `299997 请求不支持`。`BASE_HEADERS` 之外需要单独覆盖 `Referer`。

## 13. 其他能力

| 能力 | 结论 | 依据 |
|---|---|---|
| 专辑详情 | ❌ v1 不做 | `v1.0/album/albumInfo.do` 可用但字段与搜索差异大，收益低于成本 |
| 歌手详情 / 歌手作品 | ❌ v1 不做 | 无稳定的匿名分页端点 |
| 评论 | ❌ v1 不做 | 与播放主链路无关 |
| 导入（歌单/曲目） | ✅ 可做（依赖 §12） | 歌单详情已可用，导入按 `playlistId` 解析即可，v1 未实现 |
| 登录 | ✅ | 见 §9，`pacmtoken` 扫码 |

> 咪咕的匿名能力比早期评估的强：榜单、歌单推荐、歌单详情都免登录可用，已补入 §10~§12。

## 14. 音质映射
| 宿主 quality | toneFlag 顺序 | 实际标记 |
|---|---|---|
| `flac` | `SQ → HQ → PQ` | `SQ` 返回 flac |
| `320k` | `HQ → PQ` | `HQ` 标 320k |
| `128k` | `PQ` | `PQ` 标 128k |

匿名通常只能拿到 `PQ`；`SQ/HQ` 失败会自动降档，不会报错。

## 15. 错误与降级
| 场景 | 处理 |
|---|---|
| 搜索 `code != 000000` | `UPSTREAM_ERROR` |
| 取链解密后 `code != 000000` | 尝试下一档 toneFlag |
| 取链所有档位为空 | 返回 `null` |
| 登录态失效（`290001` 等） | 抛 `AUTH_EXPIRED`，宿主重新引导登录 |
| 二维码 `4072` | `expired` |

## 16. 首轮联调断言
1. 搜索“周杰伦”，`code === '000000'`，首条有 `contentId`、`copyrightId`、`imgItems`。
2. 对首条调 `getMediaSource(quality:'128k')`，`decodeBody` 结果以 `{` 开头，`data.url` 可播放。
3. 未登录时请求 `flac`，应自动落到 `PQ` 并返回 `quality:'128k'`，而不是抛错。
4. `loginStart('qr')` 返回的 `image` 是 `data:image/jpeg;base64,` 开头；手机扫码后 `loginPoll` 依次经历 `waiting → scanned → confirmed`。
5. `confirmed` 的 `credentials.pacmtoken` 非空，带上它再取 `flac` 应成功（账号有会员时）。
6. `getTopLists()` 返回按分组组织的榜单，至少含「咪咕特色榜」一组。
7. `getTopListDetail(27553319, 1)` 返回 30 条，首条有 `id`、`copyrightId`、`album`、`duration`。
8. `getRecommend()` 返回 12 个歌单，`id` 全为纯数字。
9. `getMusicSheetInfo(<推荐歌单 id>, 1)` 返回 30 条；换成 h5 Referer 应返回 `299997`——确认 Referer 不能混用。

## 17. 风险
- passport 二维码是 JPEG 图片而不是二维码文本；PM 宿主支持直接渲染 `image`，所以不需要在插件里解码图片（MyGo 解码是为了兼容只接受文本的宿主）。
- `h5/v2.4` 的 XOR 前缀是 `AB CD 01`；若响应直接是 JSON，`decodeBody` 会原样返回，不会误伤。
- 咪咕会按 IP/账号限流；搜索结果里没有 `copyrightId` 的曲目不要尝试取链，直接返回 `null`。
