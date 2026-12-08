# 汽水音乐（Qishui）插件实施方案（部分能力）

> 目标：`pm.source.qishui`，源 key `qs`。**只做匿名可用的搜索、取链、歌词、详情**；完整歌单/专辑/榜单/每日推荐依赖签名接口，本期不做，也不要用假接口凑。
## 1. 结论与范围
| 能力 | 是否实现 | 依据 |
|---|---|---|
| 搜索（music） | ✅ | `api.qishui.com/luna/search/track`，2026-08 实测匿名可用 |
| 取链 | ✅ | 分享页 `music.douyin.com/qishui/share/track` 的 `_ROUTER_DATA` |
| 歌词 | ✅ | 分享页 `audioWithLyricsOption.lyrics.sentences` 转 LRC |
| 曲目详情 | ✅ | 分享页同时返回歌名/歌手/封面/时长 |
| 歌单/专辑/榜单/推荐 | ❌ | 需要签名或登录态，匿名 `track_v2` 返回 200 空 body |
| 评论 | ❌ | 无匿名端点 |
| 登录 | ❌ | 没有可用的扫码/表单链路；不声明 login |

参考来源（3 套独立实现）：

- `fuzz1og/mplayer` → `sodaDirect.ts` + `musicApi.ts`（搜索路径、分享页解析、歌词转换，含 2026-08 实测结论）
- MyGo Music → `qishui.js`
- Coda → `QishuiMusicAPI.swift` / `QishuiAudio.swift`（签名接口，本方案不采用）

> 重要修正：早期文档写"汽水完全阻塞"是错的。搜索与分享页直链都免登录可用；阻塞的只是"完整目录"类接口。

## 2. 插件声明
```ts
// src/qishui/index.ts
import type { PluginConfig } from '../types';
import { search, getMediaSource, getLyric, getMusicInfo } from './api';

const plugin: PluginConfig = {
  id: 'pm.source.qishui',
  name: '汽水音乐',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: '汽水音乐匿名搜索、播放与歌词（不含歌单/榜单）',
  capabilities: ['search', 'getMediaSource', 'getLyric', 'getMusicInfo'],
  searchTypes: ['music'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'qs',
      name: '汽水音乐',
      // 分享页不暴露码率，也不提供档位参数；只声明 128k，避免虚假标注
      qualities: ['128k'],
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

## 3. 常量与工具
```ts
// src/qishui/api.ts
import type { MediaSource, Page, PluginCtx, Track } from '../types';

const SEARCH_URL = 'https://api.qishui.com/luna/search/track';
const SHARE_URL = 'https://music.douyin.com/qishui/share/track';
const PAGE_SIZE = 20;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

type SodaCover = { urls?: string[]; uri?: string };

