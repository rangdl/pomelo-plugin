// 酷狗音乐接口层。
// 免签名接口（songsearch / mobilecdn / lyrics）优先，取链与评论走网关签名接口。
// 端点与签名算法对齐 KuGouMusicApi 与 MusicFree 酷狗插件的实测实现。

import type {
  Album,
  Artist,
  Comment,
  LoginResult,
  LyricCandidate,
  MediaSource,
  Page,
  PluginCtx,
  PluginLyric,
  RecommendGroup,
  SearchType,
  Sheet,
  Tag,
  TopList,
  TopListGroup,
  Track,
} from '../types';
import {
  base64DecodeUtf8,
  b64ToHex,
  hexToB64,
  hexToDecimal,
  md5,
  randomString,
  signParamsKey,
  signatureAndroid,
  signatureWeb,
} from './crypto';

// 概念版（lite）平台参数，对齐参考项目 platform=lite：appid 3116 / clientver 11440。
const APPID = 3116;
const CLIENTVER = 11440;
// 评论接口走酷狗概念版（lite）的网关参数，签名盐与标准版不同。
const COMMENT_APPID = 3116;
const COMMENT_CLIENTVER = 11440;
const COMMENT_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const COMMENT_ROUTER = 'm.comment.service.kugou.com';
const ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PAGE_SIZE = 30;

type AnyRecord = Record<string, any>;

type DeviceInfo = { dfid: string; mid: string; dev: string; guid: string; mac: string };

let device: DeviceInfo | null = null;

function getDevice(): DeviceInfo {
  if (!device) {
    const hex = randomString(32).toLowerCase();
    const guid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    device = {
      dfid: randomString(24),
      // mid 必须由同一个 guid 推导（参考项目 calculateMid），否则设备注册会返回 invalid appid。
      mid: hexToDecimal(md5(guid)),
      // 概念版登录体需要 dev（10 位大写）与设备标识，参考项目由服务端随机生成。
      dev: randomString(10).toUpperCase(),
      guid,
      mac: '02:00:00:00:00:00',
    };
  }
  return device;
}

/** ctx.auth 的实际结构是 { credentials, profile, loggedAt }；兼容平铺凭证的测试宿主。 */
function authValue(ctx: PluginCtx): AnyRecord {
  const auth = (ctx.auth || null) as AnyRecord | null;
  if (!auth) return {};
  return (auth.credentials as AnyRecord) || auth;
}

function readSetting(ctx: PluginCtx, key: string): string {
  let value = ctx.settings[key];
  // 登录凭证由宿主托管在 ctx.auth，优先从设置读取、缺失时回落到凭证。
  if (value === undefined || value === null) {
    value = authValue(ctx)[key];
  }
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value);
}

function cleanParams(params: AnyRecord): AnyRecord {
  const out: AnyRecord = {};
  Object.keys(params).forEach((key) => {
    const value = params[key];
    if (value !== undefined && value !== null) out[key] = value;
  });
  return out;
}

type KgOptions = {
  url: string;
  method?: 'GET' | 'POST';
  params?: AnyRecord;
  data?: unknown;
  router?: string;
  baseURL?: string;
  notSignature?: boolean;
  headers?: Record<string, string>;
  timeout?: number;
};

async function kgRequest(ctx: PluginCtx, options: KgOptions): Promise<any> {
  const dev = getDevice();
  const clienttime = Math.floor(Date.now() / 1000);
  const params: AnyRecord = Object.assign(
    {
      dfid: dev.dfid,
      mid: dev.mid,
      uuid: '-',
      appid: APPID,
      clientver: CLIENTVER,
      clienttime,
    },
    options.params || {},
  );

  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (token) params.token = token;
  if (userid) params.userid = userid;

  const dataString =
    options.data === undefined || options.data === null
      ? ''
      : typeof options.data === 'string'
        ? options.data
        : JSON.stringify(options.data);

  if (!options.notSignature && !params.signature) {
    params.signature = signatureAndroid(params, dataString);
  }

  const headers: Record<string, string> = {
    'User-Agent': ANDROID_UA,
    dfid: String(params.dfid),
    mid: String(params.mid),
    clienttime: String(params.clienttime),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  };
  if (options.router) headers['x-router'] = options.router;
  Object.assign(headers, options.headers || {});

  // POST 也把参数拼进 query：宿主 http 层不会序列化 options.params。
  const clean = cleanParams(params);
  const query = Object.keys(clean)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(clean[k]))}`)
    .join('&');
  const base = `${options.baseURL || 'https://gateway.kugou.com'}${options.url}`;
  const url = query ? `${base}${options.url.includes('?') ? '&' : '?'}${query}` : base;
  const httpOptions = {
    headers,
    timeout: options.timeout || 20000,
  };

  const res =
    options.method === 'POST'
      ? await ctx.http.post(url, options.data, httpOptions)
      : await ctx.http.get(url, httpOptions);
  // 宿主 http 不再按状态码抛错，这里维持“上游失败即抛”的业务语义。
  if (res.status < 200 || res.status >= 300) {
    throw ctx.error('UPSTREAM_ERROR', `酷狗接口 HTTP ${res.status}`, { retryable: true });
  }
  const response = res.data;

  if (response && typeof response === 'object') {
    const status = (response as AnyRecord).status;
    const errorCode = (response as AnyRecord).error_code;
    const failed =
      status === 0 ||
      (errorCode !== undefined && errorCode !== 0 && errorCode !== '0');
    if (failed) {
      const message =
        String((response as AnyRecord).msg || (response as AnyRecord).error || '') || '酷狗接口返回失败';
      throw ctx.error('UPSTREAM_ERROR', message, { retryable: true });
    }
  }
  return response;
}

// ---------- 概念版每日 VIP ----------

const VIP_DAY_KEY = 'vipDay';
const VIP_NOTE_KEY = 'vipNote';
const VIP_AT_KEY = 'vipClaimedAt';

/** 酷狗的“一天”按中国时区算。 */
function todayCN(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function autoDailyVipEnabled(ctx: PluginCtx): boolean {
  const raw = ctx.settings.autoDailyVip;
  return raw === true || raw === 1 || raw === '1' || raw === 'true';
}

/**
 * kugouvip 的 POST 要求参数全部拼在 query、body 为空串，并带表单 Content-Type。
 * 签名按“排序后的 query + 空 body”计算，不能复用 kgRequest 的 JSON 默认行为。
 */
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

  const clean = cleanParams(query);
  const qs = Object.keys(clean)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(clean[key]))}`)
    .join('&');

  const res = await ctx.http.post<AnyRecord>(`${baseURL}${path}?${qs}`, '', {
    headers: {
      'User-Agent': ANDROID_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      dfid: String(clean.dfid),
      mid: String(clean.mid),
      clienttime: String(clienttime),
    },
    timeout: 20000,
  });

  const body = res.data;
  if (body && typeof body === 'object') {
    const code = Number(body.error_code || body.errcode || body.err_code || 0);
    if (body.status === 0 || (code && code !== 200)) {
      const message = String(body.msg || body.error || '酷狗接口返回失败');
      throw ctx.error('UPSTREAM_ERROR', `${code || 'status=0'} ${message}`, { retryable: true });
    }
  }
  return body || {};
}

let vipTask: Promise<string> | null = null;

/**
 * 概念版每日免费听歌 VIP。仅在插件设置 autoDailyVip 打开、且已登录时执行。
 * 单次运行实例内按日期去重；跨启动的重复请求由服务端 131001 兜底，不会重复到账。
 */
export async function claimDailyVip(ctx: PluginCtx): Promise<string> {
  if (!autoDailyVipEnabled(ctx)) return '';
  if (!readSetting(ctx, 'token') || !readSetting(ctx, 'userid')) return '';

  const day = todayCN();
  if (ctx.cache.get<string>(VIP_DAY_KEY) === day) {
    return ctx.cache.get<string>(VIP_NOTE_KEY) || '';
  }
  if (vipTask) return vipTask;

  vipTask = (async () => {
    let note = '今日免费 VIP 已领取';
    try {
      await kgForm(ctx, 'https://kugouvip.kugou.com', '/youth/v1/recharge/receive_vip_listen_song', {
        source_id: 90139,
        receive_day: day,
      });
    } catch (error) {
      const message = String((error as Error)?.message || error);
      note = /131001/.test(message) ? '今日免费 VIP 已领取过' : message;
    }

    try {
      await kgForm(ctx, 'https://kugouvip.kugou.com', '/youth/v1/listen_song/upgrade_vip_reward', {
        kugouid: Number(readSetting(ctx, 'userid')),
        ad_type: 1,
      });
    } catch (error) {
      ctx.log.warn('概念版 VIP 奖励领取失败', String(error));
    }

    const claimedAt = new Date().toISOString();
    ctx.cache.set(VIP_DAY_KEY, day, 24 * 60 * 60 * 1000);
    ctx.cache.set(VIP_NOTE_KEY, note, 24 * 60 * 60 * 1000);
    // 只在本运行实例内可见；宿主目前没有跨启动的持久化存储。
    ctx.cache.set(VIP_AT_KEY, claimedAt, 24 * 60 * 60 * 1000);
    ctx.log.info(`概念版每日 VIP：${note}（${claimedAt}）`);
    return note;
  })();

  try {
    return await vipTask;
  } finally {
    vipTask = null;
  }
}

// ---------- 归一化工具 ----------

