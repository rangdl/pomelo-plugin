// 酷狗概念版插件（lite 平台参数，PM v1）。
// 规范：docs/plugin-format.md。产物为单文件 dist/kugou-concept.js。
// 与「酷狗音乐」实现独立，平台参数各自维护，互不影响。

import {
  getAlbumInfo,
  getArtistWorks,
  getLyric,
  getMediaSource,
  getMusicComments,
  getMusicInfo,
  getMusicSheetInfo,
  getRecommend,
  getRecommendSheetTags,
  reportPlay,
  getRecommendSheetsByTag,
  getTopListDetail,
  getTopLists,
  importMusicItem,
  importMusicSheet,
  loginAction,
  loginLogout,
  loginPoll,
  loginRefresh,
  loginStart,
  search,
} from './api';

pm.definePlugin({
  name: '酷狗概念版',
  version: '1.2.0',
  apiVersion: '2.0.0',
  author: 'pomelo',
  description: '酷狗音乐音源：搜索、取链、歌词、榜单、歌单、歌手与专辑、评论、导入',
  update: {
    url: 'https://raw.githubusercontent.com/rangdl/pomelo-plugin/refs/heads/main/dist/kugou-concept.js',
    log: 'v1.2.0：新增概念版每日 VIP 自动领取开关；修复宿主 ctx.auth 嵌套结构下的凭证读取；适配 ctx.http 新接口（不再按状态码抛错）。',
  },
  sources: [
    {
      key: 'kg',
      name: '酷狗音乐',
      qualities: ['128k', '320k', 'flac', 'flac24bit'],
      idSpace: 'shared',
    },
  ],
  searchTypes: ['music', 'sheet', 'artist', 'album'],
  defaultSearchType: 'music',
  settings: [
    {
      key: 'autoDailyVip',
      type: 'boolean',
      label: '自动领取每日 VIP',
      default: false,
      description:
        '仅酷狗概念版：每次启动后首次加载首页时尝试领取当天免费听歌 VIP。单次运行内按日期只请求一次；同一天重复打开由服务端判定，不会重复到账。',
    },
  ],
  login: {
    description: '登录后可播放部分 VIP 歌曲',
    methods: [
      {
        id: 'qr',
        type: 'qr',
        label: '酷狗 App 扫码',
        description: '推荐，使用酷狗音乐 App 扫一扫',
        pollIntervalMs: 2000,
      },
      {
        id: 'sms',
        type: 'form',
        label: '手机验证码',
        fields: [
          { key: 'mobile', label: '手机号', type: 'tel', required: true },
          { key: 'code', label: '验证码', type: 'number', required: true },
        ],
        actions: [{ id: 'sendCode', label: '发送验证码', cooldownSec: 60 }],
      },
      {
        id: 'password',
        type: 'form',
        label: '账号密码',
        fields: [
          { key: 'username', label: '账号', type: 'string', required: true },
          { key: 'password', label: '密码', type: 'secret', required: true },
        ],
      },
      {
        id: 'token',
        type: 'form',
        label: '手动填写 Token',
        fields: [
          { key: 'token', label: 'Token', type: 'secret', required: true },
          { key: 'userid', label: '用户 ID', type: 'string' },
        ],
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
    'comment',
    'toplist',
    'recommend',
    'report',
    'sheet',
    'artist',
    'album',
    'import',
    'login',
  ],
  search,
  getMediaSource,
  getLyric,
  getMusicInfo,
  getMusicComments,
  getTopLists,
  getTopListDetail,
  getRecommend,
  getRecommendSheetTags,
  getRecommendSheetsByTag,
  reportPlay,
  getMusicSheetInfo,
  getArtistWorks,
  getAlbumInfo,
  importMusicSheet,
  importMusicItem,
  loginStart,
  loginAction,
  loginPoll,
  loginLogout,
  loginRefresh,
});
