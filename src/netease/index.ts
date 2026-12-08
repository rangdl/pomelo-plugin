// 网易云音乐插件（PM v1，apiVersion 2.0.0）。
// 规范：docs/plugin-format.md。产物为单文件 dist/netease.js。
// 实施依据：docs/platforms/netease.md。

import {
  getAlbumInfo,
  getLyric,
  getMediaSource,
  getMusicInfo,
  getMusicSheetInfo,
  getRecommend,
  getRecommendSheetTags,
  getRecommendSheetsByTag,
  getTopListDetail,
  getTopLists,
  loginLogout,
  loginPoll,
  loginRefresh,
  loginStart,
  search,
} from './api';

pm.definePlugin({
  name: '网易云音乐',
  version: '1.0.0',
  apiVersion: '2.0.0',
  author: 'pomelo',
  description: '网易云音乐音源：搜索、取链、歌词、歌单、专辑、榜单、推荐与扫码登录',
  update: {
    url: 'https://raw.githubusercontent.com/rangdl/pomelo-plugin/refs/heads/main/dist/netease.js',
    log: 'v1.0.0：首个版本。明文接口负责搜索/歌词/歌单/专辑/榜单/推荐，取链与扫码登录走 eapi。',
  },
  sources: [
    {
      // 用户指定：sourceKey 用 wy
      key: 'wy',
      name: '网易云音乐',
      qualities: ['128k', '320k', 'flac', 'flac24bit'],
      idSpace: 'shared',
    },
  ],
  searchTypes: ['music', 'artist', 'album', 'sheet'],
  defaultSearchType: 'music',
  login: {
    description: '使用网易云音乐 App 扫码登录，可播放会员与无损曲目',
    methods: [
      {
        id: 'qr',
        type: 'qr',
        label: 'App 扫码登录',
        description: '打开网易云音乐 App「扫一扫」',
        pollIntervalMs: 1500,
      },
    ],
  },
  // 权限：向宿主索要的资源。
  permissions: ['network', 'cache', 'auth'],
  // 能力：向宿主提供的功能分组。
  capabilities: [
    'search',
    'playback',
    'lyric',
    'trackInfo',
    'toplist',
    'sheet',
    'recommend',
    'album',
    'login',
  ],
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getMusicSheetInfo,
  getAlbumInfo,
  getTopLists,
  getTopListDetail,
  getRecommend,
  getRecommendSheetTags,
  getRecommendSheetsByTag,
  loginStart,
  loginPoll,
  loginRefresh,
  loginLogout,
});
