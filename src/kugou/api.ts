// 酷狗音乐接口层。
// 免签名接口（songsearch / mobilecdn / lyrics）优先，取链与评论走网关签名接口。
// 端点与签名算法对齐 KuGouMusicApi 与 MusicFree 酷狗插件的实测实现。

import type {
  Album,
  Artist,
  Comment,
  LoginResult,
  MediaSource,
  Page,
  PluginCtx,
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

const APPID = 1005;
const CLIENTVER = 20489;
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

let device: { dfid: string; mid: string } | null = null;

function getDevice(): { dfid: string; mid: string } {
  if (!device) {
    device = { dfid: randomString(24), mid: hexToDecimal(md5(randomString(32))) };
  }
  return device;
}

function readSetting(ctx: PluginCtx, key: string): string {
  let value = ctx.settings[key];
  // 登录凭证由宿主托管在 ctx.auth，优先从设置读取、缺失时回落到凭证。
  if ((value === undefined || value === null) && ctx.auth) {
    value = (ctx.auth as AnyRecord)[key];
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

  const url = `${options.baseURL || 'https://gateway.kugou.com'}${options.url}`;
  const httpOptions = {
    params: cleanParams(params),
    headers,
    timeout: options.timeout || 20000,
  };

  const response =
    options.method === 'POST'
      ? await ctx.http.postJson(url, options.data, httpOptions)
      : await ctx.http.getJson(url, httpOptions);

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
  if (Array.isArray(value)) return value.map((x) => toText(x).trim()).filter(Boolean);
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

  let title = toText(pick(raw, ['SongName', 'songname', 'song_name', 'FileName', 'filename']));
  let artists = splitArtists(pick(raw, ['SingerName', 'singername', 'authors', 'author_name', 'singer']));

  if (artists.length === 0 && title.includes(' - ')) {
    const pieces = title.split(' - ');
    if (pieces.length >= 2) {
      artists = [pieces[0].trim()];
      title = pieces.slice(1).join(' - ').trim();
    }
  }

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
    album: toText(pick(raw, ['AlbumName', 'album_name', 'albumname'])) || undefined,
    duration: toNumber(pick(raw, ['Duration', 'duration', 'timelen'])),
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
): Promise<Page<Track | Sheet | Artist | Album>> {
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
    default:
      return searchMusic(ctx, query, page);
  }
}

async function searchMusic(ctx: PluginCtx, query: string, page: number): Promise<Page<Track>> {
  const response = await ctx.http.getJson('https://songsearch.kugou.com/song_search_v2', {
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
  });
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
  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/search/singer', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize, showtype: 1 },
    headers: { 'User-Agent': WEB_UA },
  });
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
  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/search/album', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize },
    headers: { 'User-Agent': WEB_UA },
  });
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : [];
  const items: Album[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['albumid', 'album_id', 'id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      title: toText(pick(raw, ['albumname', 'album_name', 'title'])),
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
  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/search/special', {
    params: { format: 'json', keyword: query, page, pagesize: pageSize, showtype: 1 },
    headers: { 'User-Agent': WEB_UA },
  });
  const data = response?.data ?? {};
  const list = Array.isArray(data.info) ? data.info : [];
  const items: Sheet[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const id = pick(raw, ['specialid', 'special_id', 'global_collection_id']);
    if (id === undefined) continue;
    items.push({
      id: String(id),
      title: toText(pick(raw, ['specialname', 'special_name', 'title'])),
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
async function loginDeviceParams(ctx: PluginCtx): Promise<AnyRecord> {
  const dev = getDevice();
  let dfid = registeredDfid;
  if (!dfid) {
    try {
      dfid = await ensureDfid(ctx);
    } catch (error) {
      dfid = '';
    }
  }
  return {
    dfid: dfid || '-',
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
  const params = await loginDeviceParams(ctx);
  const body = JSON.stringify(dataMap);
  params.signature = signatureAndroid(params, body);
  const query = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const response = await ctx.http.postJson(`${url}?${query}`, dataMap, {
    headers: { ...loginHeaders(params), ...extraHeaders },
    timeout: 20000,
  });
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
    qrcode_txt: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&',
    srcappid: SRCAPPID,
  };
  params.signature = signatureWeb(params);
  const response = await ctx.http.getJson(`${LOGIN_BASE}/v2/qrcode`, {
    params,
    headers: { 'User-Agent': ANDROID_UA },
    timeout: 20000,
  });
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
  };
  query.signature = signatureWeb(query);
  const response = await ctx.http.getJson(`${LOGIN_BASE}/v2/get_userinfo_qrcode`, {
    params: query,
    headers: { 'User-Agent': ANDROID_UA },
    timeout: 20000,
  });
  const data = response?.data ?? {};
  const status = toNumber(data.status);
  if (status === 4) {
    return {
      ...credentialsResult({
        token: data.token,
        userid: data.userid,
        nickname: data.nickname,
        vip_type: data.vip_type,
        vip_token: data.vip_token,
      }),
      session,
    };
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
  const response = await postLogin(
    ctx,
    'https://loginserviceretry.kugou.com/v7/login_by_verifycode',
    {
      plat: 1,
      support_multi: 1,
      clienttime_ms: clienttime,
      mobile: masked,
      key: signParamsKey(clienttime),
      pk,
      params: encrypted,
      t3: LOGIN_T3,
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

function loginByToken(inputs: Record<string, string>): LoginResult {
  const token = (inputs?.token || '').trim();
  if (!token) throw ctx.error('INVALID_ARGS', '请输入 Token');
  const userid = (inputs?.userid || '').trim();
  return {
    status: 'confirmed',
    credentials: { token, userid },
    profile: { userId: userid },
  };
}

// ---- 自动续期 ----

const REFRESH_KEY = '90b8382a1bb4ccdcf063102053fd75b8';
const REFRESH_IV = 'f063102053fd75b8';

export async function loginRefresh(ctx: PluginCtx): Promise<LoginResult> {
  const token = readSetting(ctx, 'token');
  if (!token) throw ctx.error('AUTH_REQUIRED', '未登录');
  const userid = readSetting(ctx, 'userid') || '0';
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
  const dev = getDevice();
  let dfid = registeredDfid;
  if (!dfid) {
    try {
      dfid = await ensureDfid(ctx);
    } catch (error) {
      dfid = '';
    }
  }
  const response = await postLogin(ctx, 'http://login.user.kugou.com/v5/login_by_token', {
    dfid: dfid || '-',
    p3,
    plat: 1,
    t1: 0,
    t2: 0,
    t3: LOGIN_T3,
    pk,
    params,
    userid,
    clienttime_ms: dateNow,
  });
  if (toNumber(response.status) !== 1) return loginError(response);
  const credentials = extractCredentials(ctx, response, session);
  if (!credentials) return loginError(response);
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
      return loginByToken(inputs);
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

const RSA_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB
-----END PUBLIC KEY-----`;
const KEY_SALT = '57ae12eb6890223e355ccfcb74edf70d';
const TRACKER_HEADERS: Record<string, string> = {
  'User-Agent': ANDROID_UA,
  'x-router': 'trackercdn.kugou.com',
  'kg-rc': '1',
  'kg-thash': '5d816a0',
  'kg-rec': '1',
  'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
};

let registeredDfid = '';

function makeGuid(): string {
  const hex = randomString(32).toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 设备注册，拿合法 dfid。
 *
 * `/v5/url` 对未注册设备会返回 status 2（需要 SSA 验证），注册后免费曲目就能
 * 正常取到 320k/flac。AES 与 RSA 都通过 `ctx.crypto` 交给宿主完成。
 */
async function registerDevice(ctx: PluginCtx): Promise<string> {
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  const dev = getDevice();
  const guid = makeGuid();
  const key = randomString(6).toLowerCase();
  const hashKey = md5(key);
  const device = {
    availableRamSize: 4983533568,
    availableRomSize: 48114719,
    availableSDSize: 48114717,
    basebandVer: '',
    batteryLevel: 100,
    batteryStatus: 3,
    brand: 'Redmi',
    buildSerial: 'unknown',
    device: 'marble',
    imei: guid,
    imsi: '',
    manufacturer: 'Xiaomi',
    uuid: guid,
  };
  const body = ctx.crypto.aesEncrypt(
    JSON.stringify(device),
    hashKey.slice(0, 16),
    hashKey.slice(16),
    'aes-128-cbc',
  );
  const p = ctx.crypto.rsaEncryptHex(JSON.stringify({ aes: key, uid: userid, token }), RSA_PUBLIC_KEY_PEM);

  const params: AnyRecord = {
    dfid: '-',
    mid: dev.mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
    part: 1,
    platid: 1,
    p,
  };
  if (token) params.token = token;
  if (userid) params.userid = userid;
  params.signature = signatureAndroid(params, body);

  const query = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const raw = await ctx.http.postBytes(
    `https://userservice.kugou.com/risk/v3/r_register_dev?${query}`,
    body,
    {
      headers: {
        'User-Agent': ANDROID_UA,
        'Content-Type': 'application/json',
        'kg-rc': '1',
      },
      timeout: 20000,
    },
  );
  let data: AnyRecord | null = null;
  try {
    data = JSON.parse(base64DecodeUtf8(raw));
  } catch (error) {
    // 风控有时返回 AES 密文，用本次会话密钥解密后再解析。
    data = JSON.parse(ctx.crypto.aesDecrypt(raw, hashKey.slice(0, 16), hashKey.slice(16), 'aes-128-cbc'));
  }
  return toText(data?.data?.dfid);
}

async function ensureDfid(ctx: PluginCtx): Promise<string> {
  if (registeredDfid) return registeredDfid;
  const cached = ctx.cache.get('kg:dfid');
  if (typeof cached === 'string' && cached) {
    registeredDfid = cached;
    return cached;
  }
  const dfid = await registerDevice(ctx);
  if (dfid) {
    registeredDfid = dfid;
    ctx.cache.set('kg:dfid', dfid, 7 * 24 * 60 * 60 * 1000);
  }
  return dfid;
}

/** 把宿主音质偏好映射到酷狗 /v5/url 的 quality 与对应 hash。 */
function pickV5Quality(extra: AnyRecord, quality: string): { quality: number | string; hash: string } {
  const file = toText(extra.hash).toLowerCase();
  const hq = toText(extra.hq_hash).toLowerCase();
  const sq = toText(extra.sq_hash).toLowerCase();
  const res = toText(extra.res_hash).toLowerCase();
  if ((quality === 'flac24bit' || quality === 'hires') && res) return { quality: 'flac', hash: res };
  if (quality === 'flac' && sq) return { quality: 'flac', hash: sq };
  if ((quality === '320k' || quality === 'high') && hq) return { quality: 320, hash: hq };
  return { quality: 128, hash: file };
}

/** `/v6/priv_url` 的 tracker key 固定盐（与官方客户端一致）。 */
const PRIV_KEY_SALT = '185672dd44712f60bb1736df5a377e82';

/** 按请求音质的 bitRate 上限过滤，避免返回超过用户选择的高音质。 */
function privBitrateCap(quality: string): number {
  if (quality === '128k') return 128;
  if (quality === '320k' || quality === 'high') return 320;
  return Number.POSITIVE_INFINITY;
}

/**
 * 会员取链：`/v6/priv_url` 会校验当前登录账号的会员权益（`vip` + `viptoken`），
 * 付费/会员曲目以及蝰蛇音质只有走这里才能拿到；非会员仍会返回其可听的 128k。
 */
async function fetchPrivUrl(
  ctx: PluginCtx,
  extra: AnyRecord,
  quality: string,
): Promise<MediaSource | null> {
  const hash = toText(extra.hash).toLowerCase();
  if (!hash) return null;
  const token = readSetting(ctx, 'token');
  const vipToken = readSetting(ctx, 'vip_token');
  const vipType = toNumber(readSetting(ctx, 'vip_type')) ?? 0;
  const userid = readSetting(ctx, 'userid');
  const dev = getDevice();
  const clienttimeMs = Date.now();
  try {
    const response = await kgRequest(ctx, {
      url: '/v6/priv_url',
      method: 'POST',
      router: 'tracker.kugou.com',
      data: {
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
          album_audio_id: toNumber(extra.album_audio_id) ?? 0,
          collect_list_id: '3',
          collect_time: clienttimeMs,
          hash,
          id: 0,
          page_id: 1,
          type: 'audio',
        },
        token,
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
      },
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
  let best: AnyRecord | null = null;
  let bestOverCap: AnyRecord | null = null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (!toText(item.url)) continue;
    const bitrate = toNumber(item.bitRate) ?? 0;
    if (bitrate <= cap) {
      if (!best || bitrate > (toNumber(best.bitRate) ?? 0)) best = item;
    } else if (!bestOverCap || bitrate < (toNumber(bestOverCap.bitRate) ?? 0)) {
      bestOverCap = item;
    }
  }
  const hit = best || bestOverCap;
  const url = toText(hit?.url ?? response?.url);
  if (!url) return null;
  return {
    url: url.startsWith('http://') ? `https://${url.slice(7)}` : url,
    quality: qualityTokenFromSongInfo((hit ?? response) as AnyRecord),
    headers: { 'User-Agent': ANDROID_UA, Referer: 'https://www.kugou.com/' },
  };
}

/**
 * 网关 `/v5/url` 取链：带设备 dfid + 可选 token，支持 320k/flac。
 * 失败（未注册、付费、试听）返回 null，由调用方回退到 128k 接口。
 */
async function fetchV5Url(ctx: PluginCtx, extra: AnyRecord, quality: string): Promise<MediaSource | null> {
  try {
    const picked = pickV5Quality(extra, quality);
    if (!picked.hash) return null;
    const dfid = await ensureDfid(ctx);
    if (!dfid) return null;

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
      page_id: 151369488,
      quality: picked.quality,
      album_audio_id: toNumber(extra.album_audio_id) ?? 0,
      behavior: 'play',
      pid: 2,
      cmd: 26,
      pidversion: 3001,
      IsFreePart: 0,
      ppage_id: '463467626,350369493,788954147',
      cdnBackup: 1,
      module: '',
    };
    if (token) params.token = token;
    if (userid) params.userid = userid;
    params.key = md5(`${picked.hash}${KEY_SALT}${APPID}${dev.mid}${userid || ''}`);
    params.signature = signatureAndroid(params, '');

    const query = Object.keys(params)
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    const response = await ctx.http.getJson(`https://gateway.kugou.com/v5/url?${query}`, {
      headers: Object.assign({}, TRACKER_HEADERS, {
        dfid,
        mid: dev.mid,
        clienttime: String(clienttime),
      }),
      timeout: 20000,
    });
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
    const response = await ctx.http.getJson('https://m.kugou.com/app/i/getSongInfo.php', {
      params: {
        cmd: 'playInfo',
        hash: hash.toLowerCase(),
        ...(token ? { token } : {}),
        ...(userid ? { userid } : {}),
      },
      headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
      timeout: 20000,
    });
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

  if (quality === 'flac' || quality === 'flac24bit' || quality === 'hires') {
    push(res);
    push(sq);
    push(hq);
  } else if (quality === '320k' || quality === 'high') {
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
  const requested = toText(params.quality);
  // 先走会员通道 /v6/priv_url：带 vip + viptoken，会员歌曲与高音质只能在这里拿到。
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

export async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string | { lyric: string; translation?: string }> {
  const extra = (params.track.extra ?? {}) as AnyRecord;
  const hash = toText(extra.hash || params.track.id).toLowerCase();
  const keyword = `${params.track.title} - ${(params.track.artists || []).join(',')}`;
  const duration = Math.round((params.track.duration ?? 0) * 1000);

  const searchResponse = await ctx.http.getJson('https://lyrics.kugou.com/search', {
    params: {
      ver: 1,
      man: 'yes',
      client: 'pc',
      hash,
      keyword,
      duration,
      fmt: 'lrc',
      charset: 'utf8',
    },
    headers: { 'User-Agent': WEB_UA, Referer: 'https://www.kugou.com/' },
  });

  const candidates = Array.isArray(searchResponse?.candidates) ? searchResponse.candidates : [];
  if (candidates.length === 0) return '';
  const candidate = candidates[0];

  const downloadResponse = await ctx.http.getJson('https://lyrics.kugou.com/download', {
    params: {
      ver: 1,
      client: 'pc',
      id: candidate.id,
      accesskey: candidate.accesskey,
      fmt: 'lrc',
      charset: 'utf8',
    },
    headers: { 'User-Agent': WEB_UA },
  });

  if (typeof downloadResponse?.content !== 'string' || !downloadResponse.content) return '';
  return base64DecodeUtf8(downloadResponse.content);
}

// ---------- 榜单 ----------

export async function getTopLists(ctx: PluginCtx): Promise<TopListGroup[]> {
  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/rank/list', {
    params: { version: 9108, plat: 0, page: 1, pagesize: 100 },
    headers: { 'User-Agent': WEB_UA },
  });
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
  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/rank/song', {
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
  });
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

/** 最近收听（需要登录）。 */
async function fetchUserHistory(ctx: PluginCtx): Promise<Track[]> {
  const token = readSetting(ctx, 'token');
  const userid = readSetting(ctx, 'userid');
  if (!token || !userid) throw ctx.error('AUTH_REQUIRED', '登录后查看最近收听');
  const response = await kgRequest(ctx, {
    url: '/playhistory/v1/get_songs',
    method: 'POST',
    data: { token, userid, source_classify: 'app', to_subdivide_sr: 1 },
  });
  return mapTracks(findTrackArray(response));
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

export async function getRecommend(ctx: PluginCtx): Promise<Sheet[]> {
  const items: Sheet[] = [
    { id: 'recom', title: '每日推荐', description: '按你的口味每日更新' },
  ];
  if (readSetting(ctx, 'token') && readSetting(ctx, 'userid')) {
    items.push({ id: 'history', title: '最近收听', description: '最近播放的歌曲' });
    try {
      const playlists = await fetchUserPlaylists(ctx);
      items.push(...playlists);
    } catch (error) {
      ctx.log.warn('获取我的歌单失败', String(error));
    }
  }
  return items;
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
      url: '/playhistory/v1/upload_songs',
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

  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/special/song', {
    params: { format: 'json', specialid: id, page, pagesize: PAGE_SIZE, total: 1 },
    headers: { 'User-Agent': WEB_UA },
  });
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
    const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/singer/album', {
      params: { format: 'json', singerid: singerId, page, pagesize: PAGE_SIZE, sort: 1 },
      headers: { 'User-Agent': WEB_UA },
    });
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

  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/singer/song', {
    params: { format: 'json', singerid: singerId, page, pagesize: PAGE_SIZE, sort: 1 },
    headers: { 'User-Agent': WEB_UA },
  });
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

  const response = await ctx.http.getJson('http://mobilecdn.kugou.com/api/v3/album/song', {
    params: { format: 'json', albumid: albumId, page, pagesize: PAGE_SIZE, sid: -1 },
    headers: { 'User-Agent': WEB_UA },
  });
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
  const response = await ctx.http.getJson('https://gateway.kugou.com/index.php', {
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
  });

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
