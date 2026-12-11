import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import { createMockCtx } from './mock-ctx.mjs';

const bundled = readFileSync(new URL('../dist/netease.js', import.meta.url), 'utf8');

function loadPlugin(source = bundled, filename = 'netease.js') {
  let config = null;
  globalThis.pm = {
    definePlugin(value) {
      config = value;
    },
  };
  vm.runInThisContext(source, { filename });
  assert.ok(config, '插件必须顶层调用 pm.definePlugin');
  return config;
}

/** mock-ctx 不实现 AES，这里用 Node 提供一个与宿主同语义的 aes-128-ecb。 */
function withAes(ctx) {
  ctx.crypto.aesEncrypt = (text, key, _iv, mode) => {
    assert.equal(mode, 'aes-128-ecb', 'eapi 必须用 aes-128-ecb');
    const cipher = createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
    return Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]).toString('base64');
  };
  return ctx;
}

test('声明字段合法，且 sourceKey 为 wy', () => {
  const config = loadPlugin();
  assert.equal(config.apiVersion, '2.0.0');
  assert.equal(config.id, undefined, 'id 由 name:author 推导，插件不再自报');
  assert.equal(config.name, '网易云音乐');
  assert.equal(config.author, 'pomelo');
  assert.match(config.version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.sources.length, 1);
  assert.equal(config.sources[0].key, 'wy');
  assert.equal(config.sources[0].name, '网易云音乐');
  assert.deepEqual(config.sources[0].qualities, ['128k', '320k', 'flac', 'flac24bit']);
  assert.equal(config.sources[0].idSpace, 'shared');
  assert.ok(config.permissions.includes('network'));
  assert.ok(config.permissions.includes('auth'));
  assert.ok(config.capabilities.includes('login'));
  assert.match(config.update.url, /^https:\/\/raw\.githubusercontent\.com\//);
  assert.ok(config.update.url.endsWith('/dist/netease.js'));
});

test('声明了的能力都有对应方法', () => {
  const config = loadPlugin();
  for (const name of [
    'search',
    'getMediaSource',
    'getLyric',
    'getMusicInfo',
    'getMusicSheetInfo',
    'getAlbumInfo',
    'getTopLists',
    'getTopListDetail',
    'getRecommend',
    'loginStart',
    'loginPoll',
    'loginRefresh',
  ]) {
    assert.equal(typeof config[name], 'function', `${name} 必须是函数`);
  }
});

test('搜索音乐返回 Page<Track>', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'POST https://music.163.com/api/cloudsearch/pc': () => ({
        body: {
          code: 200,
          result: {
            songCount: 1,
            songs: [
              {
                id: 186016,
                name: '晴天',
                ar: [{ name: '周杰伦' }],
                al: { id: 18933, name: '叶惠美', picUrl: 'http://p1.music.126.net/x.jpg' },
                dt: 269000,
                fee: 0,
              },
            ],
          },
        },
      }),
    },
  });

  const page = await config.search(ctx, { query: '晴天', page: 1, type: 'music' });
  assert.equal(page.items.length, 1);
  const track = page.items[0];
  assert.equal(track.id, '186016');
  assert.equal(track.title, '晴天');
  assert.deepEqual(track.artists, ['周杰伦']);
  assert.equal(track.album, '叶惠美');
  // dt 毫秒 → 秒
  assert.equal(track.duration, 269);
  // http → https
  assert.match(track.cover, /^https:\/\//);
  assert.equal(track.extra.albumId, '18933');
});

test('搜索请求带正确的 form 参数', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: { 'POST https://music.163.com/api/cloudsearch/pc': () => ({ body: { code: 200, result: {} } }) },
  });
  await config.search(ctx, { query: '晴天', page: 2, type: 'music' });
  const req = ctx.__requests[0];
  assert.match(req.body, /s=%E6%99%B4%E5%A4%A9/);
  assert.match(req.body, /limit=30/);
  // 第 2 页 offset 应为 30
  assert.match(req.body, /offset=30/);
  assert.match(req.body, /type=1/);
});

