# 千千音乐（91q）插件实施方案

> 目标：`pm.source.qianqian`，源 key `qqqm`，只做单曲搜索与取链。无登录、无写操作，是最容易先落地的一个平台。
## 1. 结论与范围
| 能力 | 是否实现 | 说明 |
|---|---|---|
| 搜索（music） | ✅ | `GET /v1/search`，MD5 排序签名 |
| 取链 | ✅ | `GET /v1/song/tracklink`，按 320 → 128 → 64 降档 |
| 歌词 | ✅（有条件） | 搜索结果自带 `lyric` LRC 地址，直接下载 |
| 曲目详情 | ✅ | 复用搜索结果字段，不额外发请求 |
| 歌单/专辑/歌手/榜单/推荐/评论 | ❌ | 没有可靠的匿名端点，不实现，不编造 |
| 登录 | ❌ | 匿名即可完成上述能力 |

参考来源（2 套独立实现，参数一致）：

- `fuzz1og/mplayer` → `packages/core/src/api/qianqianDirect.ts`
- MyGo Music → `qianqian.js`
- Listen1 的 `qianqian.js` 只有 14 字节空桩，不作为来源。

## 2. 插件声明
```ts
// src/qianqian/index.ts
import type { PluginConfig } from '../types';
import {
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
} from './api';

const plugin: PluginConfig = {
  id: 'pm.source.qianqian',
  name: '千千音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '千千音乐（91q）单曲搜索与播放',
  capabilities: ['search', 'getMediaSource', 'getLyric', 'getMusicInfo'],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'qqqm',
      name: '千千音乐',
      // 实际只确认有 320/128/64 三档 MP3；不声明 flac，避免宿主降档到不存在的音质
      qualities: ['320k', '128k'],
      idSpace: 'shared',
    },
  ],
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
};

pm.definePlugin(plugin);
```

## 3. 常量与签名
```ts
// src/qianqian/crypto.ts
const APP_ID = '16073360';
const APP_SECRET = '0b50b02fd0d73a9c4c8c3a781c30845f';

/**
 * 千千签名：把除 sign 外的参数按 key 升序拼成 `k=v&k=v`，末尾直接接 secret，取 MD5。
 * 参数值按“原样字符串”参与签名，不要先 URL 编码。
 */
export function qianqianSign(params: Record<string, string | number>, ctx: CryptoLike): string {
  const pairs = Object.keys(params)
    .filter((key) => key !== 'sign' && params[key] !== undefined && params[key] !== null)
    .sort()
    .map((key) => `${key}=${params[key]}`);
  return ctx.md5(`${pairs.join('&')}${APP_SECRET}`);
}

type CryptoLike = { md5(text: string): string };

export { APP_ID, APP_SECRET };
```

签名伪代码（便于人工核对）：

```text
params = { appid, pageNo, pageSize, timestamp, type, word }
sorted = "appid=...&pageNo=...&pageSize=...&timestamp=...&type=1&word=..."
sign   = md5(sorted + "0b50b02fd0d73a9c4c8c3a781c30845f")
```

## 4. 字段映射
| 宿主字段 | 千千字段 | 处理 |
|---|---|---|
| `Track.id` | `TSID` | `String()` |
| `Track.title` | `title` | |
| `Track.artists` | `artist[].name` | 过滤空值 |
| `Track.album` | `albumTitle` | |
| `Track.duration` | `duration` / `interval` | 秒；缺失置 `undefined` |
| `Track.cover` | `pic` | `http → https` |
| `Track.extra.lyricUrl` | `lyric` | `http → https` |

## 5. 搜索
```http
GET https://music.91q.com/v1/search
```

| 参数 | 值 | 说明 |
|---|---|---|
| `word` | 关键词 | 必填 |
| `type` | `1` | 1=单曲 |
| `pageNo` | 页码，从 1 开始 | |
| `pageSize` | 建议 30 | 参考实现用 10，30 实测同样返回 |
| `appid` | `16073360` | |
| `timestamp` | 秒级时间戳 | 必填，参与签名 |
| `sign` | MD5 | |

请求头：

```http
Referer: https://music.91q.com/player
from: web
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36
Accept: application/json, text/javascript, */*; q=0.01
```

响应关键字段：

```json
{
  "data": {
    "typeTrack": [
      {
        "TSID": 123456789,
        "title": "歌名",
        "artist": [{ "name": "歌手" }],
        "albumTitle": "专辑",
        "pic": "http://...jpg",
        "lyric": "http://...lrc",
        "duration": 240
      }
    ]
  }
}
```