function coverOf(cover: SodaCover | undefined): string | undefined {
  if (!cover || !Array.isArray(cover.urls) || cover.urls.length === 0) return undefined;
  let url = String(cover.urls[0] || '').trim();
  const uri = String(cover.uri || '').trim();
  if (uri && !url.includes(uri)) url += uri;
  if (url && !url.includes('~')) url += '~c5_375x375.jpg';
  return url.replace(/^http:\/\//, 'https://') || undefined;
}

function toTrack(raw: Record<string, any>): Track | null {
  const id = String(raw.id ?? '');
  if (!id) return null;

  return {
    id,
    title: String(raw.name || ''),
    artists: Array.isArray(raw.artists)
      ? raw.artists.map((item: any) => String(item?.name || '')).filter(Boolean)
      : [],
    album: raw.album?.name ? String(raw.album.name) : undefined,
    // 汽水 duration 单位毫秒
    duration: raw.duration ? Math.floor(Number(raw.duration) / 1000) : undefined,
    cover: coverOf(raw.album?.url_cover),
    extra: { trackId: id },
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
```

## 4. 字段映射
| 宿主字段 | 汽水字段 | 处理 |
|---|---|---|
| `Track.id` | `track.id` | 裸 id |
| `Track.title` | `track.name` | |
| `Track.artists` | `track.artists[].name` | |
| `Track.album` | `track.album.name` | |
| `Track.duration` | `track.duration` | 毫秒 → 秒 |
| `Track.cover` | `track.album.url_cover` | `urls[0] + uri`，补 `~c5_375x375.jpg` |
| 歌词 | `lyrics.sentences` | `words[].text` 拼接，`[mm:ss.xxx]` |

## 5. 搜索
```http
GET https://api.qishui.com/luna/search/track
  ?q=<关键词>&cursor=<(page-1)*20>&search_method=input
  &aid=386088&device_platform=web&channel=pc_web
```

> 路径是 `luna/search/track`，**没有 `pc` 段**。`luna/pc/search/track` 已改版为 200 空 body。

响应：

```json
{
  "result_groups": [
    {
      "data": [
        {
          "entity": {
            "track": {
              "id": "7123456789",
              "name": "歌名",
              "artists": [{ "name": "歌手" }],
              "album": {
                "name": "专辑",
                "url_cover": { "urls": ["https://p3.douyinpic.com/..."], "uri": "~c5_375x375.jpg" }
              },
              "duration": 240000
            }
          }
        }
      ]
    }
  ]
}
```

```ts
export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: string },
): Promise<Page<Track>> {
  if (params.type !== 'music') return { items: [], hasMore: false };

  const page = Math.max(1, Math.floor(params.page || 1));
  const res = await ctx.http.get<Record<string, any>>(SEARCH_URL, {
    params: {
      q: params.query,
      cursor: (page - 1) * PAGE_SIZE,
      search_method: 'input',
      aid: '386088',
      device_platform: 'web',
      channel: 'pc_web',
    },
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    timeout: 20000,
  });

  const groups = res.data?.result_groups;
  if (!Array.isArray(groups)) {
    throw ctx.error('UPSTREAM_ERROR', '汽水搜索响应缺少 result_groups', { retryable: true });
  }

  const items = (groups[0]?.data || [])
    .map((item: any) => toTrack(item?.entity?.track))
    .filter((item: Track | null): item is Track => !!item);

  return { items, hasMore: items.length >= PAGE_SIZE };
}
```

## 6. 取链
```http
GET https://music.douyin.com/qishui/share/track?track_id=<id>
```

页面内嵌：

```html
<script>window._ROUTER_DATA = {...};</script>
```

结构：

```json
{
  "loaderData": {
    "track_page": {
      "audioWithLyricsOption": {
        "url": "https%3A%2F%2F...mp3",
        "trackName": "歌名",
        "artistName": "歌手",
        "coverURL": "https://...",
        "trackInfo": { "duration": 240000 },
        "lyrics": {
          "sentences": [
            { "startMs": 1234, "endMs": 2345, "text": "歌词", "words": [{ "text": "歌", "startMs": 1234, "endMs": 1500 }] }
          ]
        }
      }
    }
  }
}
```

要点：

- `url` 是 **URL 编码后的完整地址**，必须 `decodeURIComponent`；
- `track_id` 必须是裸 id，带 `qs:` 前缀会返回 200 软错误空壳；
- `trackInfo.duration` 是毫秒，`audioWithLyricsOption.duration` 是浮点秒；
- 分享页不需要 Cookie，但需要桌面 UA。

```ts
type SodaPage = {
  audioUrl: string;
  name: string;
  artist: string;
  cover: string;
  lyrics: string;
  durationMs: number;
};

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const id = String(params.track.id || params.track.extra?.trackId || '');
  if (!id) return null;

  const page = await fetchSharePage(ctx, id);
  if (!page?.audioUrl) return null;

  return {
    url: page.audioUrl,
    quality: '128k',
    headers: {
      'User-Agent': UA,
      Referer: 'https://music.douyin.com/',
    },
  };
}