function pick(source: any, keys: string[]): any {
  if (!source || typeof source !== 'object') return undefined;
  for (let i = 0; i < keys.length; i += 1) {
    const value = source[keys[i]];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function toNumber(value: any): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toText(value: any): string {
  return value === undefined || value === null ? '' : String(value);
}

/** 搜索接口会给命中词包 `<em>`，展示层只要纯文本。 */
function plainText(value: any): string {
  return toText(value).replace(/<\/?[^>]+>/g, '').trim();
}

/** 酷狗评论时间："2026-01-12 19:23:34" 或秒/毫秒时间戳，统一转为 unix 秒。 */
function parseKgTime(value: any): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const text = toText(value);
  if (!text) return undefined;
  const matched = text.match(
    /(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/,
  );
  if (!matched) {
    const numeric = toNumber(text);
    return numeric === undefined ? undefined : Math.floor(numeric);
  }
  const date = new Date(
    Number(matched[1]),
    Number(matched[2]) - 1,
    Number(matched[3]),
    Number(matched[4] || 0),
    Number(matched[5] || 0),
    Number(matched[6] || 0),
  );
  const ms = date.getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function fixCover(value: any): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  let url = value
    .replace(/\{size\}/g, '400')
    .replace(/\{width\}/g, '400')
    .replace(/\{height\}/g, '400');
  if (url.startsWith('//')) url = `https:${url}`;
  if (url.startsWith('http://')) url = `https://${url.slice(7)}`;
  return url;
}

function splitArtists(value: any): string[] {
  // 歌单/历史接口的歌手是对象数组（`singerinfo: [{ name }]`），统一取 name。
  if (Array.isArray(value)) {
    return value
      .map((x) => toText(typeof x === 'object' && x ? pick(x, ['name', 'singer_name', 'singer']) : x).trim())
      .filter(Boolean);
  }
  const text = toText(value);
  if (!text) return [];
  return text
    .split(/[、,，&]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeTrack(raw: any): Track | null {
  if (!raw || typeof raw !== 'object') return null;

  const hash = toText(pick(raw, ['FileHash', 'hash', 'file_hash'])).toLowerCase();
  const albumAudioId = toNumber(pick(raw, ['MixSongID', 'mixsongid', 'album_audio_id', 'Audioid', 'audioid']));
  const albumId = toNumber(pick(raw, ['AlbumID', 'album_id', 'albumid']));
  if (!hash && albumAudioId === undefined) return null;

  // `name` 是歌单/历史接口的曲名字段；放在最后，避免覆盖搜索接口的同名字段。
  let title = plainText(pick(raw, ['SongName', 'songname', 'song_name', 'FileName', 'filename', 'name']));
  let artists = splitArtists(
    pick(raw, ['SingerName', 'singername', 'authors', 'author_name', 'singer', 'singerinfo']),
  ).map((name) => plainText(name));

  if (artists.length === 0 && title.includes(' - ')) {
    const pieces = title.split(' - ');
    if (pieces.length >= 2) {
      artists = [pieces[0].trim()];
      title = pieces.slice(1).join(' - ').trim();
    }
  }

  const albumName =
    plainText(pick(raw, ['AlbumName', 'album_name', 'albumname'])) ||
    plainText(pick(raw?.albuminfo, ['name', 'album_name']));

  // `timelen` 是毫秒；`Duration` / `duration` 已是秒，规范要求秒。
  const msDuration = toNumber(pick(raw, ['timelen', 'Timelen', 'timeLength']));
  const duration =
    msDuration !== undefined ? Math.round(msDuration / 1000) : toNumber(pick(raw, ['Duration', 'duration']));

  const cover =
    fixCover(pick(raw, ['Image', 'imgurl', 'album_sizable_cover', 'cover', 'image'])) ||
    fixCover(raw?.trans_param?.union_cover) ||
    fixCover(raw?.trans_param?.cdn_cover);

  const extra: AnyRecord = {
    hash,
    album_id: albumId ?? 0,
    album_audio_id: albumAudioId ?? 0,
  };
  const hqHash = pick(raw, ['HQFileHash', 'hq_hash']);
  const sqHash = pick(raw, ['SQFileHash', 'sq_hash']);
  const resHash = pick(raw, ['ResFileHash', 'res_hash']);
  if (hqHash) extra.hq_hash = toText(hqHash);
  if (sqHash) extra.sq_hash = toText(sqHash);
  if (resHash) extra.res_hash = toText(resHash);
  const privilege = pick(raw, ['Privilege', 'privilege']);
  const payType = pick(raw, ['PayType', 'pay_type']);
  if (privilege !== undefined) extra.privilege = privilege;
  if (payType !== undefined) extra.pay_type = payType;

  return {
    id: hash || String(albumAudioId),
    title,
    artists,
    album: albumName || undefined,
    duration,
    cover,
    extra,
  };
}

function mapTracks(list: any[]): Track[] {
  const out: Track[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const track = normalizeTrack(list[i]);
    if (track && track.title) out.push(track);
  }
  return out;
}

function hasMoreByTotal(total: any, page: number, pageSize: number): boolean {
  const value = toNumber(total);
  if (value !== undefined) return page * pageSize < value;
  return false;
}

/** 在任意层级里找出最像“歌曲数组”的数组，兼容不同接口的包裹结构。 */
function findTrackArray(node: any, depth = 0): any[] {
  if (!node || depth > 4) return [];
  let best: any[] = [];
  if (Array.isArray(node)) {
    const looksLikeTracks = node.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        ('hash' in item || 'FileHash' in item || 'filename' in item || 'songname' in item),
    );
    if (looksLikeTracks && node.length > best.length) best = node;
    for (let i = 0; i < node.length; i += 1) {
      const nested = findTrackArray(node[i], depth + 1);
      if (nested.length > best.length) best = nested;
    }
  } else if (typeof node === 'object') {
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const nested = findTrackArray(node[keys[i]], depth + 1);
      if (nested.length > best.length) best = nested;
    }
  }
  return best;
}

// ---------- 搜索 ----------

export async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: SearchType },
): Promise<Page<Track | Sheet | Artist | Album | LyricCandidate>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  const query = toText(params.query).trim();
  if (!query) return { items: [], hasMore: false };

  switch (params.type) {
    case 'artist':
      return searchArtists(ctx, query, page);
    case 'album':
      return searchAlbums(ctx, query, page);
    case 'sheet':
      return searchSheets(ctx, query, page);
    case 'lyric':
      return searchLyricCandidates(ctx, query);
    default:
      return searchMusic(ctx, query, page);
  }
}

/**
 * 按关键词搜歌词版本（`type: 'lyric'`）。
 *
 * 不分页：酷狗一次最多给十来条候选，翻页没有意义，宿主也一次取完。
 *
 * 关键词约定是 `歌手 - 歌名`，这里原样透传——用户可能只填歌名，
 * 由酷狗自己模糊匹配。
 *
 * `duration` 拿不到（关键词搜索时宿主只有曲目时长，不一定等于候选时长），
 * 所以不传；排序交给服务端的 score。
 */
async function searchLyricCandidates(
  ctx: PluginCtx,
  keyword: string,
): Promise<Page<LyricCandidate>> {
  const raw = await fetchLyricCandidates(ctx, { keyword, man: 'yes' });
  const items: LyricCandidate[] = [];
  for (const item of raw) {
    const candidate = toLyricCandidate(item);
    if (candidate) items.push(candidate);
  }
  // 按 score 降序：接口本身基本有序，但「智能推荐」要按分数挑首条，
  // 不依赖服务端顺序更稳妥。
  items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { items, hasMore: false };
}

async function searchMusic(ctx: PluginCtx, query: string, page: number): Promise<Page<Track>> {
  const response = (await ctx.http.get('https://songsearch.kugou.com/song_search_v2', {
    params: {
      keyword: query,
      page,
      pagesize: PAGE_SIZE,
      platform: 'WebFilter',
      userid: -1,
      clientver: 2000,
      iscorrection: 1,
      privilege_filter: 0,
      filter: 10,
      area_code: 'all',
      tag: 'em',
      sver: 5,
    },
    headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.lists) ? data.lists : [];
  const items = mapTracks(list);
  return {
    items,
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
  };
}

async function searchArtists(ctx: PluginCtx, query: string, page: number): Promise<Page<Artist>> {
  const pageSize = 20;
  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/search/singer', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize, showtype: 1 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  // 该接口成功时 data 直接是数组，与其它搜索接口的 { info: [] } 不同。
  const list = Array.isArray(response?.data)
    ? response.data
    : Array.isArray(response?.data?.info)
      ? response.data.info
      : [];
  const total = toNumber(response?.total ?? response?.data?.total);
  const items: Artist[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['singerid', 'id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      name: toText(pick(raw, ['singername', 'name'])),
      avatar: fixCover(pick(raw, ['imgurl', 'avatar'])),
      description: toText(pick(raw, ['intro', 'description'])) || undefined,
    });
  }
  return {
    items,
    hasMore: total !== undefined ? hasMoreByTotal(total, page, pageSize) : list.length >= pageSize,
  };
}

async function searchAlbums(ctx: PluginCtx, query: string, page: number): Promise<Page<Album>> {
  const pageSize = 20;
  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/search/album', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : [];
  const items: Album[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['albumid', 'album_id', 'id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      title: plainText(pick(raw, ['albumname', 'album_name', 'title'])),
      artists: splitArtists(pick(raw, ['singer', 'singername', 'author'])),
      cover: fixCover(pick(raw, ['imgurl', 'cover'])),
      publishDate: toText(pick(raw, ['publishtime', 'publish_time'])).slice(0, 10) || undefined,
      trackCount: toNumber(pick(raw, ['songcount', 'song_count'])),
    });
  }
  return {
    items,
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, pageSize) : list.length >= pageSize,
  };
}

async function searchSheets(ctx: PluginCtx, query: string, page: number): Promise<Page<Sheet>> {
  const pageSize = 20;
  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/search/special', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize, showtype: 1 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : [];
  const items: Sheet[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['specialid', 'special_id', 'global_collection_id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      title: plainText(pick(raw, ['specialname', 'special_name', 'title'])),
      cover: fixCover(pick(raw, ['imgurl', 'cover'])),
      creator: toText(pick(raw, ['nickname', 'creator'])) || undefined,
      trackCount: toNumber(pick(raw, ['songcount', 'song_count'])),
      description: toText(pick(raw, ['introduction', 'description'])) || undefined,
    });
  }
  return {
    items,
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, pageSize) : list.length >= pageSize,
  };
}

// ---------- 登录 ----------
//
// 统一登录契约（见 docs/plugin-format.md 6.1）：插件只实现 loginStart /
// loginAction / loginPoll / loginLogout，宿主按 login.methods 渲染 UI。
// 内部保留各协议的细节：酷狗扫码、账号密码、手机验证码、手动 Token。

const LOGIN_BASE = 'https://login-user.kugou.com';
const SRCAPPID = 2919;

/** 登录响应里 secu_params 的 AES 会话：随机 16 位 tempKey → MD5 派生 key/iv。 */
function newLoginSession(): { tempKey: string; key: string; iv: string } {
  const tempKey = randomString(16).toLowerCase();
  const full = md5(tempKey);
  return { tempKey, key: full.slice(0, 32), iv: full.slice(-16) };
}

function aesHex(ctx: PluginCtx, text: string, key: string, iv: string): string {
  // 宿主 AES 输出 base64；酷狗协议用 32 字节 key（AES-256）并输出 hex。
  return b64ToHex(ctx.crypto.aesEncrypt(text, key, iv, 'aes-256-cbc'));
}

function aesDecryptHex(ctx: PluginCtx, hex: string, key: string, iv: string): AnyRecord | string {
  const text = ctx.crypto.aesDecrypt(hexToB64(hex), key, iv, 'aes-256-cbc');
  try {
    return JSON.parse(text);
  } catch (error) {
    return text;
  }
}

/** 构造登录请求的公共参数（dfid/mid/uuid/appid/clientver/clienttime）。 */
async function loginDeviceParams(): Promise<AnyRecord> {
  const dev = getDevice();
  return {
    dfid: dev.dfid,
    mid: dev.mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
  };
}

function loginHeaders(params: AnyRecord): Record<string, string> {
  return {
    'User-Agent': ANDROID_UA,
    dfid: String(params.dfid),
    mid: String(params.mid),
    clienttime: String(params.clienttime),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  };
}

/** 发送一次已签名的登录 POST 请求。 */
async function postLogin(
  ctx: PluginCtx,
  url: string,
  dataMap: AnyRecord,
  extraHeaders: Record<string, string> = {},
): Promise<AnyRecord> {
  const params = await loginDeviceParams();
  const body = JSON.stringify(dataMap);
  params.signature = signatureAndroid(params, body);
  const query = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const response = (await ctx.http.post(`${url}?${query}`, dataMap, {
    headers: { ...loginHeaders(params), ...extraHeaders },
    timeout: 20000,
  })).data;
  return response ?? {};
}

/** 从登录响应提取凭证；secu_params 需要用本次会话密钥解密。 */
function extractCredentials(
  ctx: PluginCtx,
  response: AnyRecord,
  session: { key: string; iv: string },
): AnyRecord | null {
  const data = response?.data ?? {};
  if (data.secu_params) {
    const decoded = aesDecryptHex(ctx, toText(data.secu_params), session.key, session.iv);
    if (typeof decoded === 'object' && decoded) return { ...data, ...decoded };
  }
  if (data.token) return data;
  return null;
}

function credentialsResult(data: AnyRecord): LoginResult {
  const token = toText(data.token);
  const userid = toText(data.userid);
  return {
    status: 'confirmed',
    credentials: {
      token,
      userid,
      vip_type: toText(data.vip_type),
      vip_token: toText(data.vip_token),
    },
    profile: {
      nickname: toText(data.nickname || data.nick_name),
      userId: userid,
      avatar: toText(data.user_pic || data.img || data.avatar),
      vip: Number(toText(data.vip_type) || 0) > 0,
    },
  };
}

function loginError(response: AnyRecord): LoginResult {
  const message = toText(response?.error || response?.msg || response?.message) || '登录失败';
  return {
    status: 'error',
    errorCode: toText(response?.error_code || response?.status),
    message,
  };
}

// ---- 酷狗 App 扫码 ----

