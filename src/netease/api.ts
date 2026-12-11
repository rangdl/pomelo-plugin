// 网易云音乐接口层。
// 明文接口负责搜索/歌词/歌单/专辑/榜单/推荐；取链与扫码登录走 eapi（AES-128-ECB + MD5）。
// 实现依据 docs/platforms/netease.md。

import type {
  Album,
  Artist,
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
  RecommendGroup,
  SearchType,
  Sheet,
  Tag,
  TopList,
  Track,
} from '../types';
import { b64ToHexUpper, randomHex } from './crypto';

const SITE = 'https://music.163.com';
const EAPI_HOST = 'https://interfacepc.music.163.com';
// 网易桌面客户端协议固定密钥，不是用户凭证。
const EAPI_KEY = 'e82ckenh8dichen8';
const EAPI_SEP = '36cd479b6b5';
const PAGE_SIZE = 30;
const SHEET_PAGE = 100;

const EAPI_CLIENT: Record<string, string> = {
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

type AnyRecord = Record<string, any>;

/** ctx.auth 的实际结构是 { credentials, profile, loggedAt }；兼容平铺凭证的测试宿主。 */
function credentials(ctx: PluginCtx): AnyRecord {
  const auth = (ctx.auth || null) as AnyRecord | null;
  if (!auth) return {};
  return (auth.credentials as AnyRecord) || auth;
}

function deviceId(ctx: PluginCtx): string {
  const cached = ctx.cache.get<string>('device');
  if (cached) return cached;
  const value = randomHex(32);
  // 设备号必须跨请求稳定，否则会增加风控概率；缓存 1 年。
  ctx.cache.set('device', value, 365 * 24 * 60 * 60 * 1000);
  return value;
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

function buildEapiHeader(ctx: PluginCtx): Record<string, string> {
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
  return header;
}

/**
 * eapi 请求：
 *   text   = `${path}-36cd479b6b5-${json}-36cd479b6b5-${md5(nobody+path+use+json+md5forencrypt)}`
 *   params = aes-128-ecb(text, 'e82ckenh8dichen8') → base64 → hex 大写
 *   POST   = {EAPI_HOST}/eapi/<path 去掉 /api/>，body `params=<hex>`
 *   Cookie = header 里所有字段的 `k=v; ...`（网易桌面端协议要求）
 *
 * 返回完整响应而不是 body：扫码登录需要读 set-cookie。
 */
async function eapiRaw(
  ctx: PluginCtx,
  path: string,
  params: Record<string, unknown>,
): Promise<{ data: AnyRecord; headers: Record<string, unknown> }> {
  const header = buildEapiHeader(ctx);
  const text = JSON.stringify({ ...params, header, e_r: false });
  const digest = ctx.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const plain = `${path}-${EAPI_SEP}-${text}-${EAPI_SEP}-${digest}`;
  const encrypted = b64ToHexUpper(ctx.crypto.aesEncrypt(plain, EAPI_KEY, '', 'aes-128-ecb'));
  const cookie = Object.keys(header)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(header[key])}`)
    .join('; ');

  const res = await ctx.http.post<AnyRecord>(
    `${EAPI_HOST}${path.replace(/^\/api\//, '/eapi/')}`,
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
  return { data: res.data || {}, headers: res.headers as Record<string, unknown> };
}

async function eapi<T = AnyRecord>(
  ctx: PluginCtx,
  path: string,
  params: Record<string, unknown>,
): Promise<T> {
  const { data } = await eapiRaw(ctx, path, params);
  return data as T;
}

async function plainGet<T = AnyRecord>(
  ctx: PluginCtx,
  path: string,
  params?: Record<string, string | number>,
): Promise<T> {
  const auth = credentials(ctx);
  const res = await ctx.http.get<T>(`${SITE}${path}`, {
    params,
    headers: {
      ...PLAIN_HEADERS,
      ...(auth.MUSIC_U ? { Cookie: cookieOf(ctx) } : {}),
    },
    timeout: 20000,
  });
  return res.data;
}

async function plainPost<T = AnyRecord>(
  ctx: PluginCtx,
  path: string,
  form: Record<string, string | number>,
): Promise<T> {
  const auth = credentials(ctx);
  const res = await ctx.http.post<T>(`${SITE}${path}`, form, {
    form: true,
    headers: {
      ...PLAIN_HEADERS,
      ...(auth.MUSIC_U ? { Cookie: cookieOf(ctx) } : {}),
    },
    timeout: 20000,
  });
  return res.data;
}

function https(url: unknown): string {
  const text = typeof url === 'string' ? url : '';
  return text.replace(/^http:\/\//, 'https://');
}

function assertCode(ctx: PluginCtx, body: AnyRecord, label: string): void {
  const code = Number(body?.code);
  if (code === -460 || code === 460) {
    throw ctx.error('RATE_LIMITED', `${label} 触发风控 code=${code}`, { retryable: true });
  }
  if (code === 301 || code === 302 || code === 401) {
    throw ctx.error('AUTH_EXPIRED', `${label} 登录已失效 code=${code}`);
  }
  if (code !== 200) {
    throw ctx.error('UPSTREAM_ERROR', `${label} code=${String(body?.code)}`, { retryable: true });
  }
}

// ---------- 字段映射 ----------

function toTrack(raw: AnyRecord): Track | null {
  const id = raw?.id ?? raw?.songId;
  if (!id) return null;
  const artists = raw.ar || raw.artists || [];
  const album = raw.al || raw.album || {};
  const dt = raw.dt ?? raw.duration;
  return {
    id: String(id),
    title: String(raw.name || raw.songName || ''),
    artists: Array.isArray(artists)
      ? artists.map((item: AnyRecord) => String(item?.name || '')).filter(Boolean)
      : [],
    album: album?.name ? String(album.name) : undefined,
    // dt 是毫秒，duration 通常也是毫秒
    duration: dt ? Math.floor(Number(dt) / 1000) || undefined : undefined,
    cover: https(album?.picUrl || raw.picUrl) || undefined,
    extra: {
      albumId: album?.id ? String(album.id) : undefined,
      fee: raw.fee,
      privilege: raw.privilege,
    },
  };
}

/** 毫秒时间戳 → 东八区 YYYY-MM-DD。toISOString 是 UTC，直接切片会差一天。 */
function formatDateCN(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function toTracks(list: unknown): Track[] {
  if (!Array.isArray(list)) return [];
  return list.map(toTrack).filter((item): item is Track => !!item);
}

// ---------- 搜索 ----------

const SEARCH_TYPE_CODE: Record<string, number> = {
  music: 1,
  album: 10,
  artist: 100,
  sheet: 1000,
};

export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: SearchType },
): Promise<Page<Track | Sheet | Artist | Album>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const type = SEARCH_TYPE_CODE[params.type] ?? 1;

  const body = await plainPost<AnyRecord>(ctx, '/api/cloudsearch/pc', {
    s: params.query,
    type,
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  assertCode(ctx, body, '网易云搜索');

  const result = body.result || {};

  if (type === 1) {
    return {
      items: toTracks(result.songs),
      hasMore: Number(result.songCount || 0) > page * PAGE_SIZE,
    };
  }

  if (type === 10) {
    const items: Album[] = (result.albums || []).map((raw: AnyRecord) => ({
      id: String(raw.id),
      title: String(raw.name || ''),
      artists: Array.isArray(raw.artists)
        ? raw.artists.map((item: AnyRecord) => String(item?.name || '')).filter(Boolean)
        : [],
      cover: https(raw.picUrl || raw.blurPicUrl) || undefined,
      publishDate: raw.publishTime ? formatDateCN(Number(raw.publishTime)) : undefined,
      trackCount: raw.size,
    }));
    return { items, hasMore: Number(result.albumCount || 0) > page * PAGE_SIZE };
  }

  if (type === 100) {
    const items: Artist[] = (result.artists || []).map((raw: AnyRecord) => ({
      id: String(raw.id),
      name: String(raw.name || ''),
      avatar: https(raw.picUrl || raw.img1v1Url) || undefined,
    }));
    return { items, hasMore: Number(result.artistCount || 0) > page * PAGE_SIZE };
  }

  const items: Sheet[] = (result.playlists || []).map((raw: AnyRecord) => ({
    id: String(raw.id),
    title: String(raw.name || ''),
    cover: https(raw.coverImgUrl || raw.picUrl) || undefined,
    creator: raw.creator?.nickname,
    trackCount: raw.trackCount,
    description: raw.description,
  }));
  return { items, hasMore: Number(result.playlistCount || 0) > page * PAGE_SIZE };
}

// ---------- 取链 ----------

const LEVELS: Record<string, string> = {
  '128k': 'standard',
  '320k': 'exhigh',
  flac: 'lossless',
  flac24bit: 'hires',
};

function levelPriority(quality: string): string[] {
  if (quality === 'flac24bit') return ['hires', 'lossless', 'exhigh', 'standard'];
  if (quality === 'flac') return ['lossless', 'exhigh', 'standard'];
  if (quality === '320k') return ['exhigh', 'standard'];
  return ['standard'];
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const id = Number(params.track.id);
  if (!Number.isFinite(id)) return null;

  for (const level of levelPriority(params.quality)) {
    const body = await eapi<AnyRecord>(ctx, '/api/song/enhance/player/url/v1', {
      // ids 是字符串形式的数组，不是数组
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

  // VIP / 无版权：交给宿主换源
  return null;
}

// ---------- 歌词 ----------

/** YRC 明文里的行时间戳：`[start_ms,duration_ms]`。 */
const YRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
/** YRC 明文里的字标签：`(start_ms,duration_ms,prop)`，时间是**绝对时间**。 */
const YRC_WORD_RE = /\((\d+),(\d+),-?\d+\)/g;

function msToLrcTime(ms: number): string {
  return `[${msToWordTime(ms)}]`;
}

/** 毫秒 → `mm:ss.xxx`（不带括号），用于行内的 `<...>` 逐字标签。 */
function msToWordTime(ms: number): string {
  const m = Math.floor(ms / 60000).toString().padStart(2, '0');
  const s = Math.floor((ms % 60000) / 1000).toString().padStart(2, '0');
  const millis = Math.floor(ms % 1000).toString().padStart(3, '0');
  return `${m}:${s}.${millis}`;
}

/**
 * 把 YRC 明文转成宿主使用的增强 LRC。
 *
 * YRC：`[12500,4200](12500,300,0)運(12800,400,0)命`
 * 增强 LRC：`[00:12.500]<00:12.500>運<00:12.800>命`
 *
 * YRC 的字标签用的是**绝对时间**（不是相对行首的偏移），与 KRC 不同，
 * 这里不能加行 start。解析失败返回空串，调用方退回行级歌词。
 */
export function yrcToEnhancedLrc(yrc: string): string {
  if (!yrc) return '';
  const out: string[] = [];
  for (const rawLine of yrc.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // 部分响应的首行是 JSON 头（`{"t":0,"c":[...]}`），没有行时间戳，跳过。
    const m = YRC_LINE_RE.exec(line);
    if (!m) continue;
    const rest = m[3] ?? '';

    const tags = Array.from(rest.matchAll(YRC_WORD_RE));
    if (tags.length === 0) {
      const plain = rest.trim();
      if (plain) out.push(`${msToLrcTime(Number(m[1]))}${plain}`);
      continue;
    }

    let row = '';
    for (let i = 0; i < tags.length; i += 1) {
      const tag = tags[i];
      const start = tag.index + tag[0].length;
      const end = i + 1 < tags.length ? tags[i + 1].index : rest.length;
      const text = rest.substring(start, end);
      if (!text) continue;
      // 行首只写一次行级时间戳，行内每个字写 `<绝对时间[,时长]>`。
      // YRC 的 `(start,dur,prop)` 里 dur 是真实演唱时长，带上它宿主才能
      // 知道「这个字唱完没有」——只给起点时行末字和字间有间隔的行都会偏。
      const abs = Number(tag[1]);
      const dur = Number(tag[2]);
      const tagText =
        Number.isFinite(dur) && dur > 0
          ? `<${msToWordTime(abs)},${Math.round(dur)}>`
          : `<${msToWordTime(abs)}>`;
      row += `${row ? '' : msToLrcTime(Number(m[1]))}${tagText}${text}`;
    }
    if (row) out.push(row);
  }
  return out.join('\n');
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<{ lyric: string; translation?: string; wordByWord?: string }> {
  // 逐字歌词走桌面 eapi：Web 的 /api/song/lyric 只给行级 LRC，yrc 字段为空。
  // 拿不到就回退行级接口——逐字是增强，不该让整首歌没歌词。
  const wordByWord = await fetchYrc(ctx, params.track.id).catch(() => '');

  const body = await plainGet<AnyRecord>(ctx, '/api/song/lyric', {
    id: params.track.id,
    lv: 1,
    kv: 1,
    tv: -1,
  });
  // 歌词接口没歌词时也可能 code=200 + lrc.lyric=''，不因空歌词抛错
  return {
    lyric: String(body?.lrc?.lyric || ''),
    translation: body?.tlyric?.lyric ? String(body.tlyric.lyric) : undefined,
    wordByWord: wordByWord || undefined,
  };
}

/** 通过 eapi 取逐字歌词（YRC）并转成增强 LRC；拿不到返回空串。 */
async function fetchYrc(ctx: PluginCtx, id: string): Promise<string> {
  const body = await eapi<AnyRecord>(ctx, '/api/song/lyric/v1', {
    id,
    cp: false,
    lv: 0,
    tv: 0,
    rv: 0,
    kv: 0,
    yv: 0,
    ytv: 0,
    yrv: 0,
  });
  const yrc = body?.yrc?.lyric;
  return typeof yrc === 'string' ? yrcToEnhancedLrc(yrc) : '';
}

// ---------- 曲目详情 ----------

export async function getMusicInfo(
  _ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  return params.track;
}

// ---------- 歌单 ----------

export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const detail = await plainGet<AnyRecord>(ctx, '/api/playlist/detail', {
    id: params.sheet.id,
  });
  // 实测 /api/playlist/detail 把歌单字段直接放在 result 下（不是 result.playlist），
  // 老版接口才是 { result: { playlist } }；两处都兼容。
  const playlist = detail?.result?.playlist || detail?.playlist || detail?.result;
  if (!playlist || playlist.id == null) {
    throw ctx.error('NOT_FOUND', '网易云歌单不存在');
  }

  // 有的响应只给 trackIds，有的直接给完整 tracks；优先用 trackIds，
  // 没有 trackIds 但 tracks 已带标题时直接用 tracks，避免白跑一次 song/detail。
  const trackIds: string[] | null = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.map((item: AnyRecord) => String(item.id))
    : null;
  const hasFullTracks =
    Array.isArray(playlist.tracks) &&
    playlist.tracks.length > 0 &&
    typeof playlist.tracks[0]?.name === 'string';

  if (trackIds) {
    const slice = trackIds.slice((page - 1) * SHEET_PAGE, page * SHEET_PAGE);
    if (!slice.length) return { items: [], hasMore: false };
    const songs = await plainGet<AnyRecord>(ctx, '/api/song/detail', {
      ids: JSON.stringify(slice.map(Number)),
    });
    return {
      items: toTracks(songs.songs),
      hasMore: page * SHEET_PAGE < trackIds.length,
    };
  }

  if (hasFullTracks) {
    const all = toTracks(playlist.tracks);
    const start = (page - 1) * SHEET_PAGE;
    return {
      items: all.slice(start, start + SHEET_PAGE),
      hasMore: start + SHEET_PAGE < all.length,
    };
  }

  return { items: [], hasMore: false };
}

// ---------- 专辑 ----------

export async function getAlbumInfo(
  ctx: PluginCtx,
  params: { album: Album; page: number },
): Promise<Page<Track>> {
  // 不要用 /api/album/{id}，实测 code=-462
  const body = await plainGet<AnyRecord>(ctx, `/api/v1/album/${params.album.id}`);
  assertCode(ctx, body, '网易云专辑');

  const items = toTracks(body.songs);
  // 专辑接口一次返回全部曲目，分页在本地切
  const page = Math.max(1, Math.floor(params.page || 1));
  const start = (page - 1) * PAGE_SIZE;
  return {
    items: items.slice(start, start + PAGE_SIZE),
    hasMore: start + PAGE_SIZE < items.length,
  };
}

// ---------- 榜单 ----------

// 榜单全部是官方歌单，id 即歌单 id；首选从 /api/toplist 动态取（当前返回 65 个），
// 失败时回落到下面的内置种子，保证榜单页永远有内容。
const SEED_TOPLISTS: TopList[] = [
  { id: '3778678', title: '热歌榜' },
  { id: '3779629', title: '新歌榜' },
  { id: '19723756', title: '飙升榜' },
  { id: '2884035', title: '原创榜' },
  { id: '71384707', title: '网易云古典榜' },
  { id: '1978921795', title: '网易云电音榜' },
  { id: '991319590', title: '网易云中文说唱榜' },
  { id: '745956260', title: '韩语榜' },
];

export async function getTopLists(ctx: PluginCtx): Promise<TopList[]> {
  try {
    const body = await plainGet<AnyRecord>(ctx, '/api/toplist');
    const list = Array.isArray(body?.list) ? body.list : [];
    const items = list
      .map((raw: AnyRecord): TopList | null => {
        const id = raw?.id;
        if (id == null) return null;
        return {
          id: String(id),
          title: String(raw.name || ''),
          cover: https(raw.coverImgUrl) || undefined,
          description: raw.updateFrequency ? `更新：${raw.updateFrequency}` : undefined,
        };
      })
      .filter((item: TopList | null): item is TopList => !!item && !!item.title);
    return items.length ? items : SEED_TOPLISTS;
  } catch {
    return SEED_TOPLISTS;
  }
}

export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  // 榜单即官方歌单，详情直接复用歌单实现
  return getMusicSheetInfo(ctx, {
    sheet: { id: params.topList.id, title: params.topList.title },
    page: params.page,
  });
}

// ---------- 歌单推荐 ----------

function toSheet(raw: AnyRecord): Sheet {
  return {
    id: String(raw.id),
    title: String(raw.name || raw.title || ''),
    cover: https(raw.picUrl || raw.coverImgUrl || raw.coverUrl) || undefined,
    creator: raw.creator?.nickname || raw.creator_nick || raw.uname || undefined,
    trackCount: raw.trackCount ?? raw.trackNumber ?? undefined,
    description: raw.copywriter || raw.description || undefined,
  };
}

function sheetsOf(list: unknown): Sheet[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((raw: AnyRecord) => (raw?.id == null ? null : toSheet(raw)))
    .filter((item): item is Sheet => !!item && !!item.title);
}

/**
 * 首页推荐位，返回两组：
 * - 「推荐歌单」：个性化推荐（/api/personalized/playlist），未登录也能用；
 * - 「新碟与热歌单」：按热度取的公开歌单（/api/playlist/list），补足推荐位数量。
 * 两组都失败时返回空数组，不抛错——推荐区缺失不影响主链路。
 */
export async function getRecommend(ctx: PluginCtx): Promise<RecommendGroup[]> {
  const groups: RecommendGroup[] = [];

  try {
    const body = await plainGet<AnyRecord>(ctx, '/api/personalized/playlist', { limit: 12 });
    const items = sheetsOf(body?.result);
    if (items.length) groups.push({ title: '推荐歌单', items });
  } catch (error) {
    ctx.log.warn('网易云推荐歌单获取失败', String(error));
  }

  try {
    const body = await plainGet<AnyRecord>(ctx, '/api/playlist/list', {
      cat: '全部',
      order: 'hot',
      limit: 12,
      offset: 0,
    });
    const items = sheetsOf(body?.playlists);
    if (items.length) groups.push({ title: '热门歌单', items });
  } catch (error) {
    ctx.log.warn('网易云热门歌单获取失败', String(error));
  }

  return groups;
}

// ---------- 歌单分类（标签） ----------

/**
 * 歌单广场标签：/api/playlist/catalogue 返回 { categories, sub[] }。
 * categories 是 id → 名称的映射，sub[] 每项带 category 归属。
 */
export async function getRecommendSheetTags(
  ctx: PluginCtx,
): Promise<{ pinned: Tag[]; groups: { title: string; tags: Tag[] }[] }> {
  const body = await plainGet<AnyRecord>(ctx, '/api/playlist/catalogue');
  const categories: AnyRecord = body?.categories || {};
  const subs: AnyRecord[] = Array.isArray(body?.sub) ? body.sub : [];

  // 置顶：接口里标记 hot 的分类，最多 6 个
  const pinned: Tag[] = subs
    .filter((item) => item?.hot && item?.name)
    .slice(0, 6)
    .map((item) => ({ id: String(item.name), title: String(item.name) }));

  const buckets = new Map<string, Tag[]>();
  for (const item of subs) {
    const name = item?.name;
    if (!name) continue;
    const categoryName = String(categories[String(item.category)] || '其他');
    const list = buckets.get(categoryName) || [];
    list.push({ id: String(name), title: String(name) });
    buckets.set(categoryName, list);
  }

  const groups = Array.from(buckets.entries()).map(([title, tags]) => ({ title, tags }));
  return { pinned, groups };
}

/** 按标签取歌单：cat 直接传标签名（如「流行」），order 支持 hot / new。 */
export async function getRecommendSheetsByTag(
  ctx: PluginCtx,
  params: { tag: Tag; page: number },
): Promise<Page<Sheet>> {
  const page = Math.max(1, Math.floor(params.page || 1));
  const body = await plainGet<AnyRecord>(ctx, '/api/playlist/list', {
    cat: params.tag?.title || params.tag?.id || '全部',
    order: 'hot',
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });

  const items = sheetsOf(body?.playlists);
  // 接口不返回总数，按「满页即可能还有下一页」判断
  return { items, hasMore: items.length >= PAGE_SIZE };
}

// ---------- 扫码登录 ----------

type NeSession = { unikey: string; createdAt: number };
const LOGIN_TTL = 3 * 60 * 1000;

function randomSession(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export async function loginStart(
  ctx: PluginCtx,
  params: { method: string; inputs?: Record<string, string> },
): Promise<LoginResult> {
  if (params.method !== 'qr') {
    return { status: 'error', message: '不支持的登录方式', errorCode: 'UNSUPPORTED' };
  }

  const body = await eapi<AnyRecord>(ctx, '/api/login/qrcode/unikey', { type: 3 });
  const unikey = String(body?.unikey || '');
  if (Number(body?.code) !== 200 || !unikey) {
    return { status: 'error', message: '网易云未返回二维码', errorCode: 'UPSTREAM_ERROR' };
  }

  const session = randomSession();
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

  // 需要读 set-cookie 拿 MUSIC_U，所以用 eapiRaw
  const res = await eapiRaw(ctx, '/api/login/qrcode/client/login', {
    key: state.unikey,
    type: 3,
  });

  const code = Number(res.data?.code);
  if (code === 800) {
    ctx.cache.remove(`login:${params.session}`);
    return { status: 'expired', message: '二维码已过期，请重新获取' };
  }
  if (code === 801) return { status: 'waiting', session: params.session };
  if (code === 802) {
    return { status: 'scanned', session: params.session, message: '已扫码，请在手机上确认' };
  }
  if (code !== 803) {
    return { status: 'error', message: '网易云登录失败', errorCode: 'UPSTREAM_ERROR' };
  }

  const cookies = pickCookies(res.headers['set-cookie'], ['MUSIC_U', '__csrf', 'NMTID']);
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
    const body = await eapi<AnyRecord>(ctx, '/api/nuser/account/get', {});
    if (Number(body?.code) !== 200) {
      return { status: 'expired', message: '登录已失效，请重新扫码' };
    }
    const profile = body?.profile || {};
    return {
      status: 'confirmed',
      credentials: {
        MUSIC_U: String(current.MUSIC_U),
        ...(body?.account?.csrfToken ? { __csrf: String(body.account.csrfToken) } : {}),
      },
      profile: {
        nickname: profile.nickname,
        avatar: https(profile.avatarUrl) || undefined,
        userId: profile.userId ? String(profile.userId) : undefined,
        vip: Number(profile.vipType || 0) > 0,
      },
    };
  } catch {
    return { status: 'expired', message: '登录已失效，请重新扫码' };
  }
}

export async function loginLogout(): Promise<Record<string, never>> {
  return {};
}
