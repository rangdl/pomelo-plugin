# Bilibili 音频插件实施方案

> 目标：`pm.source.bilibili`，源 key `bili`。把 B 站视频当作单曲：搜索视频 → 取 `cid` → 取 DASH 音频流（AAC-LC）→ 可选字幕转 LRC。匿名可播 132k 左右；登录用官方扫码接口。
## 1. 结论与范围
| 能力 | 是否实现 | 说明 |
|---|---|---|
| 搜索（music） | ✅ | `/x/web-interface/wbi/search/type?search_type=video` |
| 取链 | ✅ | `/x/player/pagelist` 取 cid → `/x/player/wbi/playurl` 取 DASH 音频 |
| 歌词 | ✅（字幕） | `/x/player/wbi/v2` 取字幕 JSON，转 LRC；没有字幕返回空 |
| 扫码登录 | ✅ | `/x/passport-login/web/qrcode/generate` + `poll` |
| 曲目详情 | ✅ | 直接复用搜索结果字段，不额外发请求 |
| 歌单/专辑/歌手/榜单 | ❌ | B 站没有对应语义，不实现 |
| 评论 | ❌ | 与播放主链路无关，不做 |
| 导入（歌单/曲目） | ❌ | 依赖歌单/专辑语义，不做 |

参考来源（2 套独立实现）：

- MyGo Music → `bilibili.js`（WBI、buvid3、playurl、扫码）
- Listen1 → `bilibili.js`（搜索字段、playurl）

## 2. 插件声明
```ts
// src/bilibili/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.bilibili',
  name: 'Bilibili 音频',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: 'Bilibili 视频音频搜索与播放',
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'loginStart',
    'loginPoll',
    'loginRefresh',
    'loginLogout',
  ],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'bili',
      name: 'Bilibili',
      // DASH 匿名音频通常是 AAC-LC 132k 左右；登录不改变编码档位
      qualities: ['128k'],
      idSpace: 'shared',
    },
  ],
  login: {
    description: '使用 Bilibili App 扫码登录，可播放更高码率并解锁部分投稿',
    methods: [{ id: 'qr', type: 'qr', label: 'App 扫码登录', pollIntervalMs: 2000 }],
  },
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
};

pm.definePlugin(plugin);
```