async function startQrLogin(ctx: PluginCtx): Promise<LoginResult> {
  const params: AnyRecord = {
    dfid: '-',
    mid: 'undefined',
    uuid: '-',
    appid: 1001,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
    type: 1,
    plat: 4,
    qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${APPID}&`,
    srcappid: SRCAPPID,
  };
  params.signature = signatureWeb(params);
  const response = (await ctx.http.get(`${LOGIN_BASE}/v2/qrcode`, {
    params,
    headers: { 'User-Agent': ANDROID_UA },
    timeout: 20000,
  })).data;
  const key = toText(response?.data?.qrcode);
  if (!key) throw ctx.error('UPSTREAM_ERROR', '未获取到登录二维码');
  const image = toText(response?.data?.qrcode_img);
  return {
    status: 'waiting',
    session: key,
    image: image.startsWith('data:') ? image : image ? `data:image/png;base64,${image}` : '',
    url: `https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=${key}`,
    message: '请使用酷狗音乐 App 扫码',
  };
}

async function pollQrLogin(ctx: PluginCtx, session: string): Promise<LoginResult> {
  const query: AnyRecord = {
    dfid: '-',
    mid: 'undefined',
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
    plat: 4,
    srcappid: SRCAPPID,
    qrcode: session,
    dev: getDevice().dev,
  };
  query.signature = signatureWeb(query);
  const response = (await ctx.http.get(`${LOGIN_BASE}/v2/get_userinfo_qrcode`, {
    params: query,
    headers: { 'User-Agent': ANDROID_UA },
    timeout: 20000,
  })).data;
  const data = response?.data ?? {};
  const status = toNumber(data.status);
  if (status === 4) {
    // 扫码接口只返回 token/userid，VIP 字段需要用 token 再换一次账号信息。
    const account = await refreshAccount(ctx, toText(data.token), toText(data.userid));
    const merged = account ? { ...data, ...account } : data;
    return { ...credentialsResult(merged), session };
  }
  if (status === 2) return { status: 'scanned', session, message: '已扫码，请在手机上确认' };
  if (status === 0) return { status: 'expired', session, message: '二维码已过期，请刷新' };
  return { status: 'waiting', session };
}

// ---- 账号密码 ----

const LOGIN_T1 =
  '562a6f12a6e803453647d16a08f5f0c2ff7eee692cba2ab74cc4c8ab47fc467561a7c6b586ce7dc46a63613b246737c03a1dc8f8d162d8ce1d2c71893d19f1d4b797685a4c6d3d81341cbde65e488c4829a9b4d42ef2df470eb102979fa5adcdd9b4eecfea8b909ff7599abeb49867640f10c3c70fc444effca9d15db44a9a6c907731e2bb0f22cd9b3536380169995693e5f0e2424e3378097d3813186e3fe96bbe7023808a0981b4e2b6135a76faac';
const LOGIN_T2 =
  '31c4daf4cf480169ccea1cb7d4a209295865a9d2b788510301694db229b87807469ea0d41b4d4b9173c2151da7294aeebfc9738df154bbdf11a4e117bb5dff6a3af8ce5ce333e681c1f29a44038f27567d58992eb81283e080778ac77db1400fdf49b7cf7e26be2e5af4da7830cc3be4';
const LOGIN_T3 = 'MCwwLDAsMCwwLDAsMCwwLDA=';

async function loginByPassword(
  ctx: PluginCtx,
  inputs: Record<string, string>,
): Promise<LoginResult> {
  const username = (inputs?.username || '').trim();
  const password = inputs?.password || '';
  if (!username || !password) throw ctx.error('INVALID_ARGS', '请输入账号和密码');
  const clienttime = Date.now();
  const session = newLoginSession();
  const encrypted = aesHex(
    ctx,
    JSON.stringify({ pwd: password, code: '', clienttime_ms: clienttime }),
    session.key,
    session.iv,
  );
  const pk = ctx.crypto
    .rsaEncryptHex(JSON.stringify({ clienttime_ms: clienttime, key: session.tempKey }), RSA_PUBLIC_KEY_PEM)
    .toUpperCase();
  const response = await postLogin(
    ctx,
    'https://gateway.kugou.com/v9/login_by_pwd',
    {
      plat: 1,
      support_multi: 1,
      clienttime_ms: clienttime,
      t1: LOGIN_T1,
      t2: LOGIN_T2,
      t3: LOGIN_T3,
      username,
      params: encrypted,
      pk,
      dev: getDevice().dev,
    },
    { 'x-router': 'login.user.kugou.com' },
  );
  if (toNumber(response.status) !== 1) return loginError(response);
  const credentials = extractCredentials(ctx, response, session);
  if (!credentials) return loginError(response);
  return credentialsResult(credentials);
}

// ---- 手机验证码 ----

async function sendSmsCode(
  ctx: PluginCtx,
  inputs: Record<string, string>,
): Promise<LoginResult> {
  const mobile = (inputs?.mobile || '').trim();
  if (!/^\d{11}$/.test(mobile)) throw ctx.error('INVALID_ARGS', '请输入正确的手机号');
  const response = await postLogin(ctx, 'http://login.user.kugou.com/v7/send_mobile_code', {
    businessid: 5,
    mobile,
    plat: 3,
  });
  if (toNumber(response.status) !== 1) return loginError(response);
  return { status: 'need_action', message: '验证码已发送' };
}

async function loginBySms(
  ctx: PluginCtx,
  inputs: Record<string, string>,
): Promise<LoginResult> {
  const mobile = (inputs?.mobile || '').trim();
  const code = (inputs?.code || '').trim();
  if (!/^\d{11}$/.test(mobile)) throw ctx.error('INVALID_ARGS', '请输入正确的手机号');
  if (!code) throw ctx.error('INVALID_ARGS', '请输入验证码');
  const clienttime = Date.now();
  const session = newLoginSession();
  const encrypted = aesHex(ctx, JSON.stringify({ mobile, code }), session.key, session.iv);
  const pk = ctx.crypto
    .rsaEncryptHex(JSON.stringify({ clienttime_ms: clienttime, key: session.tempKey }), RSA_PUBLIC_KEY_PEM)
    .toUpperCase();
  const masked = `${mobile.slice(0, 2)}*****${mobile.slice(10, 11)}`;
  const dfid = deviceDfid();
  const response = await postLogin(
    ctx,
    'https://loginserviceretry.kugou.com/v7/login_by_verifycode',
    {
      plat: 1,
      support_multi: 1,
      clienttime_ms: clienttime,
      mobile: masked,
      key: signParamsKey(clienttime, APPID, CLIENTVER),
      pk,
      params: encrypted,
      dfid: dfid || '-',
      dev: getDevice().dev,
      gitversion: '5f0b7c4',
      t1: liteT1(ctx),
      t2: liteT2(ctx),
    },
    {
      'User-Agent': 'Android16-1070-11440-130-0-LOGIN-wifi',
      'support-calm': '1',
    },
  );
  if (toNumber(response.status) !== 1) return loginError(response);
  const credentials = extractCredentials(ctx, response, session);
  if (!credentials) return loginError(response);
  return credentialsResult(credentials);
}

// ---- 手动填写 ----

async function loginByToken(
  ctx: PluginCtx,
  inputs: Record<string, string>,
): Promise<LoginResult> {
  const token = (inputs?.token || '').trim();
  if (!token) throw ctx.error('INVALID_ARGS', '请输入 Token');
  const userid = (inputs?.userid || '').trim();
  // 用 token 换一次账号信息，补全 vip_type / vip_token。
  const account = await refreshAccount(ctx, token, userid);
  if (account) return credentialsResult(account);
  return {
    status: 'confirmed',
    credentials: { token, userid },
    profile: { userId: userid },
  };
}

// ---- 自动续期 ----

// 概念版（lite）p3 加密密钥，来自参考项目 login_token.js 的 isLite 分支。
const REFRESH_KEY = 'c24f74ca2820225badc01946dba4fdf7';
const REFRESH_IV = 'adc01946dba4fdf7';
const LITE_T2_KEY = 'fd14b35e3f81af3817a20ae7adae7020';
const LITE_T2_IV = '17a20ae7adae7020';
const LITE_T1_KEY = '5e4ef500e9597fe004bd09a46d8add98';
const LITE_T1_IV = '04bd09a46d8add98';

/** 概念版登录体的设备指纹 t2。 */
function liteT2(ctx: PluginCtx): string {
  const info = getDevice();
  return aesHex(
    ctx,
    `${info.guid}|0f607264fc6318a92b9e13c65db7cd3c|${info.mac}|${info.dev}|${Date.now()}`,
    LITE_T2_KEY,
    LITE_T2_IV,
  );
}

/** 概念版登录体的 t1。 */
function liteT1(ctx: PluginCtx): string {
  return aesHex(ctx, `|${Date.now()}`, LITE_T1_KEY, LITE_T1_IV);
}

/**
 * 用 token 换一次账号信息（`/v5/login_by_token`），返回解密后的 data。
 * 扫码登录拿不到 VIP 字段，登录成功后用它补全 vip_type / vip_token；
 * 自动续期也复用它。
 */
async function refreshAccount(
  ctx: PluginCtx,
  token: string,
  userid: string,
): Promise<AnyRecord | null> {
  if (!token) return null;
  try {
    const dateNow = Date.now();
    // p3 使用固定 key/iv 加密 {clienttime, token}。
    const p3 = aesHex(
      ctx,
      JSON.stringify({ clienttime: Math.floor(dateNow / 1000), token }),
      REFRESH_KEY,
      REFRESH_IV,
    );
    const session = newLoginSession();
    const params = aesHex(ctx, JSON.stringify({}), session.key, session.iv);
    const pk = ctx.crypto
      .rsaEncryptHex(
        JSON.stringify({ clienttime_ms: dateNow, key: session.tempKey }),
        RSA_PUBLIC_KEY_PEM,
      )
      .toUpperCase();
    let dfid = deviceDfid();
    if (!dfid) dfid = '-';
    const response = await postLogin(ctx, 'http://login.user.kugou.com/v5/login_by_token', {
      dfid: dfid || '-',
      dev: getDevice().dev,
      p3,
      plat: 1,
      t1: liteT1(ctx),
      t2: liteT2(ctx),
      t3: LOGIN_T3,
      pk,
      params,
      userid: userid || '0',
      clienttime_ms: dateNow,
    });
    if (toNumber(response.status) !== 1) return null;
    return extractCredentials(ctx, response, session);
  } catch (error) {
    // 补全 VIP 失败不应阻断登录，仍保留 token/userid。
    ctx.log.warn('补全账号信息失败', String(error));
    return null;
  }
}

export async function loginRefresh(ctx: PluginCtx): Promise<LoginResult> {
  const token = readSetting(ctx, 'token');
  if (!token) throw ctx.error('AUTH_REQUIRED', '未登录');
  const userid = readSetting(ctx, 'userid') || '0';
  const credentials = await refreshAccount(ctx, token, userid);
  if (!credentials) return loginError({ status: 0, message: '登录已失效' });
  return credentialsResult(credentials);
}

// ---- 统一入口 ----

export async function loginStart(
  ctx: PluginCtx,
  params: { method: string; inputs?: Record<string, string> },
): Promise<LoginResult> {
  const inputs = params?.inputs ?? {};
  switch (params?.method) {
    case 'qr':
      return startQrLogin(ctx);
    case 'password':
      return loginByPassword(ctx, inputs);
    case 'sms':
      return loginBySms(ctx, inputs);
    case 'token':
      return loginByToken(ctx, inputs);
    default:
      throw ctx.error('INVALID_ARGS', `未知登录方式: ${params?.method}`);
  }
}

export async function loginAction(
  ctx: PluginCtx,
  params: { session: string; action: string; inputs?: Record<string, string> },
): Promise<LoginResult> {
  const inputs = params?.inputs ?? {};
  if (params?.action === 'sendCode') return sendSmsCode(ctx, inputs);
  throw ctx.error('INVALID_ARGS', `未知登录动作: ${params?.action}`);
}

export async function loginPoll(
  ctx: PluginCtx,
  params: { session: string },
): Promise<LoginResult> {
  const session = toText(params?.session);
  if (!session) throw ctx.error('INVALID_ARGS', '缺少登录会话');
  return pollQrLogin(ctx, session);
}

export async function loginLogout(): Promise<Record<string, never>> {
  return {};
}

// ---------- 取链 ----------

// 概念版（lite）RSA 公钥，来自参考项目 util/crypto.js 的 publicLiteRasKey。
const RSA_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB
-----END PUBLIC KEY-----`;
const KEY_SALT = '185672dd44712f60bb1736df5a377e82';
const TRACKER_HEADERS: Record<string, string> = {
  'User-Agent': ANDROID_UA,
  'x-router': 'trackercdn.kugou.com',
  'kg-rc': '1',
  'kg-thash': '5d816a0',
  'kg-rec': '1',
  'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
};

// 授权链接口（/tracker/v5/url、/v1/authorization）不能带 x-router，
// 否则网关会走错路由返回 404/502。
const AUTH_HEADERS: Record<string, string> = {
  'User-Agent': ANDROID_UA,
  'kg-rc': '1',
  'kg-thash': '5d816a0',
  'kg-rec': '1',
  'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
};

/**
 * 取链/登录用的设备 dfid。
 *
 * 参考项目的授权链与 `/v6/priv_url` 都直接用随机 24 位 dfid，从不调用设备注册
 * 接口（`r_register_dev`）；实测随机值与 `'-'` 都能通过授权链。这里沿用同一策略，
 * 省掉一次 RSA+AES 注册请求，也避免注册被风控拦截时整条取链链路被跳过。
 */
function deviceDfid(): string {
  return getDevice().dfid;
}

/** 把宿主音质偏好映射到酷狗 /v5/url 的 quality 与对应 hash。 */
function pickV5Quality(extra: AnyRecord, quality: string): { quality: number | string; hash: string } {
  const file = toText(extra.hash).toLowerCase();
  const hq = toText(extra.hq_hash).toLowerCase();
  const sq = toText(extra.sq_hash).toLowerCase();
  const res = toText(extra.res_hash).toLowerCase();
  const token = normalizeQuality(quality);
  if (token === 'flac24bit' && res) return { quality: 'flac24bit', hash: res };
  if (token === 'flac24bit' && sq) return { quality: 'flac', hash: sq };
  if (token === 'flac' && sq) return { quality: 'flac', hash: sq };
  if (token === '320k' && hq) return { quality: 320, hash: hq };
  return { quality: 128, hash: file };
}

/** `/v6/priv_url` 的 tracker key 固定盐（与官方客户端一致）。 */
const PRIV_KEY_SALT = '185672dd44712f60bb1736df5a377e82';

/**
 * 归一化宿主传来的音质值。
 *
 * 宿主目前把 MusicFree 档位 `low/standard/high/super` 原样透传给插件，
 * 而 PM 规范与 `sources[].qualities` 用的是 `128k/320k/flac/flac24bit`。
 * 这里把两套写法收敛成后者，避免“选无损却请求 128k”的错配。
 */
function normalizeQuality(quality: string): string {
  const token = toText(quality).toLowerCase();
  if (token === 'low' || token === '128k' || token === '128') return '128k';
  if (
    token === 'standard' ||
    token === '320k' ||
    token === '320' ||
    token === 'high' ||
    token === 'higher'
  ) {
    return '320k';
  }
  if (token === 'flac') return 'flac';
  if (
    token === 'super' ||
    token === 'lossless' ||
    token === 'highest' ||
    token === 'hires' ||
    token === 'flac24bit'
  ) {
    return 'flac24bit';
  }
  return '128k';
}

/** 按请求音质的 bitRate 上限过滤，避免返回超过用户选择的高音质。 */
function privBitrateCap(quality: string): number {
  const token = normalizeQuality(quality);
  if (token === '128k') return 128;
  if (token === '320k') return 320;
  return Number.POSITIVE_INFINITY;
}

/**
 * `/v6/priv_url` 取链。
 * 先匿名请求：免费版权曲目会返回明文 `info.tracker_url`；
 * 登录态请求反而可能只给加密 mgg（en_tracker_url），播放器无法解码。
 * 匿名拿不到时再带 token / vip 走会员通道。
 */
async function fetchPrivUrl(
  ctx: PluginCtx,
  extra: AnyRecord,
  quality: string,
): Promise<MediaSource | null> {
  const anonymous = await requestPrivUrl(ctx, extra, quality, false);
  if (anonymous) return anonymous;
  // 未登录时没有第二套凭证，再请求一次只会得到完全相同的结果。
  if (!readSetting(ctx, 'token')) return null;
  return requestPrivUrl(ctx, extra, quality, true);
}

async function requestPrivUrl(
  ctx: PluginCtx,
  extra: AnyRecord,
  quality: string,
  useAuth: boolean,
): Promise<MediaSource | null> {
  const hash = toText(extra.hash).toLowerCase();
  if (!hash) return null;
  const token = useAuth ? readSetting(ctx, 'token') : '';
  const vipToken = useAuth ? readSetting(ctx, 'vip_token') : '';
  const vipType = useAuth ? toNumber(readSetting(ctx, 'vip_type')) ?? 0 : 0;
  const userid = readSetting(ctx, 'userid');
  const dev = getDevice();
  const clienttimeMs = Date.now();
  const data: AnyRecord = {
    area_code: '1',
    behavior: 'play',
    qualities: [
      '128',
      '320',
      'flac',
      'high',
      'multitrack',
      'viper_atmos',
      'viper_tape',
      'viper_clear',
      'super',
    ],
    resource: {
      // 服务端按字符串解析该字段，传数字会返回 param error, unmarshal failed。
      album_audio_id: toText(extra.album_audio_id) || '0',
      collect_list_id: '3',
      collect_time: clienttimeMs,
      hash,
      id: 0,
      page_id: 1,
      type: 'audio',
    },
    tracker_param: {
      all_m: 1,
      auth: '',
      is_free_part: 0,
      key: md5(`${hash}${PRIV_KEY_SALT}${APPID}${dev.mid}${userid || 0}`),
      module_id: 0,
      need_climax: 1,
      need_xcdn: 1,
      open_time: '',
      pid: '411',
      pidversion: '3001',
      priv_vip_type: '6',
      viptoken: vipToken,
    },
    userid: userid || '0',
    vip: vipType,
  };
  // 匿名请求不能带 token，否则会进入加密 DRM 分支。
  if (token) data.token = token;
  try {
    const response = await kgRequest(ctx, {
      url: '/v6/priv_url',
      method: 'POST',
      router: 'tracker.kugou.com',
      data,
    });
    return extractPrivSource(response, quality);
  } catch (error) {
    ctx.log.warn('/v6/priv_url 取链失败', String(error));
    return null;
  }
}

function extractPrivSource(
  response: AnyRecord,
  quality: string,
): MediaSource | null {
  const raw = response?.data;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const cap = privBitrateCap(quality);
  let best: { url: string; bitrate: number; info: AnyRecord } | null = null;
  let bestOverCap: { url: string; bitrate: number; info: AnyRecord } | null = null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as AnyRecord;
    const info = (entry.info ?? {}) as AnyRecord;
    // 只接受明文 tracker_url；en_tracker_url 是加密 mgg，播放器无法解码。
    const plain = Array.isArray(info.tracker_url)
      ? (info.tracker_url as unknown[]).filter((u) => typeof u === 'string' && u)
      : [];
    const url = toText(plain[0] || entry.url);
    if (!url) continue;
    if (toText(info.tracker_type) === 'trial') continue;
    const bitrate = toNumber(info.bitrate) ?? toNumber(entry.bitRate) ?? 0;
    const hit = { url, bitrate, info };
    if (bitrate <= cap) {
      if (!best || bitrate > best.bitrate) best = hit;
    } else if (!bestOverCap || bitrate < bestOverCap.bitrate) {
      bestOverCap = hit;
    }
  }
  const picked = best || bestOverCap;
  if (!picked) return null;
  return {
    url: picked.url.startsWith('http://') ? `https://${picked.url.slice(7)}` : picked.url,
    quality: qualityTokenFromSongInfo({
      extName: toText(picked.info.extname),
      // 真实接口是 bps，测试/mock 可能给 kbps。
      bitRate: picked.bitrate >= 1000 ? Math.round(picked.bitrate / 1000) : picked.bitrate,
    } as AnyRecord),
    headers: { 'User-Agent': ANDROID_UA, Referer: 'https://www.kugou.com/' },
  };
}

/**
 * 网关 `/v5/url` 取链：带设备 dfid + 可选 token，支持 320k/flac。
 * 失败（未注册、付费、试听）返回 null，由调用方回退到 128k 接口。
 */
/**
 * 登录态取链（参考项目 `/song/url/auth` 的做法）：
 * `/v1/user_verify` 拿用户级 auth → `/v1/authorization` 拿曲目级 auth + open_time
 * → `/tracker/v5/url` 返回明文地址。概念版会员可直接取 320k/flac。
 */
function authQuality(quality: string): number | string {
  const token = normalizeQuality(quality);
  if (token === '320k') return 320;
  if (token === 'flac') return 'flac';
  if (token === 'flac24bit') return 'flac24bit';
  return 128;
}

/**
 * 授权链的音质尝试顺序。
 *
 * 24bit 不是所有会员都开放，失败时再用 flac 请求一次，避免“无损”档
 * 因为 24bit 不可用而直接掉到 320k。
 */
function authQualityChain(quality: string): Array<number | string> {
  const primary = authQuality(quality);
  if (primary === 'flac24bit') return ['flac24bit', 'flac'];
  return [primary];
}

/**
 * 识别酷狗的鉴权失败：凭证失效时抛 `AUTH_EXPIRED`，让宿主走
 * `loginRefresh` 续期并自动重试一次，而不是静默降级成匿名试听。
 */
function throwIfAuthExpired(ctx: PluginCtx, response: AnyRecord, action: string): void {
  if (!response || typeof response !== 'object') return;
  const code = toNumber(response.error_code);
  const message = `${toText(response.msg) || toText(response.error) || ''}`.toLowerCase();
  const expired =
    code === 20018 ||
    /token|登录|login|auth|失效|过期|expired/.test(message);
  if (expired) {
    // 宿主续期后会重试；清掉 30 分钟的 user_auth 缓存，确保用新 token 重新取授权。
    ctx.cache.remove('kg:user_auth');
    throw ctx.error('AUTH_EXPIRED', `酷狗登录凭证已失效（${action}）`);
  }
}

async function fetchAuthUrl(
  ctx: PluginCtx,
  extra: AnyRecord,
  quality: string,
): Promise<MediaSource | null> {
  if (!readSetting(ctx, 'token')) return null;
  const hash = toText(extra.hash).toLowerCase();
  if (!hash) return null;
  const albumAudioId = toNumber(extra.album_audio_id) ?? 0;
  try {
    const userAuth = await fetchUserAuth(ctx);
    if (!userAuth) return null;
    const songAuth = await fetchSongAuth(ctx, hash, albumAudioId, userAuth);
    if (!songAuth) return null;

    const dev = getDevice();
    // 与参考项目一致：用会话内随机 dfid，不依赖设备注册结果。
    const dfid = deviceDfid();
    const userid = readSetting(ctx, 'userid');
    const clienttime = Math.floor(Date.now() / 1000);
    const qualities = authQualityChain(quality);
    for (let i = 0; i < qualities.length; i += 1) {
      const params: AnyRecord = {
        album_id: toNumber(extra.album_id) ?? 0,
        area_code: 1,
        module: '',
        hash,
        need_m: 0,
        ssa_flag: 'is_fromtrack',
        version: 11430,
        open_time: songAuth.openTime,
        ptype: 0,
        need_ogg: 1,
        page_id: 967177915,
        auth: songAuth.auth,
        mtype: 0,
        quality: qualities[i],
        album_audio_id: albumAudioId,
        behavior: 'play',
        pid: 411,
        module_id: 51,
        cmd: 26,
        ppage_id: '356753938,823673182,967485191',
        clientver: 11561,
        pidversion: 3001,
        cdnBackup: 1,
        dfid,
        mid: dev.mid,
        uuid: '-',
        appid: APPID,
        clienttime,
      };
      if (userid) params.userid = userid;
      params.token = readSetting(ctx, 'token');
      params.key = md5(`${hash}${KEY_SALT}${APPID}${dev.mid}${userid || 0}`);
      // 参考项目 song_url_auth 的 notSign 实际未生效，仍会带 android signature。
      params.signature = signatureAndroid(params, '');

      const query = Object.keys(params)
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
        .join('&');
      const response = (await ctx.http.get(`https://gateway.kugou.com/tracker/v5/url?${query}`, {
        headers: Object.assign({}, AUTH_HEADERS, {
          dfid,
          mid: dev.mid,
          clienttime: String(clienttime),
        }),
        timeout: 20000,
      })).data;
      const source = extractAuthSource(response, quality);
      if (source) return source;
    }
    return null;
  } catch (error) {
    if ((error as AnyRecord)?.code === 'AUTH_EXPIRED') throw error;
    ctx.log.warn('/tracker/v5/url 授权取链失败', String(error));
    return null;
  }
}

async function fetchUserAuth(ctx: PluginCtx): Promise<string> {
  const cached = ctx.cache.get('kg:user_auth');
  if (typeof cached === 'string' && cached) return cached;
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (!token) return '';
  try {
    const dev = getDevice();
    const dfid = deviceDfid();
    const clienttime = Math.floor(Date.now() / 1000);
    const params: AnyRecord = {
      dfid,
      mid: dev.mid,
      uuid: '-',
      appid: APPID,
      clientver: 11430,
      clienttime,
      platid: 1,
      module_id: 51,
      token,
      userid,
    };
    params.signature = signatureAndroid(params, '');
    const query = Object.keys(params)
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    const response = (await ctx.http.get(`https://gateway.kugou.com/v1/user_verify?${query}`, {
      headers: Object.assign({}, AUTH_HEADERS, {
        'x-router': 'trackercdngz.kugou.com',
        dfid,
        mid: dev.mid,
        clienttime: String(clienttime),
      }),
      timeout: 20000,
    })).data;
    const auth = toText(response?.data?.auth);
    if (auth) {
      ctx.cache.set('kg:user_auth', auth, 30 * 60 * 1000);
      return auth;
    }
    throwIfAuthExpired(ctx, response, '/v1/user_verify');
    return '';
  } catch (error) {
    if ((error as AnyRecord)?.code === 'AUTH_EXPIRED') throw error;
    ctx.log.warn('/v1/user_verify 获取授权失败', String(error));
    return '';
  }
}

async function fetchSongAuth(
  ctx: PluginCtx,
  hash: string,
  albumAudioId: number,
  userAuth: string,
): Promise<{ auth: string; openTime: number } | null> {
  try {
    const dev = getDevice();
    const dfid = deviceDfid();
    const clienttime = Math.floor(Date.now() / 1000);
    const params: AnyRecord = {
      dfid,
      mid: dev.mid,
      uuid: '-',
      appid: APPID,
      clientver: 11561,
      clienttime,
      platid: 1,
      module_id: 51,
      album_audio_id: albumAudioId,
      hash,
      authorization: userAuth,
      token: readSetting(ctx, 'token'),
      userid: readSetting(ctx, 'userid'),
    };
    params.signature = signatureAndroid(params, '');
    const query = Object.keys(params)
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    const response = (await ctx.http.get(`https://gateway.kugou.com/v1/authorization?${query}`, {
      headers: Object.assign({}, AUTH_HEADERS, {
        'x-router': 'trackercdngz.kugou.com',
        dfid,
        mid: dev.mid,
        clienttime: String(clienttime),
      }),
      timeout: 20000,
    })).data;
    const auth = toText(response?.data?.auth);
    if (!auth) {
      throwIfAuthExpired(ctx, response, '/v1/authorization');
      return null;
    }
    return { auth, openTime: toNumber(response?.data?.open_time) ?? 0 };
  } catch (error) {
    if ((error as AnyRecord)?.code === 'AUTH_EXPIRED') throw error;
    ctx.log.warn('/v1/authorization 获取授权失败', String(error));
    return null;
  }
}

function extractAuthSource(response: AnyRecord, quality: string): MediaSource | null {
  // `/tracker/v5/url` 的 url 可能是数组，取第一条；没有再用 backupUrl。
  const rawUrl = Array.isArray(response?.url) ? response.url[0] : response?.url;
  const url =
    toText(rawUrl) ||
    (Array.isArray(response?.backupUrl) ? toText(response.backupUrl[0]) : '');
  if (!url) return null;
  return {
    url: url.startsWith('http://') ? `https://${url.slice(7)}` : url,
    quality: qualityTokenFromSongInfo({
      extName: toText(response?.extName),
      bitRate: (() => {
        const raw = toNumber(response?.bitRate) ?? 0;
        return raw >= 1000 ? Math.round(raw / 1000) : raw;
      })(),
    } as AnyRecord),
    headers: { 'User-Agent': ANDROID_UA, Referer: 'https://www.kugou.com/' },
  };
}

async function fetchV5Url(ctx: PluginCtx, extra: AnyRecord, quality: string): Promise<MediaSource | null> {
  try {
    const picked = pickV5Quality(extra, quality);
    if (!picked.hash) return null;
    const dfid = deviceDfid();

    const dev = getDevice();
    const token = readSetting(ctx, 'token');
    const userid = readSetting(ctx, 'userid');
    const clienttime = Math.floor(Date.now() / 1000);
    const params: AnyRecord = {
      dfid,
      mid: dev.mid,
      uuid: '-',
      appid: APPID,
      clientver: 11430,
      clienttime,
      album_id: toNumber(extra.album_id) ?? 0,
      area_code: 1,
      hash: picked.hash,
      ssa_flag: 'is_fromtrack',
      version: 11430,
      // 概念版（lite）平台参数，与 song_url.js 的 platform=lite 分支一致。
      page_id: 967177915,
      quality: picked.quality,
      album_audio_id: toNumber(extra.album_audio_id) ?? 0,
      behavior: 'play',
      pid: 411,
      cmd: 26,
      pidversion: 3001,
      IsFreePart: 0,
      ppage_id: '356753938,823673182,967485191',
      cdnBackup: 1,
      module: '',
    };
    if (token) params.token = token;
    if (userid) params.userid = userid;
    params.key = md5(`${picked.hash}${KEY_SALT}${APPID}${dev.mid}${userid || 0}`);
    params.signature = signatureAndroid(params, '');

    const query = Object.keys(params)
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    const response = (await ctx.http.get(`https://gateway.kugou.com/v5/url?${query}`, {
      headers: Object.assign({}, TRACKER_HEADERS, {
        dfid,
        mid: dev.mid,
        clienttime: String(clienttime),
      }),
      timeout: 20000,
    })).data;
    const url = toText(response?.url);
    if (!url) return null;
    return {
      url: url.startsWith('http://') ? `https://${url.slice(7)}` : url,
      quality: qualityTokenFromSongInfo(response),
      headers: { 'User-Agent': ANDROID_UA, Referer: 'https://www.kugou.com/' },
    };
  } catch (error) {
    ctx.log.warn('v5/url 取链失败，回退 128k', String(error));
    return null;
  }
}

/**
 * 酷狗官方播放信息接口（m.kugou.com），免签名、免 SSA，作为 128k 兜底。
 * 免费曲目返回真实播放地址；付费曲目返回 error=需要付费。
 */
async function fetchSongInfo(ctx: PluginCtx, hash: string): Promise<AnyRecord | null> {
  try {
    const token = readSetting(ctx, 'token');
    const userid = readSetting(ctx, 'userid');
    const response = (await ctx.http.get('https://m.kugou.com/app/i/getSongInfo.php', {
      params: {
        cmd: 'playInfo',
        hash: hash.toLowerCase(),
        ...(token ? { token } : {}),
        ...(userid ? { userid } : {}),
      },
      headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
      timeout: 20000,
    })).data;
    return response && typeof response === 'object' ? response : null;
  } catch (error) {
    ctx.log.warn('getSongInfo 请求失败', String(error));
    return null;
  }
}

function qualityTokenFromSongInfo(info: AnyRecord): string {
  const ext = toText(info.extName).toLowerCase();
  const bitRate = toNumber(info.bitRate) ?? 0;
  if (ext.includes('flac') || ext.includes('ape') || ext.includes('wav')) {
    return bitRate >= 1000 ? 'flac24bit' : 'flac';
  }
  if (bitRate >= 320) return '320k';
  if (bitRate >= 192) return '192k';
  return '128k';
}

/** 按请求音质优先选择对应文件 hash，最终兜底到 128k hash。 */
function hashCandidates(extra: AnyRecord, quality: string): string[] {
  const file = toText(extra.hash);
  const hq = toText(extra.hq_hash);
  const sq = toText(extra.sq_hash);
  const res = toText(extra.res_hash);
  const order: string[] = [];
  const push = (value: string) => {
    const hash = value.toLowerCase();
    if (hash && order.indexOf(hash) === -1) order.push(hash);
  };

  const token = normalizeQuality(quality);
  if (token === 'flac' || token === 'flac24bit') {
    push(res);
    push(sq);
    push(hq);
  } else if (token === '320k') {
    push(hq);
    push(file);
  } else {
    push(file);
  }
  push(file);
  push(hq);
  push(sq);
  push(res);
  return order;
}

export async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const extra = (params.track.extra ?? {}) as AnyRecord;
  // 宿主可能传 MusicFree 档位（low/standard/high/super），统一成 PM 质量 token。
  const requested = normalizeQuality(toText(params.quality));
  // 登录态优先走授权链 /v1/user_verify → /v1/authorization → /tracker/v5/url，
  // 与参考项目 /song/url/auth 一致，非会员也能拿到完整 128（ogg）。
  const authed = await fetchAuthUrl(ctx, extra, requested);
  if (authed) return authed;
  // 未登录兜底：/v6/priv_url 匿名返回明文 tracker_url。
  const priv = await fetchPrivUrl(ctx, extra, requested);
  if (priv) return priv;

  // 回退网关 /v5/url（设备注册后可用，支持 320k/flac）。
  const v5 = await fetchV5Url(ctx, extra, requested);
  if (v5) return v5;

  const candidates = hashCandidates(extra, requested);
  if (candidates.length === 0) throw ctx.error('NOT_FOUND', '缺少歌曲 hash，无法取链');

  let lastError = '';
  for (let i = 0; i < candidates.length; i += 1) {
    const info = await fetchSongInfo(ctx, candidates[i]);
    const url = toText(info?.url);
    if (url) {
      return {
        url,
        quality: qualityTokenFromSongInfo((info ?? {}) as AnyRecord),
        headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
      };
    }
    const error = toText(info?.error);
    if (error) lastError = error;
  }

  const message = lastError ? `未获取到播放地址：${lastError}` : '未获取到播放地址';
  if (/付费|版权|VIP|vip|下架|无/.test(lastError)) {
    throw ctx.error('NOT_FOUND', message);
  }
  throw ctx.error('UPSTREAM_ERROR', message, { retryable: true });
}