> `duration` 在部分响应里缺失，缺失时置 0；`pic`、`lyric` 常是 `http://`，统一升 `https://`。

## 6. 取链
```http
GET https://music.91q.com/v1/song/tracklink
```

| 参数 | 值 |
|---|---|
| `TSID` | 曲目 id |
| `appid` | `16073360` |
| `rate` | `320` / `128` / `64`，同一套签名 |
| `timestamp` / `sign` | 同上 |

响应：

```json
{
  "data": {
    "path": "https://...mp3",
    "trail_audio_info": { "path": "https://...mp3" }
  }
}
```

取链规则：`data.path || data.trail_audio_info.path`。两者都空表示 VIP/无版权，返回 `null`，交给宿主兜底，不抛错。

## 7. 歌词

搜索结果里的 `lyric` 就是一个 LRC 文本地址，直接 `GET` 文本即可，无需签名。若某条结果没有 `lyric`，`getLyric` 返回空字符串。

## 8. 曲目详情
`getMusicInfo` 不额外发请求：搜索响应已带齐标题、歌手、专辑、封面、时长，直接原样返回 `track`。

```ts
export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  // 搜索响应已经带齐展示字段；这里不额外发请求，避免无意义的二次查询
  return params.track;
}
```

## 9. 其他能力

| 能力 | 结论 | 依据 |
|---|---|---|
| 歌单详情 / 歌单搜索 | ❌ 不做 | 没有可靠的匿名端点；`/v1/songlist` 系列需要登录态，且两套参考实现都没有可用调用 |
| 专辑详情 | ❌ 不做 | 搜索响应只给 `albumTitle`，没有 `albumId` 与专辑曲目端点 |
| 歌手详情 / 歌手作品 | ❌ 不做 | 搜索只返回 `artist[].name`，无 `artistId` 字段 |
| 榜单 / 首页推荐 | ❌ 不做 | 匿名无稳定数据，两套参考实现均未覆盖 |
| 评论 | ❌ 不做 | 无匿名端点 |
| 登录 | ❌ 不做 | 匿名即可完成搜索/取链/歌词；没有必须登录才能用的能力 |
| 导入（歌单/曲目） | ❌ 不做 | 依赖歌单详情，随歌单一起不做 |

> 千千的定位是“最简可用平台”，只保留搜索 → 取链 → 歌词 → 详情四条链路。其余能力不做，也不编造接口。

## 10. 音质映射

| 宿主 quality | `rate` 尝试顺序 | 实际声明 |
|---|---|---|
| `320k` | `320 → 128 → 64` | 按命中的档位声明 `320k` / `128k` |
| `128k` | `128 → 64` | 按命中的档位声明 `128k`，`64` 不声明 |

`rate` 只是“请求档位”，服务端不保证返回对应码率；实现里按**实际命中的 rate** 声明 quality，命中 `64` 时 `quality` 为 `undefined`，交给宿主按 URL 自行判断。

## 11. 错误与降级
| 场景 | 处理 |
|---|---|
| 搜索无 `data.typeTrack` | `UPSTREAM_ERROR`，`retryable: true` |
| 取链 `path` 为空 | 返回 `null`，不抛错（VIP/无版权） |
| 歌词 404/空 | 返回 `''` |
| 签名错（`ret` 非 0） | 检查 `timestamp` 是否为秒、是否把 `sign` 也参与排序 |

> 千千的业务码在响应顶层 `ret` / `code`，正常一般为 `0` 或 `200`。当前实现以 `data.typeTrack` 是否存在作为成功判据，避免不同版本业务码差异；如果联调发现 `ret` 明确报签名错误，再加显式判断。

## 12. 首轮联调断言
1. `search({query:'周杰伦', page:1, type:'music'})` 返回 `items.length > 0`，首条 `id` 非空、`artists` 非空。
2. 取首条 `id` 调 `getMediaSource({track, quality:'320k'})`，返回 `url` 以 `http` 开头；用 `HEAD` 请求该 URL，状态为 `200/206`。
3. 取 `track.extra.lyricUrl` 请求，正文以 `[` 开头（LRC）。
4. 把 `timestamp` 改成毫秒再请求，应失败——用于确认签名必须用秒。