## 3. 常量、Cookie 与 WBI 签名
```ts
// src/bilibili/api.ts（常量与工具）
import type {
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  Track,
} from '../types';

const API = 'https://api.bilibili.com';
const PASSPORT = 'https://passport.bilibili.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

/** ctx.auth 的形态是 { credentials, profile, loggedAt }；兼容测试宿主可能直接平铺凭证。 */
function credentials(ctx: PluginCtx): Record<string, any> {
  const auth = (ctx.auth || {}) as Record<string, any>;
  return (auth.credentials as Record<string, any>) || auth;
}

function authCookies(ctx: PluginCtx): Record<string, string> {
  const auth = credentials(ctx);
  const out: Record<string, string> = {};
  for (const key of ['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3']) {
    const value = auth[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.keys(cookies)
    .map((key) => `${key}=${cookies[key]}`)
    .join('; ');
}

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  if (text.startsWith('//')) return `https:${text}`;
  return text.replace(/^http:\/\//, 'https://');
}

function stripTags(input: unknown): string {
  return String(input ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
}

function parseDuration(input: unknown): number | undefined {
  const text = String(input ?? '');
  const parts = text.split(':').map((part) => Number(part));
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return undefined;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return undefined;
}

/** 取 buvid3；失败不阻塞，部分接口不带也能返回。 */
async function ensureBuvid3(ctx: PluginCtx): Promise<string> {
  const cached = ctx.cache.get<string>('buvid3');
  if (cached) return cached;

  try {
    const res = await ctx.http.get<Record<string, any>>(`${API}/x/frontend/finger/spi`, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      timeout: 15000,
    });
    const b3 = String(res.data?.data?.b_3 || '');
    if (b3) {
      ctx.cache.set('buvid3', b3, 6 * 60 * 60 * 1000);
      return b3;
    }
  } catch (error) {
    ctx.log.warn('[bilibili] 获取 buvid3 失败', error);
  }
  return '';
}

async function baseHeaders(ctx: PluginCtx): Promise<Record<string, string>> {
  const cookies = authCookies(ctx);
  const buvid3 = cookies.buvid3 || (await ensureBuvid3(ctx));
  if (buvid3) cookies.buvid3 = buvid3;

  return {
    'User-Agent': UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    ...(Object.keys(cookies).length ? { Cookie: cookieHeader(cookies) } : {}),
  };
}

/** 从宿主 set-cookie（数组，每个元素一条完整 Cookie）里按名字取 cookie。 */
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

// ---------- WBI ----------

type WbiKeys = { imgKey: string; subKey: string };

function keyFromUrl(url: unknown): string {
  const text = String(url || '');
  const file = text.slice(text.lastIndexOf('/') + 1);
  return file.split('.')[0];
}

function mixinKey(imgKey: string, subKey: string): string {
  const raw = `${imgKey}${subKey}`;
  return MIXIN_TAB.map((index) => raw[index] || '').join('').slice(0, 32);
}

async function getWbiKeys(ctx: PluginCtx): Promise<WbiKeys> {
  const cached = ctx.cache.get<WbiKeys>('wbi');
  if (cached?.imgKey && cached?.subKey) return cached;

  const res = await ctx.http.get<Record<string, any>>(`${API}/x/web-interface/nav`, {
    headers: await baseHeaders(ctx),
    timeout: 15000,
  });
  const imgKey = keyFromUrl(res.data?.data?.wbi_img?.img_url);
  const subKey = keyFromUrl(res.data?.data?.wbi_img?.sub_url);
  if (!imgKey || !subKey) {
    throw ctx.error('UPSTREAM_ERROR', 'Bilibili 未返回 WBI 密钥', { retryable: true });
  }
  const keys = { imgKey, subKey };
  ctx.cache.set('wbi', keys, 6 * 60 * 60 * 1000);
  return keys;
}

function encodeWbi(
  ctx: PluginCtx,
  params: Record<string, string | number>,
  keys: WbiKeys,
): Record<string, string | number> {
  const mixin = mixinKey(keys.imgKey, keys.subKey);
  const withTs: Record<string, string | number> = {
    ...params,
    wts: Math.floor(Date.now() / 1000),
  };
  const query = Object.keys(withTs)
    .sort()
    .map((key) => {
      const value = String(withTs[key]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
  return { ...withTs, w_rid: ctx.crypto.md5(query + mixin) };
}

async function wbiGet<T = Record<string, any>>(
  ctx: PluginCtx,
  path: string,
  params: Record<string, string | number>,
): Promise<T> {
  const keys = await getWbiKeys(ctx);
  const res = await ctx.http.get<T>(`${API}${path}`, {
    params: encodeWbi(ctx, params, keys),
    headers: await baseHeaders(ctx),
    timeout: 20000,
  });
  return res.data;
}
```

## 4. 字段映射
| 宿主字段 | B 站字段 | 处理 |
|---|---|---|
| `Track.id` | `bvid` | |
| `Track.title` | `title` | 去 `<em>` 标签 |
| `Track.artists` | `author` | 单个 UP 主 |
| `Track.duration` | `duration` | `mm:ss` / `h:mm:ss` → 秒 |
| `Track.cover` | `pic` | `//` → `https:` |
| `extra.bvid` | `bvid` | 取链/歌词使用 |
| `extra.cid` | `pagelist[0].cid` | 首次取链后回填到 track.extra 不可持久，按需重取 |

## 5. 搜索
```http
GET https://api.bilibili.com/x/web-interface/wbi/search/type
  ?search_type=video&keyword=<关键词>&page=<页码>&page_size=30&wts=...&w_rid=...
```

响应：

```json
{
  "code": 0,
  "data": {
    "result": [
      {
        "type": "video",
        "bvid": "BV1xx411c7mD",
        "aid": 123,
        "title": "标题<em class=\"keyword\">关键词</em>",
        "author": "UP 主",
        "mid": 456,
        "pic": "//i0.hdslb.com/bfs/archive/xxx.jpg",
        "duration": "03:45",
        "pubdate": 1700000000
      }
    ],
    "numPages": 50
  }
}
```