// ---------- 歌词 ----------

/** 歌词搜索得到的候选（酷狗的 LRC 与 KRC 共用同一个 id/accesskey）。 */
type KugouLyricCandidate = { id: string; accesskey: string };

/** 酷狗 `/search` 接口返回的原始候选（只列本插件用到的字段）。 */
type KugouRawCandidate = {
  id?: unknown;
  accesskey?: unknown;
  song?: unknown;
  singer?: unknown;
  duration?: unknown;
  score?: unknown;
  language?: unknown;
  product_from?: unknown;
  contenttype?: unknown;
  content_format?: unknown;
  krctype?: unknown;
};

/**
 * 调酷狗的歌词搜索接口。
 *
 * `hash` 与 `keyword` 二选一：带 hash 是「按曲目精确匹配」，只带 keyword 是
 * 「按歌名歌手找」。两者都带时服务端优先用 hash。
 *
 * `man` 决定返回几条：
 * - `'yes'` 返回候选列表（选择歌词弹窗用）；
 * - `'no'` 只返回**最佳匹配**一条，用于标记「智能推荐」。
 *
 * **`duration` 必须传毫秒**：实测传对时长后服务端按接近度排序
 * （diff 0.0s → 0.6s → 3.9s）；不传则按别的规则排，第一首可能是
 * 同名的翻唱或片段（实测「晴天」首条只有 116 秒）。
 */
