// Pomelo 插件格式 v1 类型定义。
// 规范来源：docs/plugin-format.md

export type Track = {
  id: string;
  title: string;
  artists: string[];
  album?: string;
  /** 单位：秒 */
  duration?: number;
  cover?: string;
  /** 音源 key；缺省 = 主源；多源插件必须逐曲目填写 */
  source?: string;
  extra?: Record<string, unknown>;
};

export type Sheet = {
  id: string;
  title: string;
  cover?: string;
  creator?: string;
  trackCount?: number;
  description?: string;
};

export type Artist = {
  id: string;
  name: string;
  avatar?: string;
  description?: string;
};

export type Album = {
  id: string;
  title: string;
  artists: string[];
  cover?: string;
  publishDate?: string;
  trackCount?: number;
};

export type Tag = { id: string; title: string };
export type TopList = {
  id: string;
  title: string;
  cover?: string;
  description?: string;
};
/** 榜单分组；`getTopLists` 也可直接返回扁平 `TopList[]`。 */
export type TopListGroup = { title: string; items: TopList[] };
/** 推荐位分组；`getRecommend` 也可直接返回扁平 `Sheet[]`。 */
export type RecommendGroup = { title: string; items: Sheet[] };
export type Comment = {
  id: string;
  user: string;
  avatar?: string;
  content: string;
  /** Unix 秒 */
  time?: number;
  likedCount?: number;
};

export type Page<T> = { items: T[]; hasMore: boolean };

export type MediaSource = {
  url: string;
  headers?: Record<string, string>;
  quality?: string;
};

/**
 * `getLyric` 的返回结构。
 *
 * - `lyric`：行级 LRC，必填（兜底）。
 * - `translation`：翻译 LRC，可选。
 * - `romanization`：音译/罗马音 LRC，可选。
 * - `wordByWord`：逐字歌词，**原样透传平台原始明文**，可选。
 *   可以是增强 LRC / 酷狗 KRC / 网易云 YRC 任意一种，宿主按内容自动识别
 *   （见 docs/plugin-format.md §6.4）。插件只负责解密，**不要转格式**——
 *   转换有损，第一版就把 KRC 的字时长丢了。
 *   宿主解析失败会静默退回行级 `lyric`，所以格式错误不会导致无歌词。
 */
export type PluginLyric = {
  lyric: string;
  translation?: string;
  romanization?: string;
  wordByWord?: string;
  /**
   * 逐字歌词的**兼容副本**：增强 LRC 格式，供尚不认识平台原始格式的
   * 老宿主使用。新宿主优先读 `wordByWord`，不会用到这个字段。
   *
   * 只在「插件能更新、App 不一定更新」时才需要提供。两种格式都给时
   * 宿主按 `wordByWord` 优先。
   */
  wordByWordLrc?: string;
};

/**
 * 歌词候选：`search({ type: 'lyric' })` 返回的条目。
 *
 * 用户在「选择歌词」弹窗里看到的就是这个列表。宿主只读下面列出的字段，
 * 其余一律放进 `extra` 原样回传给 `getLyric({ candidate })`——插件私域
 * 数据（如酷狗的 accesskey）不该被宿主解读。
 *
 * `id` 必须稳定：同一个候选在两次搜索之间 `extra` 可能变化（酷狗的
 * accesskey 会轮换），所以宿主按 `id` 记住用户的选择，不按整个候选对象。
 */
export type LyricCandidate = {
  /** 候选标识，宿主用它记住用户选了哪一版。 */
  id: string;
  /** 候选自己的歌名；缺省用曲目的歌名。 */
  title?: string;
  /** 候选的歌手；缺省用曲目的歌手。 */
  artists?: string[];
  /** 时长（秒）。与曲目时长差过大时宿主会提示「可能不同步」。 */
  duration?: number;
  /** 推荐分 0-100，宿主按 20 分一星换算成 0~5 星。 */
  score?: number;
  /**
   * 插件自报的标签，宿主原样展示。
   *
   * 约定值：`逐字` / `翻译` / `音译` / `官方推荐`。不认识的标签也会显示，
   * 所以插件可以按自己的语汇补充。
   */
  tags?: string[];
  /** 插件私域数据，宿主不解读，调用 `getLyric({ candidate })` 时原样回传。 */
  extra?: Record<string, unknown>;
};

export type Source = {
  key: string;
  name: string;
  qualities: string[];
  /** 缺省 private */
  idSpace?: 'shared' | 'private';
};

export type Setting =
  | {
      key: string;
      type: 'string';
      label: string;
      default?: string;
      required?: boolean;
      description?: string;
    }
  | {
      key: string;
      type: 'secret';
      label: string;
      default?: string;
      required?: boolean;
      description?: string;
    }
  | {
      key: string;
      type: 'number';
      label: string;
      default?: number;
      min?: number;
      max?: number;
      description?: string;
    }
  | {
      key: string;
      type: 'boolean';
      label: string;
      default?: boolean;
      description?: string;
    }
  | {
      key: string;
      type: 'select';
      label: string;
      options: string[];
      default?: string;
      description?: string;
    };