```ts
export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const data = await wbiGet<Record<string, any>>(ctx, '/x/web-interface/wbi/search/type', {
    search_type: 'video',
    keyword: params.query,
    page,
    page_size: 30,
  });

  if (data.code !== 0) {
    throw ctx.error('UPSTREAM_ERROR', `Bilibili 搜索 code=${String(data.code)}`, { retryable: true });
  }

  const list = data.data?.result;
  if (!Array.isArray(list)) return { items: [], hasMore: false };

  const items = list
    .filter((item) => item?.type === 'video' && item?.bvid)
    .map((item): Track => ({
      id: String(item.bvid),
      title: stripTags(item.title),
      artists: [String(item.author || '')].filter(Boolean),
      duration: parseDuration(item.duration),
      cover: https(item.pic) || undefined,
      extra: {
        bvid: String(item.bvid),
        aid: item.aid ? String(item.aid) : undefined,
        mid: item.mid ? String(item.mid) : undefined,
        pubdate: item.pubdate || undefined,
      },
    }));

  const totalPages = Number(data.data?.numPages ?? 0);
  return {
    items,
    hasMore: totalPages > 0 ? page < totalPages : items.length >= 30,
  };
}
```

## 6. 取链
第一步取 `cid`（一个视频可能有多 P，取第一 P）：

```http
GET https://api.bilibili.com/x/player/pagelist?bvid=<bvid>
```

```json
{ "code": 0, "data": [ { "cid": 123456, "page": 1, "part": "..." } ] }
```

第二步取播放地址：

```http
GET https://api.bilibili.com/x/player/wbi/playurl
  ?bvid=<bvid>&cid=<cid>&fnval=16&fourk=1&wts=...&w_rid=...
```

`fnval=16` 表示 DASH。响应：

```json
{
  "code": 0,
  "data": {
    "dash": {
      "audio": [
        {
          "baseUrl": "https://...m4s",
          "backupUrl": ["https://..."],
          "bandwidth": 132000,
          "codecs": "mp4a.40.2",
          "mimeType": "audio/mp4"
        }
      ]
    },
    "durl": [ { "url": "https://...mp4" } ]
  }
}
```

只选 `codecs` 以 `mp4a.40.2` 开头的 AAC-LC。`mp4a.40.5` 是 HE-AAC，部分播放器不支持，PM 没有转码管线，跳过。

```ts
async function fetchCid(ctx: PluginCtx, bvid: string): Promise<string> {
  const res = await ctx.http.get<Record<string, any>>(`${API}/x/player/pagelist`, {
    params: { bvid },
    headers: await baseHeaders(ctx),
    timeout: 20000,
  });
  if (res.data?.code !== 0) {
    throw ctx.error('UPSTREAM_ERROR', `Bilibili pagelist code=${String(res.data?.code)}`, {
      retryable: true,
    });
  }
  const cid = res.data?.data?.[0]?.cid;
  return cid ? String(cid) : '';
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const bvid = String(params.track.extra?.bvid ?? params.track.id ?? '');
  if (!bvid) return null;

  const cid = String(params.track.extra?.cid ?? '') || (await fetchCid(ctx, bvid));
  if (!cid) return null;

  const data = await wbiGet<Record<string, any>>(ctx, '/x/player/wbi/playurl', {
    bvid,
    cid,
    fnval: 16,
    fourk: 1,
  });

  if (data.code !== 0) {
    throw ctx.error('UPSTREAM_ERROR', `Bilibili playurl code=${String(data.code)}`, {
      retryable: true,
    });
  }

  const audios: any[] = data.data?.dash?.audio || [];
  const aac = audios
    .filter((item) => String(item?.codecs || '').startsWith('mp4a.40.2'))
    .sort((a, b) => Number(b?.bandwidth || 0) - Number(a?.bandwidth || 0));

  const picked = aac[0];
  const url = https(picked?.baseUrl || picked?.base_url || data.data?.durl?.[0]?.url || '');
  if (!url) return null;

  return {
    url,
    quality: '128k',
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.bilibili.com/',
      Origin: 'https://www.bilibili.com',
    },
  };
}
```