async function fetchLyricCandidates(
  ctx: PluginCtx,
  options: {
    hash?: string;
    keyword?: string;
    durationMs?: number;
    man: 'yes' | 'no';
  },
): Promise<KugouRawCandidate[]> {
  const params: AnyRecord = {
    ver: 1,
    man: options.man,
    client: 'pc',
    // fmt 只影响搜索结果的格式提示；下载时再按需要选 lrc / krc。
    fmt: 'lrc',
    charset: 'utf8',
  };
  if (options.hash) params.hash = options.hash;
  if (options.keyword) params.keyword = options.keyword;
  if (options.durationMs && options.durationMs > 0) {
    params.duration = Math.round(options.durationMs);
  }

  const searchResponse = (await ctx.http.get('https://lyrics.kugou.com/search', {
    params,
    headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
  })).data;

  return Array.isArray(searchResponse?.candidates) ? searchResponse.candidates : [];
}

/** 曲目的搜索关键词：`歌手 - 歌名`（与 EchoMusic 一致）。 */
function lyricKeywordOf(track: Track): string {
  const artist = (track.artists || []).filter(Boolean).join(',');
  return artist ? `${artist} - ${track.title}` : track.title;
}

/** 曲目时长（毫秒）；未知返回 undefined。 */
function lyricDurationOf(track: Track): number | undefined {
  const seconds = track.duration;
  return typeof seconds === 'number' && seconds > 0
    ? Math.round(seconds * 1000)
    : undefined;
}

/** 曲目的酷狗 hash（歌词接口按它做精确匹配）。 */
function lyricHashOf(track: Track): string {
  const extra = (track.extra ?? {}) as AnyRecord;
  return toText(extra.hash || track.id).toLowerCase();
}

/**
 * 自动匹配用的候选：先按 hash 精确查，查不到再退回关键词。
 *
 * 与 EchoMusic 的顺序一致。hash 命中的是「这首歌本身的歌词」，
 * 关键词命中可能是同名不同版本，所以 hash 优先。
 */