分享页解析函数 `fetchSharePage` 见 §7；`getMediaSource` 只从解析结果里取 `audioUrl`，不做任何档位请求。
```

## 7. 歌词与详情

```ts
function sentencesToLrc(sentences: any[]): string {
  if (!Array.isArray(sentences)) return '';
  return sentences
    .map((line) => {
      if (typeof line?.startMs !== 'number') return '';
      const text =
        Array.isArray(line.words) && line.words.length > 0
          ? line.words.map((word: any) => String(word?.text || '')).join('')
          : String(line.text || '');
      if (!text.trim()) return '';
      const ms = line.startMs;
      const mm = String(Math.floor(ms / 60000)).padStart(2, '0');
      const ss = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
      const xxx = String(ms % 1000).padStart(3, '0');
      return `[${mm}:${ss}.${xxx}]${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

async function fetchSharePage(ctx: PluginCtx, trackId: string): Promise<SodaPage | null> {
  const url = `${SHARE_URL}?track_id=${encodeURIComponent(trackId)}`;
  const res = await ctx.http.get<string>(url, {
    responseType: 'text',
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    timeout: 20000,
  });

  const html = String(res.data || '');
  const matched = html.match(/_ROUTER_DATA\s*=\s*({[\s\S]*?});/);
  if (!matched) return null;

  let data: any;
  try {
    // 防止原型污染：解析时丢弃 __proto__ / constructor / prototype
    data = JSON.parse(matched[1], (key, value) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value,
    );
  } catch {
    return null;
  }

  const audio = data?.loaderData?.track_page?.audioWithLyricsOption;
  if (!audio?.url) return null;

  return {
    audioUrl: safeDecode(String(audio.url)),
    name: String(audio.trackName || ''),
    artist: String(audio.artistName || ''),
    cover: String(audio.coverURL || ''),
    lyrics: sentencesToLrc(audio?.lyrics?.sentences),
    durationMs: typeof audio?.trackInfo?.duration === 'number' ? audio.trackInfo.duration : 0,
  };
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string> {
  const id = String(params.track.id || params.track.extra?.trackId || '');
  if (!id) return '';

  const page = await fetchSharePage(ctx, id);
  return page?.lyrics || '';
}

export async function getMusicInfo(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  // 搜索已带齐展示字段；分享页只在取链/歌词时拉取，避免多点一次详情就多抓一次 HTML
  return params.track;
}
```

> 可以给 `fetchSharePage` 加 `ctx.cache`（键 `share:<id>`，TTL 10 分钟），同一首歌的取链与歌词会连续调用两次，缓存能省一次 HTML 请求。是否加缓存不影响正确性。

取链（§6）与歌词、详情共用同一个分享页；`fetchSharePage` 每首歌只抓一次 HTML。

## 8. 其他能力

| 能力 | 结论 | 依据 |
|---|---|---|
| 歌单详情 | ❌ 不做 | 需要签名接口，匿名 `track_v2` 返回 200 空 body |
| 专辑详情 | ❌ 不做 | 同上，签名接口 |
| 歌手详情 / 歌手作品 | ❌ 不做 | 搜索响应只带 `artists[].name`，无稳定 id |
| 榜单 / 首页推荐 | ❌ 不做 | 依赖签名或登录态 |
| 评论 | ❌ 不做 | 无匿名端点 |
| 登录 | ❌ 不做 | 没有可用的扫码/表单链路，插件不声明 `login` |
| 导入（歌单/曲目） | ❌ 不做 | 依赖歌单/专辑详情 |

> 汽水本期的范围是“匿名可用的搜索 + 分享页取链/歌词/详情”。分享页这条链路是 2026-08 实测可用的，不依赖签名；完整目录类接口一律不做，也不要用假接口凑。

## 9. 音质映射

| 宿主 quality | 实际来源 | 声明音质 |
|---|---|---|
| `128k` | 分享页 `audioWithLyricsOption.url` | `128k` |
| `320k` / `flac` / `flac24bit` | 同上（分享页不暴露码率，也没有档位参数） | `128k` |

`qualities` 只声明 `['128k']`。分享页返回的音频没有码率元数据，声明更高档位属于伪造；宿主降档逻辑也不会因此多请求一次。

## 10. 错误与降级
| 场景 | 处理 |
|---|---|
| 搜索无 `result_groups` | `UPSTREAM_ERROR` |
| 分享页无 `_ROUTER_DATA` | 返回 `null`（可能被风控/地域限制） |
| `audio.url` 为空 | 返回 `null` |
| `decodeURIComponent` 抛错 | `safeDecode` 原样返回 |
| 歌词 `sentences` 为空 | 返回 `''` |

## 11. 首轮联调断言
1. 搜索“周杰伦”返回 `result_groups[0].data`，首条 `entity.track.id` 非空、`duration` 为毫秒。
2. 对首条 id 请求分享页，HTML 里能匹配到 `_ROUTER_DATA`，`audioWithLyricsOption.url` 解码后以 `http` 开头。
3. 对该音频 URL 发 `HEAD`，返回 `200/206`。
4. 同一 id 调 `getLyric`，返回以 `[` 开头的 LRC。
5. 把 id 改成 `qs:<id>`，分享页应返回软错误（空 url）——确认必须剥前缀。

## 12. 风险与边界
- 汽水的分享页结构会变（`_ROUTER_DATA` 字段名、`sentences` 结构）；解析失败就返回 `null`，不要让整个搜索链挂掉。
- 分享页可能对非大陆 IP/高频请求返回空壳；这是平台侧限制。
- 不要把 `track_v2` 当主路径：匿名实测 200 空 body，只有登录态 Cookie 才有内容。
- 本插件不支持歌单/专辑/榜单；宿主详情页会显示空，这是明确的范围裁剪，不是缺陷。