## 13. 风险
- 91q 对匿名请求有频率限制；`search` 建议在插件内用 `ctx.cache` 做 60 秒缓存（可选，不影响正确性）。
- `rate=320` 并不保证返回 320k 文件，返回什么就声明什么；不要伪造 `quality`。
- 该平台没有可靠的歌单/榜单匿名端点，宿主详情页会显示空，这是预期行为。

## 14. 完整实现（附录）
```ts
// src/qianqian/api.ts
import type {
  MediaSource,
  Page,
  PluginCtx,
  Track,
} from '../types';
import { APP_ID, qianqianSign } from './crypto';

const SEARCH_URL = 'https://music.91q.com/v1/search';
const TRACKLINK_URL = 'https://music.91q.com/v1/song/tracklink';

const HEADERS: Record<string, string> = {
  Referer: 'https://music.91q.com/player',
  from: 'web',
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
};

type AnyRecord = Record<string, any>;

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  return text.replace(/^http:\/\//, 'https://');
}

function toTrack(raw: AnyRecord): Track {
  const artists = Array.isArray(raw.artist)
    ? raw.artist.map((item: AnyRecord) => String(item?.name ?? '')).filter(Boolean)
    : [];
  return {
    id: String(raw.TSID ?? ''),
    title: String(raw.title ?? ''),
    artists,
    album: typeof raw.albumTitle === 'string' ? raw.albumTitle : undefined,
    duration: Number(raw.duration ?? raw.interval ?? 0) || undefined,
    cover: https(raw.pic) || undefined,
    extra: {
      // 取链只需要 TSID；歌词地址随结果一起带出，避免二次搜索
      tsid: String(raw.TSID ?? ''),
      lyricUrl: https(raw.lyric),
    },
  };
}

/** 组装带 timestamp + sign 的参数表。 */
function signed(
  ctx: PluginCtx,
  params: Record<string, string | number>,
): Record<string, string | number> {
  const withTs: Record<string, string | number> = {
    ...params,
    timestamp: Math.floor(Date.now() / 1000),
  };
  return { ...withTs, sign: qianqianSign(withTs, ctx.crypto) };
}

export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const query = signed(ctx, {
    word: params.query,
    type: '1',
    pageNo: Math.max(1, Math.floor(params.page || 1)),
    pageSize: 30,
    appid: APP_ID,
  });

  const data = await ctx.http.get<AnyRecord>(SEARCH_URL, {
    params: query,
    headers: HEADERS,
    timeout: 20000,
  });

  const list = data.data?.typeTrack;
  if (!Array.isArray(list)) {
    throw ctx.error('UPSTREAM_ERROR', '千千搜索响应缺少 data.typeTrack', { retryable: true });
  }

  const items = list.map(toTrack).filter((item) => item.id);
  return { items, hasMore: items.length >= 30 };
}

const RATE_ORDER: Record<string, string[]> = {
  // 宿主给的是档位名，这里映射成千千的 rate 值，按优先级降档
  '320k': ['320', '128', '64'],
  '128k': ['128', '64'],
};

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const tsid = String(params.track.extra?.tsid ?? params.track.id ?? '');
  if (!tsid) return null;

  const rates = RATE_ORDER[params.quality] ?? ['320', '128', '64'];

  for (const rate of rates) {
    const query = signed(ctx, { TSID: tsid, appid: APP_ID, rate });
    const data = await ctx.http.get<AnyRecord>(TRACKLINK_URL, {
      params: query,
      headers: HEADERS,
      timeout: 20000,
    });

    const path = https(
      data.data?.path || data.data?.trail_audio_info?.path || '',
    );
    if (path && /^https?:\/\//.test(path)) {
      return {
        url: path,
        quality: rate === '320' ? '320k' : rate === '128' ? '128k' : undefined,
        headers: {
          Referer: 'https://music.91q.com/',
          'User-Agent': HEADERS['User-Agent'],
        },
      };
    }
  }

  // VIP / 无版权：不是异常，交给宿主换源
  return null;
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string> {
  const url = String(params.track.extra?.lyricUrl ?? '');
  if (!url) return '';

  const res = await ctx.http.get<string>(url, {
    responseType: 'text',
    headers: { Referer: 'https://music.91q.com/' },
    timeout: 15000,
  });
  return typeof res.data === 'string' ? res.data : '';
}

export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  // 搜索响应已经带齐展示字段；这里不额外发请求，避免无意义的二次查询
  return params.track;
}
```