/**
 * 搜索类型。
 *
 * `lyric` 不是「搜歌」，而是**按歌名+歌手搜歌词版本**：返回
 * [LyricCandidate][]，供「选择歌词」弹窗使用。查询串约定为
 * `歌手 - 歌名`（与 `getLyric` 的自动匹配一致），插件自行决定怎么用。
 */
export type SearchType = 'music' | 'sheet' | 'artist' | 'album' | 'lyric';

// ---------- 登录能力（可选） ----------

export type LoginField = {
  key: string;
  label: string;
  type?: 'string' | 'secret' | 'number' | 'tel';
  placeholder?: string;
  required?: boolean;
};

export type LoginAction = { id: string; label: string; cooldownSec?: number };

export type LoginMethod = {
  id: string;
  type: 'qr' | 'form' | 'oauth';
  label: string;
  description?: string;
  fields?: LoginField[];
  actions?: LoginAction[];
  authorizeUrl?: string;
  pollIntervalMs?: number;
};

export type LoginProfile = {
  nickname?: string;
  avatar?: string;
  userId?: string;
  vip?: boolean;
};

export type LoginResult = {
  status:
    | 'waiting'
    | 'scanned'
    | 'need_input'
    | 'need_action'
    | 'confirmed'
    | 'expired'
    | 'error';
  session?: string;
  message?: string;
  image?: string;
  url?: string;
  fields?: LoginField[];
  actions?: LoginAction[];
  profile?: LoginProfile;
  credentials?: Record<string, unknown>;
  errorCode?: string;
};


/** 权限：插件向宿主索要的资源。 */
export type PluginPermission = 'network' | 'cache' | 'storage' | 'auth';

/** 能力：插件向宿主提供的功能分组。 */
export type PluginCapability =
  | 'search'
  | 'playback'
  | 'lyric'
  | 'trackInfo'
  | 'comment'
  | 'toplist'
  | 'sheet'
  | 'recommend'
  | 'artist'
  | 'album'
  | 'import'
  | 'login'
  | 'report';

export type PluginConfig = {
  name: string;
  version: string;
  apiVersion: '2.0.0';
  minHostVersion?: string;
  author?: string;
  description?: string;
  homepage?: string;
  icon?: string;
  update?: { url: string; changelogUrl?: string; log?: string };
  /** 向宿主索要的资源；未声明的资源被调用时宿主只告警。 */
  permissions?: PluginPermission[];
  /** 向宿主提供的功能分组；身份由 name + author 决定，无需再声明 id。 */
  capabilities: PluginCapability[];
  searchTypes?: SearchType[];
  defaultSearchType?: SearchType;
  sources: Source[];
  settings?: Setting[];
  /** 登录方式声明；实现对应方法后宿主自动提供登录入口。 */
  login?: { description?: string; methods: LoginMethod[] };
  search?: (ctx: PluginCtx, params: { query: string; page: number; type: SearchType }) => Promise<Page<Track | Sheet | Artist | Album | LyricCandidate>>;
  getMediaSource?: (
    ctx: PluginCtx,
    params: { track: Track; quality: string },
  ) => Promise<MediaSource | null>;
  /**
   * 歌词；返回结构见 [PluginLyric]。
   *
   * 不传 `candidate` 时按曲目自动匹配（默认路径）；传了则取该候选，
   * 此时 `track` 仍会给出，供插件读取时长/歌名等辅助信息。
   */
  getLyric?: (
    ctx: PluginCtx,
    params: { track: Track; candidate?: LyricCandidate },
  ) => Promise<string | PluginLyric>;
  getMusicInfo?: (ctx: PluginCtx, params: { track: Track }) => Promise<Track>;
  getMusicComments?: (
    ctx: PluginCtx,
    params: { track: Track; page: number; sort: string },
  ) => Promise<Page<Comment>>;
  getTopLists?: (
    ctx: PluginCtx,
    params: Record<string, never>,
  ) => Promise<TopList[] | TopListGroup[]>;
  /** 首页推荐位（可选）；可按组返回，每一项按歌单语义展示，详情复用 getMusicSheetInfo。 */
  getRecommend?: (
    ctx: PluginCtx,
    params: Record<string, never>,
  ) => Promise<Sheet[] | RecommendGroup[]>;
  /** 播放上报（可选）；宿主在曲目真正出声时调用一次，失败应静默。 */
  reportPlay?: (ctx: PluginCtx, params: { track: Track }) => Promise<void>;
  getTopListDetail?: (
    ctx: PluginCtx,
    params: { topList: TopList; page: number },
  ) => Promise<Page<Track>>;
  getRecommendSheetTags?: (
    ctx: PluginCtx,
    params: Record<string, never>,
  ) => Promise<{ pinned: Tag[]; groups: { title: string; tags: Tag[] }[] }>;
  getRecommendSheetsByTag?: (
    ctx: PluginCtx,
    params: { tag: Tag; page: number },
  ) => Promise<Page<Sheet>>;
  getMusicSheetInfo?: (
    ctx: PluginCtx,
    params: { sheet: Sheet; page: number },
  ) => Promise<Page<Track>>;
  getArtistWorks?: (
    ctx: PluginCtx,
    params: { artist: Artist; page: number; type: 'music' | 'album' },
  ) => Promise<Page<Track | Album>>;
  getAlbumInfo?: (
    ctx: PluginCtx,
    params: { album: Album; page: number },
  ) => Promise<Page<Track>>;
  importMusicSheet?: (ctx: PluginCtx, params: { url: string }) => Promise<Track[]>;
  importMusicItem?: (ctx: PluginCtx, params: { url: string }) => Promise<Track | null>;
  // ---- 可选登录能力 ----
  loginStart?: (ctx: PluginCtx, params: { method: string; inputs?: Record<string, string> }) => Promise<LoginResult>;
  loginAction?: (ctx: PluginCtx, params: { session: string; action: string; inputs?: Record<string, string> }) => Promise<LoginResult>;
  loginPoll?: (ctx: PluginCtx, params: { session: string }) => Promise<LoginResult>;
  loginLogout?: (ctx: PluginCtx, params: Record<string, never>) => Promise<Record<string, never>>;
  loginRefresh?: (ctx: PluginCtx, params: Record<string, never>) => Promise<LoginResult>;
};