async function autoMatchLyricCandidate(
  ctx: PluginCtx,
  track: Track,
): Promise<KugouLyricCandidate | null> {
  const hash = lyricHashOf(track);
  const keyword = lyricKeywordOf(track);
  const durationMs = lyricDurationOf(track);

  // 有 hash 时先精确匹配；没有 hash 直接用关键词。
  const raw = hash
    ? await fetchLyricCandidates(ctx, { hash, keyword, durationMs, man: 'yes' })
    : await fetchLyricCandidates(ctx, { keyword, durationMs, man: 'yes' });

  const candidates =
    raw.length > 0
      ? raw
      : await fetchLyricCandidates(ctx, { keyword, durationMs, man: 'yes' });

  const first = candidates[0];
  const id = toText(first?.id);
  if (!id) return null;
  return { id, accesskey: toText(first?.accesskey) };
}

/**
 * 把酷狗候选转成宿主契约的 [LyricCandidate]。
 *
 * 只放宿主会读的字段，其余（accesskey 等）进 `extra` 原样回传。
 *
 * **标签按实测判断，不按 `krctype`**：酷狗这个接口的 `krctype` 实测恒为 2，
 * 但所有候选都能取到带字标签的 KRC（EchoMusic 用 `krctype === 1` 判「逐字」，
 * 在这个接口上永远不成立）。真正能区分的是 `content_format`：
 * `2` = KRC（带逐字与翻译/音译），`1` = 普通 LRC。
 */
function toLyricCandidate(raw: KugouRawCandidate): LyricCandidate | null {
  const id = toText(raw?.id);
  if (!id) return null;
  const accesskey = toText(raw?.accesskey);
  // 宿主按 id 记住用户的选择，但取词必须有 accesskey；缺一个这条就没法用。
  if (!accesskey) return null;

  const title = toText(raw?.song);
  const singer = toText(raw?.singer);
  const durationMs = toNumber(raw?.duration);
  const score = toNumber(raw?.score);
  const language = toText(raw?.language);
  const productFrom = toText(raw?.product_from);
  const contentFormat = toNumber(raw?.content_format);
  const contentType = toNumber(raw?.contenttype);

  const tags: string[] = [];
  if (productFrom) tags.push(productFrom);
  if (contentFormat === 2) tags.push('逐字');
  if (language) tags.push(language);
  // contenttype === 2 表示纯文本、没有时间轴，选了也不能滚动。
  if (contentType === 2) tags.push('无时间轴');

  return {
    id,
    title: title || undefined,
    artists: singer ? [singer] : undefined,
    duration: durationMs && durationMs > 0 ? durationMs / 1000 : undefined,
    score: score !== undefined ? score : undefined,
    tags,
    // accesskey 跨请求会变，所以每次搜索都要重新拿，不能缓存候选对象。
    extra: { accesskey },
  };
}

/** 按候选 id + accesskey 还原成取词用的结构。 */
function candidateFromExtra(
  candidate: LyricCandidate | undefined,
): KugouLyricCandidate | null {
  if (!candidate) return null;
  const id = toText(candidate.id);
  if (!id) return null;
  const extra = (candidate.extra ?? {}) as AnyRecord;
  const accesskey = toText(extra.accesskey);
  if (!accesskey) return null;
  return { id, accesskey };
}

/**
 * 下载指定格式的歌词明文。
 *
 * **酷狗服务端不理会 `decode` 参数**——实测 `decode=true`、`decode=1`、
 * 带不带 `charset` 都一样，`content` 始终是 base64 密文，也没有
 * `decodeContent` 字段（那是别的上游服务端的扩展）。所以必须客户端解密：
 *
 *   base64 → 跳过 4 字节 magic `krc1` → 异或固定密钥 → zlib 解压 → UTF-8
 *
 * LRC 的 `content` 是明文 base64（解一次即得文本），KRC 是二进制。
 */
async function downloadLyric(
  ctx: PluginCtx,
  candidate: KugouLyricCandidate,
  fmt: 'lrc' | 'krc',
): Promise<string> {
  const response = (await ctx.http.get('https://lyrics.kugou.com/download', {
    params: {
      ver: 1,
      client: 'pc',
      id: candidate.id,
      accesskey: candidate.accesskey,
      fmt,
      decode: true,
      charset: 'utf8',
    },
    headers: { 'User-Agent': WEB_UA },
  })).data;

  if (typeof response?.content !== 'string' || !response.content) return '';

  if (fmt === 'krc') {
    return decodeKrc(ctx, response.content);
  }

  // LRC：明文 base64，解一次即可。若上游已给明文（含方括号），直接用。
  const content = response.content;
  if (content.includes('[') && content.includes(']')) return content;
  return base64DecodeUtf8(content);
}

/** KRC 固定异或密钥（酷狗客户端内置，公开算法）。 */
const KRC_KEY = [
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
  0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
];

/**
 * 解密 KRC：base64 → 去 4 字节 `krc1` magic → 异或 → zlib 解压 → UTF-8。
 *
 * 任何一步失败都返回空串，调用方据此退回行级歌词——逐字是增强，
 * 不该让整首歌没歌词。
 */
function decodeKrc(ctx: PluginCtx, content: string): string {
  try {
    // 明文（未加密）直接返回：某些上游会预解密。
    if (content.includes('[') && content.includes(']')) return content;

    const raw = ctx.crypto.b64ToBytes(content);
    if (raw.length <= 4) return '';

    // 校验 magic：不是 `krc1` 说明格式变了，别再往下猜。
    const magic = String.fromCharCode(raw[0], raw[1], raw[2], raw[3]);
    if (magic !== 'krc1') return '';

    const body = new Array(raw.length - 4);
    for (let i = 4; i < raw.length; i += 1) {
      body[i - 4] = raw[i] ^ KRC_KEY[(i - 4) % KRC_KEY.length];
    }
    // 解压：body 是字节数组，转 base64 交给宿主原生桥。
    const inflated = ctx.zlib.inflate(ctx.crypto.bytesToB64(body));
    return ctx.zlib.b64ToUtf8(inflated);
  } catch {
    return '';
  }
}

/**
 * 取一份歌词：行级 LRC 兜底 + KRC 逐字增强。
 *
 * 两个请求并发发：KRC 失败不影响 LRC——用户至少要能看到行级歌词，
 * 逐字只是锦上添花。
 */
async function fetchLyricForCandidate(
  ctx: PluginCtx,
  candidate: KugouLyricCandidate,
): Promise<PluginLyric | string> {
  const [lrc, krc] = await Promise.all([
    downloadLyric(ctx, candidate, 'lrc').catch(() => ''),
    downloadLyric(ctx, candidate, 'krc').catch(() => ''),
  ]);

  if (!lrc && !krc) return '';

  // 逐字歌词**原样透传** KRC 明文，不在插件里转格式。
  //
  // 转换是有损的：第一版就是把字标签的真实 duration 丢了（宿主只能靠
  // 「到下一个字起点的距离」猜，行末字永远猜错），表现为「字已经唱过去了，
  // 光带还没扫完」。宿主会自动识别格式，插件只负责解密。
  const wordByWord = krc;
  // 翻译与音译都只在 KRC 的 [language:] 里，行级 LRC 接口不返回。
  const lang = krc ? decodeLanguageSection(krc) : { translation: '', romanization: '' };
  return {
    lyric: lrc,
    translation: lang.translation || undefined,
    romanization: lang.romanization || undefined,
    // 新宿主导 `wordByWord`（优先），老宿主导 `wordByWordLrc`。
    wordByWord: wordByWord || undefined,
    wordByWordLrc: krc ? krcToEnhancedLrc(krc) || undefined : undefined,
  };
}

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track; candidate?: LyricCandidate },
): Promise<string | PluginLyric> {
  // 用户在选择歌词弹窗里指定了版本：直接取它，不再重新匹配。
  // 指定了却取不到时返回空串，由宿主提示「这个来源没歌词」——
  // 静默换回自动匹配会让用户以为选择没生效。
  const picked = candidateFromExtra(params.candidate);
  if (params.candidate) {
    if (!picked) return '';
    return fetchLyricForCandidate(ctx, picked);
  }

  const candidate = await autoMatchLyricCandidate(ctx, params.track);
  if (!candidate) return '';
  return fetchLyricForCandidate(ctx, candidate);
}

/** KRC 明文里的行时间戳：`[start_ms,duration_ms]`。 */
const KRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
/** KRC 明文里的字标签：`<offset,duration>` 或 `<offset,duration,prop>`。 */
const KRC_WORD_RE = /<(-?\d+),(-?\d+)(?:,-?\d+)?>/g;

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
 * 把 KRC 明文转成增强 LRC，**仅用于兼容老宿主**。
 *
 * 新宿主直接解析 `wordByWord` 里的 KRC 明文，不走这里。老宿主只认增强 LRC，
 * 插件同时给 `wordByWordLrc` 让它们仍能看到逐字歌词。
 *
 * KRC：`[12500,4200]<0,300,0>運<300,400,0>命`
 * 增强 LRC：`[00:12.500]<00:12.500,300>運<00:12.800,400>命`
 *
 * 字标签里的 offset 是**相对行首**的偏移，必须加上行 start 才是绝对时间。
 * 时长原样带上——老宿主即使解析出时长也会忽略，但新宿主万一读的是这条
 * 降级路径（`wordByWord` 为空时），也不至于丢字段。
 */
export function krcToEnhancedLrc(krc: string): string {
  if (!krc) return '';
  const out: string[] = [];
  for (const rawLine of krc.split(/\r?\n/)) {
    // 酷狗返回的 KRC 明文首行带 UTF-8 BOM，而 JS 的 trim() 不剥 U+FEFF
    // （它不是空白字符）。不显式去掉的话首行会匹配不上行时间戳。
    const line = rawLine.replace(/^\uFEFF/, '').trim();
    if (!line) continue;
    const m = KRC_LINE_RE.exec(line);
    if (!m) continue; // 元数据行（[id:] / [ar:] 等）
    const lineStart = Number(m[1]);
    if (!Number.isFinite(lineStart)) continue;
    const rest = m[3] ?? '';

    // 每个字标签的起点 → 文本（到下一个标签前为止）。
    const tags = Array.from(rest.matchAll(KRC_WORD_RE));
    if (tags.length === 0) {
      const plain = rest.trim();
      if (plain) out.push(`${msToLrcTime(lineStart)}${plain}`);
      continue;
    }

    let row = '';
    for (let i = 0; i < tags.length; i += 1) {
      const tag = tags[i];
      const offset = Number(tag[1]);
      const duration = Number(tag[2]);
      const start = tag.index + tag[0].length;
      const end = i + 1 < tags.length ? tags[i + 1].index : rest.length;
      const text = rest.substring(start, end);
      if (!text) continue;
      const abs = lineStart + (Number.isFinite(offset) ? offset : 0);
      // 行首只写一次行级时间戳，行内每个字写 `<绝对时间[,时长]>`。
      const tagText =
        Number.isFinite(duration) && duration > 0
          ? `<${msToWordTime(abs)},${Math.round(duration)}>`
          : `<${msToWordTime(abs)}>`;
      row += `${row ? '' : msToLrcTime(lineStart)}${tagText}${text}`;
    }
    if (row) out.push(row);
  }
  return out.join('\n');
}


/**
 * 从 KRC 的 `[language:]` 元数据里取翻译或音译。
 *
 * 格式：`[language:<base64>]`，解码后是
 * `{"content":[{"type":1,"language":0,"lyricContent":[["行1"],["行2"]]}]}`。
 *
 * **按 `type` 区分，不是 `language`**：实测同一首歌的两个 section 里
 * `language` 都是 0，只有 `type` 不同——`1` 是翻译、`0` 是音译。
 * 按 `language` 取会拿到第一个 section，碰巧是翻译时看着没错，
 * 但取音译就永远取不到。（对齐 EchoMusic `decodeLanguageLine`）
 *
 * base64 里可能夹带换行/空白，先清洗字符再补 padding，否则 atob 会失败。
 */
function decodeLanguageSection(krc: string): {
  translation: string;
  romanization: string;
} {
  const empty = { translation: '', romanization: '' };
  const m = /^\[language:(.+)\]$/m.exec(krc);
  if (!m) return empty;

  // 只保留合法 base64 字符并补齐 padding。
  const cleaned = m[1].replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned) return empty;
  const pad = (4 - (cleaned.length % 4)) % 4;
  let data: AnyRecord;
  try {
    data = JSON.parse(base64DecodeUtf8(cleaned + '='.repeat(pad)));
  } catch {
    return empty;
  }

  // 逐行时间戳：跳过元数据行，顺序与歌词行一致。
  const times: string[] = [];
  for (const rawLine of krc.split(/\r?\n/)) {
    const line = rawLine.replace(/^﻿/, '').trim();
    const lm = KRC_LINE_RE.exec(line);
    if (!lm) continue;
    times.push(msToLrcTime(Number(lm[1])));
  }

  const sections = Array.isArray(data?.content) ? data.content : [];
  return {
    translation: _sectionToLrc(
      sections.find((s: AnyRecord) => Number(s?.type) === 1),
      times,
    ),
    romanization: _sectionToLrc(
      sections.find((s: AnyRecord) => Number(s?.type) === 0),
      times,
    ),
  };
}