test('搜索专辑走 type=10 并映射为 Album', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'POST https://music.163.com/api/cloudsearch/pc': () => ({
        body: {
          code: 200,
          result: {
            albumCount: 1,
            albums: [
              {
                id: 372081313,
                name: '叶惠美',
                artists: [{ name: '周杰伦' }],
                picUrl: 'http://p1.music.126.net/a.jpg',
                publishTime: 1057593600000,
                size: 11,
              },
            ],
          },
        },
      }),
    },
  });
  const page = await config.search(ctx, { query: '叶惠美', page: 1, type: 'album' });
  assert.match(ctx.__requests[0].body, /type=10/);
  const album = page.items[0];
  assert.equal(album.id, '372081313');
  assert.equal(album.title, '叶惠美');
  assert.deepEqual(album.artists, ['周杰伦']);
  assert.equal(album.trackCount, 11);
  assert.equal(album.publishDate, '2003-07-08');
  assert.match(album.cover, /^https:\/\//);
});

test('搜索歌手与歌单按不同 type 调用', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'POST https://music.163.com/api/cloudsearch/pc': () => ({
        body: {
          code: 200,
          result: {
            artists: [{ id: 6452, name: '周杰伦', picUrl: 'http://p1.music.126.net/a.jpg' }],
            playlists: [{ id: 1, name: '华语', coverImgUrl: 'http://x/y.jpg', trackCount: 3 }],
          },
        },
      }),
    },
  });
  await config.search(ctx, { query: '周杰伦', page: 1, type: 'artist' });
  assert.match(ctx.__requests[0].body, /type=100/);
  await config.search(ctx, { query: '周杰伦', page: 1, type: 'sheet' });
  assert.match(ctx.__requests[1].body, /type=1000/);
});

test('取链走 eapi，加密 params 是 hex 且 320k 优先 exhigh', async () => {
  const config = loadPlugin();
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/song/enhance/player/url/v1': (opts) => {
          // params 必须是纯 hex 大写
          assert.match(String(opts.body), /^params=[0-9A-F]+$/);
          return {
            body: {
              code: 200,
              data: [{ url: 'http://m8.music.126.net/a.mp3', level: 'exhigh', br: 320000 }],
            },
          };
        },
      },
    }),
  );

  const source = await config.getMediaSource(ctx, {
    track: { id: '186016', title: '晴天', artists: ['周杰伦'] },
    quality: '320k',
  });
  assert.ok(source);
  assert.match(source.url, /^https:\/\//);
  assert.equal(source.quality, '320k');
  assert.ok(source.headers.Referer);
});

test('取链在 url 为空时降档，全空返回 null', async () => {
  const config = loadPlugin();
  const levels = [];
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/song/enhance/player/url/v1': () => ({
          body: { code: 200, data: [{ url: null, level: 'exhigh' }] },
        }),
      },
    }),
  );
  const result = await config.getMediaSource(ctx, {
    track: { id: '1', title: 'x', artists: [] },
    quality: '320k',
  });
  assert.equal(result, null);
  // 320k → exhigh, standard 两档都会尝试
  assert.equal(ctx.__requests.length, 2);
});

test('eapi 风控码 460 抛 RATE_LIMITED', async () => {
  const config = loadPlugin();
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/song/enhance/player/url/v1': () => ({
          body: { code: 460 },
        }),
      },
    }),
  );
  await assert.rejects(
    () => config.getMediaSource(ctx, { track: { id: '1', title: 'x', artists: [] }, quality: '128k' }),
    (err) => err.code === 'RATE_LIMITED',
  );
});

test('歌词返回主歌词与翻译', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/song/lyric': () => ({
        body: {
          code: 200,
          lrc: { lyric: '[00:00.00]晴天' },
          tlyric: { lyric: '[00:00.00]Sunny Day' },
        },
      }),
    },
  });
  const result = await config.getLyric(ctx, { track: { id: '186016', title: '晴天', artists: [] } });
  assert.equal(result.lyric, '[00:00.00]晴天');
  assert.equal(result.translation, '[00:00.00]Sunny Day');
});

test('歌词为空时不抛错', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: { 'GET https://music.163.com/api/song/lyric': () => ({ body: { code: 200, lrc: { lyric: '' } } }) },
  });
  const result = await config.getLyric(ctx, { track: { id: '1', title: 'x', artists: [] } });
  assert.equal(result.lyric, '');
  assert.equal(result.translation, undefined);
});

