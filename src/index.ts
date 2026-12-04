import type {
  Album,
  Artist,
  Comment,
  MediaSource,
  Page,
  PluginCtx,
  SearchType,
  Sheet,
  Tag,
  TopList,
  Track,
} from './types';

/**
 * 示例音源插件：只演示最小可用链路（搜索 / 取链 / 歌词）。
 * 按 docs/plugin-format.md 实现，其余能力方法可按需补上。
 */

const BASE = 'https://api.example.com';

function base(ctx: PluginCtx): string {
  const raw = ctx.settings['baseUrl'];
  return typeof raw === 'string' && raw ? raw.replace(/\/+$/, '') : BASE;
}

function toTrack(raw: any): Track {
  return {
    id: String(raw.id),
    title: String(raw.title ?? ''),
    artists: Array.isArray(raw.artists) ? raw.artists.map(String) : [],
    album: raw.album ? String(raw.album) : undefined,
    duration: typeof raw.duration === 'number' ? raw.duration : undefined,
    cover: raw.cover ? String(raw.cover) : undefined,
    source: raw.source ? String(raw.source) : undefined,
    extra: raw.extra ?? undefined,
  };
}

async function search(
  ctx: PluginCtx,
  params: { query: string; page: number; type: SearchType },
): Promise<Page<Track | Sheet | Artist | Album>> {
  const data = (await ctx.http.get(`${base(ctx)}/search`, {
    params: { q: params.query, page: params.page, type: params.type },
  })).data;
  const list = Array.isArray(data?.items) ? data.items : [];
  const items = params.type === 'music'
    ? list.map(toTrack)
    : list.map((it: any) => it as Track | Sheet | Artist | Album);
  return { items, hasMore: data?.hasMore === true };
}

async function getMediaSource(
  ctx: PluginCtx,
  params: { track: Track; quality: string },
): Promise<MediaSource | null> {
  const data = (await ctx.http.get(`${base(ctx)}/url`, {
    params: { id: params.track.id, quality: params.quality },
  })).data;
  if (!data || typeof data.url !== 'string' || !data.url) return null;
  return {
    url: data.url,
    headers: data.headers ?? undefined,
    quality: typeof data.quality === 'string' ? data.quality : params.quality,
  };
}

async function getLyric(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<string | { lyric: string; translation?: string }> {
  const data = (await ctx.http.get(`${base(ctx)}/lyric`, {
    params: { id: params.track.id },
  })).data;
  const lyric = typeof data?.lyric === 'string' ? data.lyric : '';
  const translation = typeof data?.translation === 'string' ? data.translation : '';
  if (!lyric) return '';
  return translation ? { lyric, translation } : lyric;
}

async function getTopLists(ctx: PluginCtx): Promise<TopList[]> {
  const data = (await ctx.http.get(`${base(ctx)}/toplists`)).data;
  return Array.isArray(data?.items) ? data.items : [];
}

async function getTopListDetail(
  ctx: PluginCtx,
  params: { topList: TopList; page: number },
): Promise<Page<Track>> {
  const data = (await ctx.http.get(`${base(ctx)}/toplist`, {
    params: { id: params.topList.id, page: params.page },
  })).data;
  return {
    items: (Array.isArray(data?.items) ? data.items : []).map(toTrack),
    hasMore: data?.hasMore === true,
  };
}

async function getRecommendSheetTags(
  ctx: PluginCtx,
): Promise<{ pinned: Tag[]; groups: { title: string; tags: Tag[] }[] }> {
  const data = (await ctx.http.get(`${base(ctx)}/sheet-tags`)).data;
  return {
    pinned: Array.isArray(data?.pinned) ? data.pinned : [],
    groups: Array.isArray(data?.groups) ? data.groups : [],
  };
}

async function getRecommendSheetsByTag(
  ctx: PluginCtx,
  params: { tag: Tag; page: number },
): Promise<Page<Sheet>> {
  const data = (await ctx.http.get(`${base(ctx)}/sheets`, {
    params: { tag: params.tag.id, page: params.page },
  })).data;
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    hasMore: data?.hasMore === true,
  };
}