/** 把 `[language:]` 的一个 section 套上 KRC 行时间戳，拼成行级 LRC。 */
function _sectionToLrc(section: AnyRecord | undefined, times: string[]): string {
  const rows = Array.isArray(section?.lyricContent) ? section.lyricContent : [];
  const out: string[] = [];
  for (let i = 0; i < rows.length && i < times.length; i += 1) {
    const row = rows[i];
    // 每行是字符串数组（按字拆开），直接拼接。
    const text = Array.isArray(row) ? row.join('') : '';
    if (text.trim()) out.push(`${times[i]}${text}`);
  }
  return out.join('\n');
}

// ---------- 榜单 ----------

export async function getTopLists(ctx: PluginCtx): Promise<TopListGroup[]> {
  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/rank/list', {
    params: { version: 9108, plat: 0, page: 1, pagesize: 100 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : Array.isArray(data.list) ? data.list : [];
  const items: TopList[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['rankid', 'rank_id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      title: toText(pick(raw, ['rankname', 'rank_name'])),
      cover: fixCover(pick(raw, ['img_9', 'img_5', 'imgurl', 'cover'])),
      description: toText(pick(raw, ['intro', 'description'])) || undefined,
    });
  }
  return [{ title: '酷狗榜单', items }];
}

export async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  const pageSize = 100;
  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/rank/song', {
    params: {
      rankid: params.topList?.id,
      page,
      pagesize: pageSize,
      version: 9108,
      plat: 0,
      area_code: 1,
      tag: 'em',
    },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : findTrackArray(data);
  const items = mapTracks(list);
  return {
    items,
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, pageSize) : list.length >= pageSize,
  };
}

// ---------- 推荐位 ----------

/** 每日推荐（未登录时退化为热门推荐；失败返回空）。 */
async function fetchDailyRecommend(ctx: PluginCtx): Promise<Track[]> {
  const userid = readSetting(ctx, 'userid') || '0';
  try {
    const response = await kgRequest(ctx, {
      url: '/everyday_song_recommend',
      method: 'POST',
      router: 'everydayrec.service.kugou.com',
      data: { platform: 'android', userid },
    });
    return mapTracks(findTrackArray(response));
  } catch (error) {
    ctx.log.warn('每日推荐获取失败', String(error));
    return [];
  }
}

const HISTORY_MAX_PAGES = 3;
const HISTORY_MAX_ROWS = 150;

/** 概念版主列表（type=1，酷狗概念版手机端），按 bp 翻页取操作流。 */
async function fetchLiteHistoryRows(
  ctx: PluginCtx,
  token: string,
  userid: string,
): Promise<AnyRecord[]> {
  const rows: AnyRecord[] = [];
  let bp = '';
  for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
    const params: AnyRecord = { userid, token, type: 1 };
    if (bp) params.bp = bp;
    const response = await kgRequest(ctx, {
      url: '/playhistory/youth/v1/get_songs',
      method: 'GET',
      params,
    });
    const data = (response?.data ?? {}) as AnyRecord;
    if (Array.isArray(data.songs)) rows.push(...data.songs);
    const rawBp = data.bp;
    const nextBp =
      typeof rawBp === 'string' ? rawBp : typeof rawBp === 'number' ? String(rawBp) : '';
    const finished = data.has_more === false || data.bp_finished === true;
    if (finished || !nextBp || nextBp === bp || rows.length >= HISTORY_MAX_ROWS) break;
    bp = nextBp;
  }
  return rows;
}

/** 标准版历史，作为概念版主列表为空时的兜底。 */
async function fetchStandardHistoryRows(
  ctx: PluginCtx,
  token: string,
  userid: string,
): Promise<AnyRecord[]> {
  const response = await kgRequest(ctx, {
    url: '/playhistory/v1/get_songs',
    method: 'POST',
    data: { token, userid, source_classify: 'app', to_subdivide_sr: 1 },
  });
  const data = (response?.data ?? {}) as AnyRecord;
  return Array.isArray(data.songs) ? data.songs : [];
}

/** 最近收听（需要登录）。
 *
 * 注意：服务端返回的 `songs[]` 是**操作流**，不是去重后的歌曲列表——
 * 每次播放是一条 `op=1` 的 ADD，删除是一条 `op=0` 的 DELETE，同一首歌会重复出现。
 * 官方客户端的「最近收听」会归并成唯一歌曲并按时间倒序；这里做同样的处理，
 * 否则会出现重复项、已删除的歌曲，而且事件顺序一变整张列表看起来就完全不同。
 *
 * 概念版（Lite）的拉取是 GET + query，`type=1` 表示概念版手机端主列表，
 * 不走标准版的 POST /playhistory/v1/get_songs。
 */
async function fetchUserHistory(ctx: PluginCtx): Promise<Track[]> {
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (!token || !userid) throw ctx.error('AUTH_REQUIRED', '登录后查看最近收听');

  let rows = await fetchLiteHistoryRows(ctx, token, userid);
  // 没用过概念版时主列表可能为空，退回标准版历史，至少能看到账号在其它端的记录。
  if (rows.length === 0) rows = await fetchStandardHistoryRows(ctx, token, userid);

  // 按歌曲归并：保留最后一次操作，最新操作是 DELETE 的歌曲丢弃。
  const latest = new Map<string, { row: AnyRecord; ot: number }>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const info = row.info && typeof row.info === 'object' ? row.info : {};
    const key = toText(
      pick(row, ['mxid']) ?? pick(info, ['mixsongid', 'album_audio_id', 'audio_id', 'hash']),
    );
    if (!key) continue;
    const ot = toNumber(row.ot) ?? 0;
    const prev = latest.get(key);
    if (!prev || ot >= prev.ot) latest.set(key, { row, ot });
  }

  const songs = [...latest.values()]
    .filter((entry) => toNumber(entry.row.op) !== 0)
    .sort((a, b) => b.ot - a.ot)
    .map((entry) => entry.row.info)
    .filter((info) => info && typeof info === 'object');
  return mapTracks(songs);
}

/** 用户自建歌单（需要登录）；未登录或失败返回空。 */
async function fetchUserPlaylists(ctx: PluginCtx): Promise<Sheet[]> {
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (!token || !userid) return [];
  const response = await kgRequest(ctx, {
    url: '/v7/get_all_list',
    method: 'POST',
    router: 'cloudlist.service.kugou.com',
    params: { plat: 1 },
    data: { userid, token, total_ver: 979, type: 2, page: 1, pagesize: 30 },
  });
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : Array.isArray(data.list) ? data.list : [];
  const out: Sheet[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['global_collection_id', 'listid', 'list_id', 'id']);
    if (id === undefined) continue;
    const count = toNumber(pick(raw, ['count', 'song_count', 'total'])) ?? 0;
    // 空歌单（如未使用的「默认收藏」）不放进推荐位，避免点开是空列表。
    if (count <= 0) continue;
    out.push({
      id: `pl:${String(id)}`,
      title: toText(pick(raw, ['name', 'list_name', 'specialname'])) || '未命名歌单',
      cover: fixCover(pick(raw, ['pic', 'img', 'cover', 'list_pic'])),
      trackCount: count,
      description: count > 0 ? `共 ${count} 首` : undefined,
    });
  }
  return out;
}

/** 按集合 id 拉取歌曲（歌单 / 用户歌单详情共用）。 */
async function fetchCollectionTracks(
  ctx: PluginCtx,
  collectionId: string,
  page: number,
): Promise<Page<Track>> {
  const response = await kgRequest(ctx, {
    url: '/pubsongs/v2/get_other_list_file_nofilt',
    method: 'GET',
    params: {
      area_code: 1,
      begin_idx: (page - 1) * PAGE_SIZE,
      plat: 1,
      type: 1,
      mode: 1,
      personal_switch: 1,
      extend_fields: 'abtags,hot_cmt,popularization',
      pagesize: PAGE_SIZE,
      global_collection_id: collectionId,
    },
  });
  const list = findTrackArray(response?.data);
  return { items: mapTracks(list), hasMore: list.length >= PAGE_SIZE };
}

export async function getRecommend(ctx: PluginCtx): Promise<RecommendGroup[]> {
  // 首页推荐是每次启动后必经的入口，用它作为“启动时机”的近似触发点。
  // 设置关闭、未登录、当天已试过都会直接返回，不影响推荐本身。
  try {
    await claimDailyVip(ctx);
  } catch (error) {
    ctx.log.warn('概念版每日 VIP 领取失败', String(error));
  }

  const groups: RecommendGroup[] = [
    {
      title: '每日推荐',
      items: [{ id: 'recom', title: '每日推荐', description: '按你的口味每日更新' }],
    },
  ];
  if (readSetting(ctx, 'token') && readSetting(ctx, 'userid')) {
    const mine: Sheet[] = [
      { id: 'history', title: '最近收听', description: '最近播放的歌曲' },
    ];
    try {
      mine.push(...(await fetchUserPlaylists(ctx)));
    } catch (error) {
      ctx.log.warn('获取我的歌单失败', String(error));
    }
    groups.push({ title: '我的音乐', items: mine });
  }
  return groups;
}

/** 播放上报：写入酷狗「最近收听」。未登录或缺少字段时静默返回。 */
export async function reportPlay(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<void> {
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (!token || !userid) return;
  const extra = (params.track?.extra ?? {}) as AnyRecord;
  const mixsongid = toNumber(
    pick(extra, ['album_audio_id', 'mixsongid', 'audio_id']),
  );
  if (!mixsongid || mixsongid <= 0) return;
  try {
    await kgRequest(ctx, {
      // 概念版走 Lite 上传，和主列表（type=1）对应；落到标准版会进另一个桶。
      url: '/playhistory/youth/v1/upload_songs',
      method: 'POST',
      params: { plat: 3 },
      data: {
        songs: [
          {
            mxid: mixsongid,
            op: 1,
            ot: Math.floor(Date.now() / 1000),
            pc: 1,
          },
        ],
        token,
        userid,
        type: 1,
      },
    });
  } catch (error) {
    ctx.log.warn('播放历史上报失败', String(error));
  }
}

// ---------- 歌单推荐 ----------

const FALLBACK_TAGS = [
  '全部',
  '流行',
  '摇滚',
  '民谣',
  '电子',
  '说唱',
  '轻音乐',
  '古典',
  '影视',
  '二次元',
  '爵士',
  '乡村',
  '金属',
  'R&B',
];

function collectTags(node: any, out: Tag[], depth = 0): Tag[] {
  if (!node || depth > 4) return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) collectTags(node[i], out, depth + 1);
    return out;
  }
  if (typeof node === 'object') {
    const id = pick(node, ['tag_id', 'tagid', 'id']);
    const title = pick(node, ['tag_name', 'tagname', 'name', 'title']);
    if (id !== undefined && title !== undefined) {
      const idText = String(id);
      if (!out.some((tag) => tag.id === idText)) out.push({ id: idText, title: toText(title) });
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const value = node[keys[i]];
      if (value && typeof value === 'object') collectTags(value, out, depth + 1);
    }
  }
  return out;
}

export async function getRecommendSheetTags(
  ctx: PluginCtx,
): Promise<{ pinned: Tag[]; groups: { title: string; tags: Tag[] }[] }> {
  const groups: { title: string; tags: Tag[] }[] = [];
  try {
    const response = await kgRequest(ctx, {
      url: '/pubsongs/v1/get_tags_by_type',
      method: 'POST',
      data: { tag_type: 'collection', tag_id: 0, source: 3 },
    });
    const tags = collectTags(response?.data, []);
    if (tags.length > 0) groups.push({ title: '歌单分类', tags });
  } catch (error) {
    ctx.log.warn('获取歌单分类失败', String(error));
  }

  if (groups.length === 0) {
    groups.push({
      title: '热门分类',
      tags: FALLBACK_TAGS.map((title, index) => ({ id: String(index + 1), title })),
    });
  }
  return { pinned: [{ id: '0', title: '推荐' }], groups };
}