test('歌单用 trackIds + song/detail 补全，并按 100 条分页', async () => {
  const config = loadPlugin();
  const trackIds = Array.from({ length: 150 }, (_, i) => ({ id: i + 1 }));
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/detail': () => ({
        body: { code: 200, result: { playlist: { id: 1, trackIds } } },
      }),
      'GET https://music.163.com/api/song/detail': () => ({
        body: {
          code: 200,
          songs: Array.from({ length: 50 }, (_, i) => ({
            id: i + 101,
            name: `歌${i}`,
            ar: [{ name: 'A' }],
            al: {},
            dt: 200000,
          })),
        },
      }),
    },
  });

  const page2 = await config.getMusicSheetInfo(ctx, { sheet: { id: '1', title: 'x' }, page: 2 });
  assert.equal(page2.items.length, 50);
  assert.equal(page2.hasMore, false);
  assert.equal(ctx.__requests.length, 2);
  // 第 2 页只取 101..150 这 50 个 id
  assert.match(decodeURIComponent(ctx.__requests[1].url), /ids=\[101,102/);
});

test('歌单详情兼容 result.playlist 与 result 两种结构', async () => {
  const config = loadPlugin();
  // 老结构 { result: { playlist } }
  const ctxOld = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/detail': () => ({
        body: { code: 200, result: { playlist: { id: 7, trackIds: [{ id: 1 }] } } },
      }),
      'GET https://music.163.com/api/song/detail': () => ({
        body: { code: 200, songs: [{ id: 1, name: 'a', ar: [], al: {}, dt: 1000 }] },
      }),
    },
  });
  const old = await config.getMusicSheetInfo(ctxOld, { sheet: { id: '7', title: 'x' }, page: 1 });
  assert.equal(old.items.length, 1);

  // 实测新结构：字段直接挂在 result 下，tracks 完整
  const ctxNew = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/detail': () => ({
        body: {
          code: 200,
          result: {
            id: 3778678,
            name: '热歌榜',
            tracks: [{ id: 2, name: 'b', ar: [], al: {}, dt: 1000 }],
          },
        },
      }),
    },
  });
  const fresh = await config.getMusicSheetInfo(ctxNew, { sheet: { id: '3778678', title: '热歌榜' }, page: 1 });
  assert.equal(fresh.items.length, 1);
  assert.equal(fresh.items[0].title, 'b');
});

test('歌单不存在抛 NOT_FOUND', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: { 'GET https://music.163.com/api/playlist/detail': () => ({ body: { code: 200 } }) },
  });
  await assert.rejects(
    () => config.getMusicSheetInfo(ctx, { sheet: { id: '0', title: 'x' }, page: 1 }),
    (err) => err.code === 'NOT_FOUND',
  );
});

test('专辑接口用 /api/v1/album/{id} 而非 /api/album/{id}', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/v1/album/18933': () => ({
        body: {
          code: 200,
          songs: [{ id: 1, name: '以父之名', ar: [{ name: '周杰伦' }], al: {}, dt: 300000 }],
        },
      }),
    },
  });
  const page = await config.getAlbumInfo(ctx, { album: { id: '18933', title: '叶惠美', artists: [] }, page: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '以父之名');
  assert.ok(ctx.__requests[0].url.includes('/api/v1/album/18933'));
});

test('榜单详情复用歌单实现', async () => {
  const config = loadPlugin();
  const ctxSeed = createMockCtx({
    routes: { 'GET https://music.163.com/api/toplist': () => ({ body: { code: 500 } }) },
  });
  const lists = await config.getTopLists(ctxSeed);
  assert.ok(lists.length >= 2, '回落后至少应有内置榜单');
  assert.ok(lists.some((item) => item.title === '热歌榜'));

  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/detail': () => ({
        body: { code: 200, result: { playlist: { id: 3778678, trackIds: [{ id: 9 }] } } },
      }),
      'GET https://music.163.com/api/song/detail': () => ({
        body: { code: 200, songs: [{ id: 9, name: 'x', ar: [], al: {}, dt: 1000 }] },
      }),
    },
  });
  const page = await config.getTopListDetail(ctx, { topList: lists[0], page: 1 });
  assert.equal(page.items.length, 1);
});

test('榜单列表从 /api/toplist 动态获取', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/toplist': () => ({
        body: {
          code: 200,
          list: [
            { id: 19723756, name: '飙升榜', coverImgUrl: 'http://a/b.jpg', updateFrequency: '每天更新' },
            { id: 3778678, name: '热歌榜', coverImgUrl: 'http://a/c.jpg', updateFrequency: '每周四更新' },
          ],
        },
      }),
    },
  });
  const lists = await config.getTopLists(ctx);
  assert.equal(lists.length, 2);
  assert.equal(lists[0].id, '19723756');
  assert.equal(lists[0].title, '飙升榜');
  assert.match(lists[0].cover, /^https:\/\//);
  assert.match(lists[0].description, /每天更新/);
});