async function getMusicSheetInfo(
  ctx: PluginCtx,
  params: { sheet: Sheet; page: number },
): Promise<Page<Track>> {
  const data = (await ctx.http.get(`${base(ctx)}/sheet`, {
    params: { id: params.sheet.id, page: params.page },
  })).data;
  return {
    items: (Array.isArray(data?.items) ? data.items : []).map(toTrack),
    hasMore: data?.hasMore === true,
  };
}

async function getArtistWorks(
  ctx: PluginCtx,
  params: { artist: Artist; page: number; type: 'music' | 'album' },
): Promise<Page<Track | Album>> {
  const data = (await ctx.http.get(`${base(ctx)}/artist`, {
    params: { id: params.artist.id, page: params.page, type: params.type },
  })).data;
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    hasMore: data?.hasMore === true,
  };
}

async function getAlbumInfo(
  ctx: PluginCtx,
  params: { album: Album; page: number },
): Promise<Page<Track>> {
  const data = (await ctx.http.get(`${base(ctx)}/album`, {
    params: { id: params.album.id, page: params.page },
  })).data;
  return {
    items: (Array.isArray(data?.items) ? data.items : []).map(toTrack),
    hasMore: data?.hasMore === true,
  };
}

async function getMusicInfo(
  ctx: PluginCtx,
  params: { track: Track },
): Promise<Track> {
  const data = (await ctx.http.get(`${base(ctx)}/track`, {
    params: { id: params.track.id },
  })).data;
  return toTrack(data ?? params.track);
}

async function getMusicComments(
  ctx: PluginCtx,
  params: { track: Track; page: number; sort: string },
): Promise<Page<Comment>> {
  const data = (await ctx.http.get(`${base(ctx)}/comments`, {
    params: { id: params.track.id, page: params.page, sort: params.sort },
  })).data;
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    hasMore: data?.hasMore === true,
  };
}

async function importMusicSheet(
  ctx: PluginCtx,
  params: { url: string },
): Promise<Track[]> {
  const data = (await ctx.http.post(`${base(ctx)}/import/sheet`, {
    url: params.url,
  })).data;
  return (Array.isArray(data?.items) ? data.items : []).map(toTrack);
}

async function importMusicItem(
  ctx: PluginCtx,
  params: { url: string },
): Promise<Track | null> {
  const data = (await ctx.http.post(`${base(ctx)}/import/item`, {
    url: params.url,
  })).data;
  const raw = data?.item;
  return raw ? toTrack(raw) : null;
}

pm.definePlugin({
  id: 'pm.source.demo',
  name: '示例音源',
  version: '1.0.0',
  apiVersion: 1,
  author: 'pomelo',
  description: 'Pomelo 插件模板：搜索、取链、歌词与常用浏览能力',
  homepage: 'https://example.com',
  update: {
    // 发布后用 GitHub raw 地址替换 <owner>/<repo>，并同步 update.log。
    url: 'https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/dist/plugin.js',
    log: 'v1.0.0：首个版本。',
  },
  capabilities: [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'getMusicComments',
    'getTopLists',
    'getTopListDetail',
    'getRecommendSheetTags',
    'getRecommendSheetsByTag',
    'getMusicSheetInfo',
    'getArtistWorks',
    'getAlbumInfo',
    'importMusicSheet',
    'importMusicItem',
  ],
  searchTypes: ['music', 'sheet', 'artist', 'album'],
  defaultSearchType: 'music',
  sources: [
    {
      key: 'demo',
      name: '示例音源',
      qualities: ['128k', '320k', 'flac'],
      idSpace: 'shared',
    },
  ],
  settings: [
    {
      key: 'baseUrl',
      type: 'string',
      label: '接口地址',
      default: BASE,
      description: '上游 API 根地址',
    },
    {
      key: 'token',
      type: 'secret',
      label: 'Token',
      required: false,
      description: '部分接口需要登录凭证',
    },
    {
      key: 'region',
      type: 'select',
      label: '区域',
      options: ['cn', 'us'],
      default: 'cn',
    },
  ],
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getMusicComments,
  getTopLists,
  getTopListDetail,
  getRecommendSheetTags,
  getRecommendSheetsByTag,
  getMusicSheetInfo,
  getArtistWorks,
  getAlbumInfo,
  importMusicSheet,
  importMusicItem,
});