> B 站 CDN 对 `Referer` 校验严格，`headers` 必须原样交给播放器；缺少 Referer 会 403。

## 7. 歌词
B 站没有歌词，只有字幕。取字幕列表：

```http
GET https://api.bilibili.com/x/player/wbi/v2?bvid=<bvid>&cid=<cid>&wts=...&w_rid=...
```

响应 `data.subtitle.subtitles[]`，每项有 `lan`、`lan_doc`、`subtitle_url`。字幕 JSON：

```json
{ "body": [ { "from": 1.23, "to": 2.34, "content": "歌词" } ] }
```

按 `from` 转 `[mm:ss.xx]`。优先 `zh-CN`，否则第一项。

```ts
function subtitleToLrc(body: Array<Record<string, any>>): string {
  return body
    .map((line) => {
      const at = Number(line.from);
      const text = String(line.content || '').trim();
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
  const bvid = String(params.track.extra?.bvid ?? params.track.id ?? '');
  if (!bvid) return '';

  const cid = String(params.track.extra?.cid ?? '') || (await fetchCid(ctx, bvid));
  if (!cid) return '';

  const info = await wbiGet<Record<string, any>>(ctx, '/x/player/wbi/v2', { bvid, cid });
  const subtitles: any[] = info.data?.subtitle?.subtitles || [];
  if (!subtitles.length) return '';

  const picked =
    subtitles.find((item) => String(item.lan).startsWith('zh')) ||
    subtitles.find((item) => String(item.lan).startsWith('ai-zh')) ||
    subtitles[0];

  const subtitleUrl = https(picked?.subtitle_url || '');
  if (!subtitleUrl) return '';

  const res = await ctx.http.get<Record<string, any>>(subtitleUrl, {
    headers: await baseHeaders(ctx),
    timeout: 15000,
  });
  const body = res.data?.body;
  return Array.isArray(body) ? subtitleToLrc(body) : '';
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
1. GET  https://passport.bilibili.com/x/passport-login/web/qrcode/generate
        → data.url（二维码内容，宿主可直接渲染）
        → data.qrcode_key
2. 每 2s GET .../qrcode/poll?qrcode_key=<key>
        data.code = 86101 未扫码 / 86090 已扫码 / 0 成功
3. 成功时响应 Set-Cookie 里有 SESSDATA / bili_jct / DedeUserID
```