function collectSheets(node: any, out: Sheet[], depth = 0): Sheet[] {
  if (!node || depth > 5) return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) collectSheets(node[i], out, depth + 1);
    return out;
  }
  if (typeof node === 'object') {
    const id = pick(node, ['specialid', 'special_id', 'global_collection_id', 'globalCollectionId']);
    const title = pick(node, ['specialname', 'special_name', 'title', 'name']);
    if (id !== undefined && title !== undefined) {
      const idText = String(id);
      if (!out.some((sheet) => sheet.id === idText)) {
        out.push({
          id: idText,
          title: toText(title),
          cover: fixCover(pick(node, ['imgurl', 'img_9', 'cover', 'image'])),
          creator: toText(pick(node, ['nickname', 'creator'])) || undefined,
          trackCount: toNumber(pick(node, ['songcount', 'song_count', 'track_count'])),
          description: toText(pick(node, ['introduction', 'description'])) || undefined,
        });
      }
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const value = node[keys[i]];
      if (value && typeof value === 'object') collectSheets(value, out, depth + 1);
    }
  }
  return out;
}

async function requestRecommendSheets(
  ctx: PluginCtx,
  categoryId: number,
  page: number,
): Promise<Sheet[]> {
  const clienttime = Math.floor(Date.now() / 1000);
  const dev = getDevice();
  try {
    const response = await kgRequest(ctx, {
      url: '/v2/special_recommend',
      method: 'POST',
      router: 'specialrec.service.kugou.com',
      data: {
        appid: APPID,
        mid: dev.mid,
        clientver: CLIENTVER,
        platform: 'android',
        clienttime,
        userid: 0,
        module_id: 1,
        page,
        pagesize: PAGE_SIZE,
        key: signParamsKey(clienttime, APPID, CLIENTVER),
        special_recommend: {
          withtag: 1,
          withsong: 1,
          sort: 1,
          ugc: 1,
          is_selected: 0,
          withrecommend: 1,
          area_code: 1,
          categoryid: categoryId,
        },
        req_multi: 1,
        retrun_min: 5,
        return_special_falg: 1,
      },
    });
    return collectSheets(response?.data, []);
  } catch (error) {
    ctx.log.warn('推荐歌单获取失败', String(error));
    return [];
  }
}

export async function getRecommendSheetsByTag(
  ctx: PluginCtx,
  params: { tag: Tag; page: number },
): Promise<Page<Sheet>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  // 歌单分类接口返回的 tag_id 与推荐接口的 categoryid 并非同一套体系，
  // 按 tag 取不到时退回“推荐”分类，保证分类页有内容。
  const categoryId = toNumber(params.tag?.id) ?? 0;
  let sheets = await requestRecommendSheets(ctx, categoryId, page);
  if (sheets.length === 0 && categoryId !== 0) {
    sheets = await requestRecommendSheets(ctx, 0, page);
  }

  if (sheets.length === 0) {
    // 兜底：把排行榜当歌单展示，保证分类页不空白。
    const groups = await getTopLists(ctx);
    sheets = [];
    for (let i = 0; i < groups.length; i += 1) {
      const tops = groups[i].items;
      for (let j = 0; j < tops.length; j += 1) {
        const top = tops[j];
        sheets.push({
          id: top.id,
          title: top.title,
          cover: top.cover,
          description: top.description,
        });
      }
    }
  }

  return { items: sheets, hasMore: false };
}

// ---------- 歌单详情 ----------

export async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  const id = toText(params.sheet?.id);
  if (!id) return { items: [], hasMore: false };

  // 推荐位伪 id：与榜单/歌单共用 Sheet 语义，详情在插件内路由。
  if (id === 'recom') {
    return { items: await fetchDailyRecommend(ctx), hasMore: false };
  }
  if (id === 'history') {
    return { items: await fetchUserHistory(ctx), hasMore: false };
  }
  if (id.startsWith('pl:')) {
    return fetchCollectionTracks(ctx, id.slice(3), page);
  }

  if (id.startsWith('collection')) {
    return fetchCollectionTracks(ctx, id, page);
  }

  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/special/song', {
    params: { format: 'json', specialid: id, page, pagesize: PAGE_SIZE, total: 1 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : findTrackArray(data);
  return {
    items: mapTracks(list),
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
  };
}

// ---------- 歌手 / 专辑 ----------

export async function getArtistWorks(
  ctx: PluginCtx,
  params: { artist: Artist; page: number; type: 'music' | 'album' },
): Promise<Page<Track | Album>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  const singerId = toText(params.artist?.id);
  if (!singerId) return { items: [], hasMore: false };

  if (params.type === 'album') {
    const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/singer/album', {
      params: { format: 'json', singerid: singerId, page, pagesize: PAGE_SIZE, sort: 1 },
      headers: { 'User-Agent': WEB_UA },
    })).data;
    const data = response?.data ?? {};
    const list = Array.isArray(data.info) ? data.info : [];
    const items: Album[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const raw = list[i];
      const id = pick(raw, ['albumid', 'album_id']);
      if (id === undefined) continue;
      items.push({
        id: String(id),
        title: toText(pick(raw, ['albumname', 'album_name'])),
        artists: [toText(params.artist?.name)].filter(Boolean),
        cover: fixCover(pick(raw, ['imgurl', 'cover'])),
        publishDate: toText(pick(raw, ['publishtime', 'publish_time'])).slice(0, 10) || undefined,
        trackCount: toNumber(pick(raw, ['songcount', 'song_count'])),
      });
    }
    return {
      items,
      hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
    };
  }

  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/singer/song', {
    params: { format: 'json', singerid: singerId, page, pagesize: PAGE_SIZE, sort: 1 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : findTrackArray(data);
  return {
    items: mapTracks(list),
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
  };
}

export async function getAlbumInfo(
  ctx: PluginCtx,
  params: { album: Album; page: number },
): Promise<Page<Track>> {
  const page = Math.max(1, toNumber(params.page) || 1);
  const albumId = toText(params.album?.id);
  if (!albumId) return { items: [], hasMore: false };

  const response = (await ctx.http.get('http://mobilecdn.kugou.com/api/v3/album/song', {
    params: { format: 'json', albumid: albumId, page, pagesize: PAGE_SIZE, sid: -1 },
    headers: { 'User-Agent': WEB_UA },
  })).data;
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : findTrackArray(data);
  return {
    items: mapTracks(list),
    hasMore: data.total !== undefined ? hasMoreByTotal(data.total, page, PAGE_SIZE) : list.length >= PAGE_SIZE,
  };
}

// ---------- 歌曲详情 / 评论 ----------

export async function getMusicInfo(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  const extra = (params.track.extra ?? {}) as AnyRecord;
  const hash = toText(extra.hash || params.track.id).toLowerCase();
  if (!hash) return params.track;

  const info = await fetchSongInfo(ctx, hash);
  if (!info || !toText(info.hash || info.req_hash)) return params.track;

  let title = toText(info.songName || info.fileName);
  let artists = splitArtists(info.singerName);
  if (artists.length === 0 && title.includes(' - ')) {
    const pieces = title.split(' - ');
    artists = [pieces[0].trim()];
    title = pieces.slice(1).join(' - ').trim();
  }

  return {
    id: hash,
    title: title || params.track.title,
    artists: artists.length > 0 ? artists : params.track.artists,
    album: params.track.album,
    duration: toNumber(info.timeLength) ?? params.track.duration,
    cover: fixCover(info.album_img) || fixCover(info.imgUrl) || params.track.cover,
    extra: {
      ...extra,
      hash,
      album_id: toNumber(info.albumid ?? info.req_albumid) ?? toNumber(extra.album_id) ?? 0,
      album_audio_id:
        toNumber(info.album_audio_id ?? info.audio_id) ?? toNumber(extra.album_audio_id) ?? 0,
    },
  };
}

export async function getMusicComments(
  ctx: PluginCtx,
  params: { track: Track; page: number; sort: string },
): Promise<Page<Comment>> {
  const extra = (params.track.extra ?? {}) as AnyRecord;
  const hash = toText(extra.hash || params.track.id).toLowerCase();
  const page = Math.max(1, toNumber(params.page) || 1);
  if (!hash) return { items: [], hasMore: false };

  // 概念版评论接口：GET gateway/index.php，x-router 指向评论服务，key = MD5(appid+salt+clientver+clienttime)。
  const clienttime = Math.floor(Date.now() / 1000);
  const key = md5(`${COMMENT_APPID}${COMMENT_SALT}${COMMENT_CLIENTVER}${clienttime}`);
  const response = (await ctx.http.get('https://gateway.kugou.com/index.php', {
    params: {
      r: 'comments/getCommentWithLike',
      code: 'articulossong',
      extdata: hash,
      childrenname: toText(params.track.title),
      p: page,
      pagesize: PAGE_SIZE,
      kugouid: 0,
      ver: 6,
      clienttoken: readSetting(ctx, 'token'),
      appid: COMMENT_APPID,
      clientver: COMMENT_CLIENTVER,
      mid: '',
      clienttime,
      key,
      uuid: '-',
      dfid: '-',
    },
    headers: { 'x-router': COMMENT_ROUTER, 'User-Agent': WEB_UA },
    timeout: 20000,
  })).data;

  const body = response && typeof response === 'object' ? response : {};
  const list = Array.isArray(body.list) ? body.list : [];
  const items: Comment[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const like = raw?.like;
    items.push({
      id: toText(pick(raw, ['id', 'comment_id'])),
      user: toText(pick(raw, ['user_name', 'nickname', 'username'])),
      avatar: fixCover(pick(raw, ['user_pic', 'user_avatar', 'avatar'])),
      content: toText(pick(raw, ['content', 'comment'])),
      time: parseKgTime(pick(raw, ['addtime', 'time', 'create_time'])),
      likedCount:
        toNumber(pick(like, ['likenum', 'count', 'like']))
        ?? toNumber(pick(raw, ['like', 'liked_count', 'praise_num'])),
    });
  }
  const total = toNumber(body.count);
  return {
    items,
    hasMore: total !== undefined ? page * PAGE_SIZE < total : list.length >= PAGE_SIZE,
  };
}

// ---------- 导入 ----------

export async function importMusicSheet(
  ctx: PluginCtx,
  params: { url: string },
): Promise<Track[]> {
  const url = toText(params.url);
  const matched =
    url.match(/(?:specialid|special_id|special|plist|list)[=/](\d{4,})/i) ||
    url.match(/[?&](?:id|listid)=(\d{4,})/i) ||
    url.match(/(\d{6,})/);
  if (!matched) throw ctx.error('UNSUPPORTED', '暂不支持该歌单链接，请粘贴酷狗歌单分享链接');

  const sheetId = matched[1];
  const all: Track[] = [];
  let page = 1;
  let more = true;
  while (more && page <= 20) {
    const current = await getMusicSheetInfo(ctx, { sheet: { id: sheetId, title: '' }, page });
    all.push(...current.items);
    more = current.hasMore && current.items.length > 0;
    page += 1;
  }
  if (all.length === 0) throw ctx.error('NOT_FOUND', '歌单为空或链接已失效');
  return all;
}

export async function importMusicItem(
  ctx: PluginCtx,
  params: { url: string },
): Promise<Track | null> {
  const url = toText(params.url);
  const matched = url.match(/([0-9a-f]{32})/i);
  if (!matched) throw ctx.error('UNSUPPORTED', '暂不支持该歌曲链接，请粘贴包含 hash 的酷狗分享链接');

  const hash = matched[1].toLowerCase();
  // mobilecdn 的 song/detail 已返回 Access Deny，改用官方播放信息接口拿歌曲元数据。
  const info = await fetchSongInfo(ctx, hash);
  if (!info || !toText(info.hash || info.req_hash)) throw ctx.error('NOT_FOUND', '未找到该歌曲');

  let title = toText(info.songName || info.fileName);
  let artists = splitArtists(info.singerName);
  if (artists.length === 0 && title.includes(' - ')) {
    const pieces = title.split(' - ');
    artists = [pieces[0].trim()];
    title = pieces.slice(1).join(' - ').trim();
  }

  return {
    id: hash,
    title: title || hash,
    artists,
    album: toText(info.album_name || info.albumName) || undefined,
    duration: toNumber(info.timeLength),
    cover: fixCover(info.album_img) || fixCover(info.imgUrl),
    extra: {
      hash,
      album_id: toNumber(info.albumid ?? info.req_albumid) ?? 0,
      album_audio_id: toNumber(info.album_audio_id ?? info.audio_id) ?? 0,
    },
  };
}