export type HttpOptions = {
  params?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  timeout?: number;
  /** 决定 `data` 的形态：json（默认）/ text / base64（二进制以 base64 返回）。 */
  responseType?: 'json' | 'text' | 'base64';
  /** 请求体；对象默认序列化为 JSON。 */
  body?: unknown;
  /** 为 true 时把对象 body 编码为 x-www-form-urlencoded。 */
  form?: boolean;
  /** 默认 follow；manual 时 3xx 原样返回，不自动跟随。 */
  redirect?: 'follow' | 'manual';
};

/** 响应头：只有 `set-cookie` 是字符串数组，其余同名头以逗号合并。 */
export type HttpResponseHeaders = Record<string, string | string[]>;

export type HttpResponse<T = any> = {
  status: number;
  headers: HttpResponseHeaders;
  data: T;
};

export type PluginCtx = {
  settings: Record<string, unknown>;
  /** 宿主托管的登录凭证；未登录为 null。 */
  auth: Record<string, unknown> | null;
  host: { version: string; platform: string };
  sourceKey?: string;
  http: {
    get<T = any>(url: string, opts?: HttpOptions): Promise<HttpResponse<T>>;
    post<T = any>(url: string, body?: unknown, opts?: HttpOptions): Promise<HttpResponse<T>>;
    request<T = any>(method: string, url: string, opts?: HttpOptions): Promise<HttpResponse<T>>;
  };
  cache: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown, ttlMs?: number): void;
    getOrSet<T = unknown>(key: string, ttlMs: number, factory: () => Promise<T>): Promise<T>;
    remove(key: string): void;
    clear(): void;
  };
  /**
   * 持久化键值存储：按插件隔离、跨重启保留。
   * 与 `cache` 不同，写入会落盘；value 必须 JSON 可序列化。
   */
  storage: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    remove(key: string): boolean;
    keys(): string[];
    clear(): void;
  };
  /** 宿主侧加密能力（同步调用宿主桥，不在插件里实现算法）。 */
  crypto: {
    md5(text: string): string;
    sha1(text: string): string;
    aesEncrypt(text: string, key: string, iv: string, mode?: string): string;
    aesDecrypt(dataB64: string, key: string, iv: string, mode?: string): string;
    rsaEncrypt(text: string, pem: string): string;
    rsaEncryptHex(text: string, pem: string): string;
    /** base64 → 字节数组。处理二进制格式（如加密的歌词文件）时用。 */
    b64ToBytes(dataB64: string): number[];
    /** 字节数组 → base64。 */
    bytesToB64(bytes: number[] | Uint8Array): string;
  };
  /**
   * 压缩/解压。入参与返回值都是 base64 字符串。
   *
   * 用于解密「异或 + zlib」这类二进制格式——例如酷狗 KRC 歌词。
   * 宿主用原生 zlib 实现，不受 QuickJS 性能限制。
   */
  zlib: {
    /** 解压 base64 数据，自动识别 gzip 与 zlib 头。 */
    inflate(dataB64: string): string;
    /** 压缩 base64 数据。 */
    deflate(dataB64: string): string;
    /** base64 → UTF-8 文本。 */
    b64ToUtf8(dataB64: string): string;
    /** UTF-8 文本 → base64。 */
    utf8ToB64(text: string): string;
  };
  log: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
  error(code: string, message: string, opts?: { retryable?: boolean }): Error;
};

declare global {
  const pm: {
    definePlugin(config: PluginConfig): void;
    version?: string;
  };
}

export {};