```ts
type BiliSession = { qrcodeKey: string; createdAt: number };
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

  const res = await ctx.http.get<Record<string, any>>(
    `${PASSPORT}/x/passport-login/web/qrcode/generate`,
    {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      timeout: 15000,
    },
  );

  const url = String(res.data?.data?.url || '');
  const key = String(res.data?.data?.qrcode_key || '');
  if (!url || !key) {
    return { status: 'error', message: 'Bilibili 未返回二维码', errorCode: 'UPSTREAM_ERROR' };
  }

  const session = randomId();
  const state: BiliSession = { qrcodeKey: key, createdAt: Date.now() };
  ctx.cache.set(`login:${session}`, state, LOGIN_TTL);

  return { status: 'waiting', session, url, message: '请用 Bilibili App 扫码登录' };
}

export async function loginPoll(
  ctx: PluginCtx,
  params: { session: string },
): Promise<LoginResult> {
  const state = ctx.cache.get<BiliSession>(`login:${params.session}`);
  if (!state || Date.now() - state.createdAt > LOGIN_TTL) {
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }

  const res = await ctx.http.get<Record<string, any>>(
    `${PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(state.qrcodeKey)}`,
    {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      timeout: 15000,
    },
  );

  const code = Number(res.data?.data?.code ?? -1);
  if (code === 86101) return { status: 'waiting', session: params.session };
  if (code === 86090) return { status: 'scanned', session: params.session, message: '已扫码，请在手机上确认' };
  if (code !== 0) return { status: 'error', message: 'Bilibili 登录失败', errorCode: 'UPSTREAM_ERROR' };

  const cookies = pickCookies(res.headers['set-cookie'], [
    'SESSDATA',
    'bili_jct',
    'DedeUserID',
  ]);
  if (!cookies.SESSDATA) {
    return { status: 'error', message: 'Bilibili 未返回 SESSDATA', errorCode: 'UPSTREAM_ERROR' };
  }

  const buvid3 = await ensureBuvid3(ctx);
  ctx.cache.remove(`login:${params.session}`);

  return {
    status: 'confirmed',
    session: params.session,
    credentials: { ...cookies, ...(buvid3 ? { buvid3 } : {}) },
    profile: { userId: cookies.DedeUserID },
  };
}

export async function loginRefresh(ctx: PluginCtx): Promise<LoginResult> {
  const cookies = authCookies(ctx);
  if (!cookies.SESSDATA) {
    return { status: 'expired', message: '登录已失效' };
  }

  const res = await ctx.http.get<Record<string, any>>(`${API}/x/web-interface/nav`, {
    headers: await baseHeaders(ctx),
    timeout: 15000,
  });

  if (Number(res.data?.code) !== 0) {
    return { status: 'expired', message: '登录已失效，请重新扫码' };
  }

  return {
    status: 'confirmed',
    credentials: cookies,
    profile: {
      nickname: res.data?.data?.uname,
      avatar: https(res.data?.data?.face),
      userId: cookies.DedeUserID,
      vip: Number(res.data?.data?.vipStatus) === 1,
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
| `SESSDATA` 缺失 | 未登录 | 按匿名链路取链 |
| `nav` 接口 `code != 0` | 已失效 | `loginRefresh` 返回 `expired`，宿主引导重新扫码 |
| `playurl` 返回 `code=-101` | 账号未登录 | 清 `auth` 后重试匿名链路 |
| `SESSDATA` 存在但 `DedeUserID` 缺失 | 凭证不完整 | 视为未登录，不抛错 |

B 站 Cookie 没有可靠的续期接口，`loginRefresh` 只做一次 `nav` 校验；失败即要求重扫，不做静默刷新。

## 10. 音质映射

| 宿主 quality | 实际请求 | 声明音质 |
|---|---|---|
| `128k` | DASH `fnval=16`，筛 `mp4a.40.2` 后按 `bandwidth` 取最高 | `128k` |
| `320k` / `flac` / `flac24bit` | 同上（`playurl` 没有档位参数） | `128k` |

B 站音频没有 320k/flac 档位，声明更高只会拿到同样的 AAC，因此 `sources.qualities` 只写 `['128k']`。`mp4a.40.5`（HE-AAC）PM 播放器不保证支持，直接跳过。

## 11. 错误与降级
| 场景 | 处理 |
|---|---|
| WBI 密钥获取失败 | `UPSTREAM_ERROR`，清缓存后下次重试 |
| 搜索 `code != 0` | `UPSTREAM_ERROR` |
| `pagelist` 无 cid | 返回 `null` |
| `playurl` 无 `dash.audio` 且无 `durl` | 返回 `null` |
| 无字幕 | `getLyric` 返回 `''` |
| 登录 `code=-101` | 清 `auth`，引导重新扫码 |

## 12. 首轮联调断言
1. 搜索“音乐”返回 `data.result`，首条 `type === 'video'`、`bvid` 以 `BV` 开头。
2. 取首条 `bvid`，`pagelist` 返回 `data[0].cid > 0`。
3. `playurl` 返回 `dash.audio`，筛选后的 `codecs` 全部是 `mp4a.40.2`；对 URL 发 `HEAD` 带 `Referer: https://www.bilibili.com/` 返回 `200/206`。
4. 去掉 `Referer` 再请求同一 URL，应 403——确认 headers 必须透传。
5. `loginStart('qr')` 返回 `url` 文本；扫码后 `poll` 状态从 86101 → 86090 → 0，`credentials.SESSDATA` 非空。

## 13. 风险
- WBI 的 `img_key/sub_key` 会轮换，缓存 6 小时并在失败时清缓存重试一次即可。
- 搜索接口对匿名有风控，`buvid3` 必须带；`/x/frontend/finger/spi` 失败时仍可尝试无 Cookie 请求。
- 部分视频（番剧/付费）`playurl` 会返回 `code=-404`，属于版权限制，返回 `null`。
- 字幕不是歌词；没有字幕的视频 `getLyric` 为空是预期行为。