test('榜单列表接口失败时回落到内置种子', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/toplist': () => ({ body: { code: 500 } }),
    },
  });
  const lists = await config.getTopLists(ctx);
  assert.ok(lists.length >= 2, '回落后仍应有榜单');
  assert.ok(lists.some((item) => item.id === '3778678'));
});

test('推荐返回两组：推荐歌单 + 热门歌单', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/personalized/playlist': () => ({
        body: { code: 200, result: [{ id: 5, name: '歌单A', picUrl: 'http://a/b.jpg', trackCount: 10 }] },
      }),
      'GET https://music.163.com/api/playlist/list': () => ({
        body: {
          code: 200,
          playlists: [{ id: 6, name: '歌单B', coverImgUrl: 'http://a/c.jpg', trackCount: 20, creator: { nickname: '小明' } }],
        },
      }),
    },
  });
  const groups = await config.getRecommend(ctx);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].title, '推荐歌单');
  assert.equal(groups[0].items[0].title, '歌单A');
  assert.equal(groups[1].title, '热门歌单');
  assert.equal(groups[1].items[0].title, '歌单B');
  assert.equal(groups[1].items[0].creator, '小明');
});

test('推荐单个接口失败时只丢弃那一组，不抛错', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/personalized/playlist': () => ({ body: { code: 500 } }),
      'GET https://music.163.com/api/playlist/list': () => ({
        body: { code: 200, playlists: [{ id: 6, name: '歌单B', coverImgUrl: 'http://a/c.jpg' }] },
      }),
    },
  });
  const groups = await config.getRecommend(ctx);
  // 推荐歌单那组 code 500 但没抛错（plainGet 不校验 code，返回空），热门歌单仍在
  assert.ok(groups.some((group) => group.title === '热门歌单'));
  assert.ok(!groups.some((group) => group.title === '推荐歌单'));
});

test('歌单标签按分类分组，hot 的置顶', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/catalogue': () => ({
        body: {
          code: 200,
          categories: { 0: '语种', 1: '风格', 2: '场景' },
          all: { name: '全部', hot: true },
          sub: [
            { name: '流行', category: 1, hot: true },
            { name: '摇滚', category: 1, hot: false },
            { name: '华语', category: 0, hot: true },
            { name: '清晨', category: 2, hot: false },
          ],
        },
      }),
    },
  });
  const result = await config.getRecommendSheetTags(ctx);
  assert.deepEqual(result.pinned.map((t) => t.title), ['流行', '华语']);
  const titles = result.groups.map((g) => g.title).sort();
  assert.deepEqual(titles, ['场景', '语种', '风格']);
  const style = result.groups.find((g) => g.title === '风格');
  assert.deepEqual(style.tags.map((t) => t.title), ['流行', '摇滚']);
});

test('按标签取歌单用标签名作为 cat', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://music.163.com/api/playlist/list': () => ({
        body: { code: 200, playlists: [{ id: 1, name: 'x', coverImgUrl: 'http://a/b.jpg' }] },
      }),
    },
  });
  const page = await config.getRecommendSheetsByTag(ctx, { tag: { id: '流行', title: '流行' }, page: 1 });
  assert.equal(page.items.length, 1);
  assert.match(decodeURIComponent(ctx.__requests[0].url), /cat=流行/);
  assert.match(ctx.__requests[0].url, /offset=0/);
});

test('扫码登录：start 返回 waiting 与二维码 url', async () => {
  const config = loadPlugin();
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/login/qrcode/unikey': () => ({
          body: { code: 200, unikey: 'abc123' },
        }),
      },
    }),
  );
  const result = await config.loginStart(ctx, { method: 'qr' });
  assert.equal(result.status, 'waiting');
  assert.ok(result.session);
  assert.equal(result.url, 'https://music.163.com/login?codekey=abc123');
});

test('扫码登录：poll 从 801 → 802 → 803 并取到 MUSIC_U', async () => {
  const config = loadPlugin();
  const responses = [
    { body: { code: 801 } },
    { body: { code: 802 } },
    {
      body: { code: 803 },
      headers: { 'set-cookie': ['MUSIC_U=token123; Path=/; HttpOnly', '__csrf=csrf456; Path=/'] },
    },
  ];
  let index = 0;
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/login/qrcode/unikey': () => ({
          body: { code: 200, unikey: 'abc123' },
        }),
        'POST https://interfacepc.music.163.com/eapi/login/qrcode/client/login': () => responses[index++],
      },
    }),
  );

  const start = await config.loginStart(ctx, { method: 'qr' });
  const first = await config.loginPoll(ctx, { session: start.session });
  assert.equal(first.status, 'waiting');
  const second = await config.loginPoll(ctx, { session: start.session });
  assert.equal(second.status, 'scanned');
  const third = await config.loginPoll(ctx, { session: start.session });
  assert.equal(third.status, 'confirmed');
  assert.equal(third.credentials.MUSIC_U, 'token123');
  assert.equal(third.credentials.__csrf, 'csrf456');
});

test('扫码登录：过期会话直接返回 expired', async () => {
  const config = loadPlugin();
  const ctx = withAes(createMockCtx({}));
  const result = await config.loginPoll(ctx, { session: 'not-exist' });
  assert.equal(result.status, 'expired');
});

test('已登录时明文请求带 Cookie', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    auth: { credentials: { MUSIC_U: 'abc' }, profile: {}, loggedAt: 1 },
    routes: {
      'POST https://music.163.com/api/cloudsearch/pc': () => ({ body: { code: 200, result: {} } }),
    },
  });
  await config.search(ctx, { query: 'x', page: 1, type: 'music' });
  assert.match(ctx.__requests[0].headers.Cookie, /MUSIC_U=abc/);
});

test('未登录时明文请求不带 Cookie', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'POST https://music.163.com/api/cloudsearch/pc': () => ({ body: { code: 200, result: {} } }),
    },
  });
  await config.search(ctx, { query: 'x', page: 1, type: 'music' });
  assert.equal(ctx.__requests[0].headers.Cookie, undefined);
});

test('loginRefresh 无凭证返回 expired', async () => {
  const config = loadPlugin();
  const ctx = withAes(createMockCtx({}));
  const result = await config.loginRefresh(ctx);
  assert.equal(result.status, 'expired');
});

test('loginRefresh 有凭证时刷新 profile', async () => {
  const config = loadPlugin();
  const ctx = withAes(
    createMockCtx({
      auth: { credentials: { MUSIC_U: 'abc' }, profile: {}, loggedAt: 1 },
      routes: {
        'POST https://interfacepc.music.163.com/eapi/nuser/account/get': () => ({
          body: {
            code: 200,
            profile: { nickname: '小明', avatarUrl: 'http://a/b.jpg', userId: 42, vipType: 11 },
          },
        }),
      },
    }),
  );
  const result = await config.loginRefresh(ctx);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.profile.nickname, '小明');
  assert.equal(result.profile.userId, '42');
  assert.equal(result.profile.vip, true);
  assert.match(result.profile.avatar, /^https:\/\//);
});

test('YRC 转增强 LRC：字标签是绝对时间，不加行首', async () => {
  const config = loadPlugin();
  // YRC 的 (start,dur,prop) 是绝对时间，与 KRC 的相对偏移不同。
  const yrc = [
    '[12500,4200](12500,300,0)運(12800,400,0)命(13200,500,0)の(13700,600,0)華',
  ].join('\n');

  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/song/lyric/v1': () => ({
          body: { code: 200, yrc: { lyric: yrc } },
        }),
        'GET https://music.163.com/api/song/lyric': () => ({
          body: { code: 200, lrc: { lyric: '[00:12.50]運命の華' } },
        }),
      },
    }),
  );

  const result = await config.getLyric(ctx, {
    track: { id: '186016', title: 'x', artists: [] },
  });

  // 行首时间戳 12500 与第一个字的绝对时间一致，说明没有重复叠加行首。
  // 每个字都带上 YRC 里的真实时长（行末字也不例外）。
  assert.equal(
    result.wordByWord,
    '[00:12.500]<00:12.500,300>運<00:12.800,400>命<00:13.200,500>の<00:13.700,600>華',
  );
  assert.equal(result.lyric, '[00:12.50]運命の華');
});

test('eapi 失败时退回行级歌词，不抛错', async () => {
  const config = loadPlugin();
  const ctx = withAes(
    createMockCtx({
      routes: {
        'POST https://interfacepc.music.163.com/eapi/song/lyric/v1': () => {
          throw new Error('eapi down');
        },
        'GET https://music.163.com/api/song/lyric': () => ({
          body: { code: 200, lrc: { lyric: '[00:01.00]只有行级' } },
        }),
      },
    }),
  );

  const result = await config.getLyric(ctx, {
    track: { id: '1', title: 'x', artists: [] },
  });
  assert.equal(result.lyric, '[00:01.00]只有行级');
  assert.equal(result.wordByWord, undefined);
});
