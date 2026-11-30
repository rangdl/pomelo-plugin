import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import { createMockCtx } from './mock-ctx.mjs';

const bundled = readFileSync(new URL('../dist/kugou.js', import.meta.url), 'utf8');

function loadPlugin() {
  let config = null;
  globalThis.pm = {
    definePlugin(value) {
      config = value;
    },
  };
  vm.runInThisContext(bundled, { filename: 'kugou.js' });
  assert.ok(config, '插件必须顶层调用 pm.definePlugin');
  return config;
}

test('声明字段合法', () => {
  const config = loadPlugin();
  assert.equal(config.apiVersion, 1);
  assert.equal(config.id, 'pm.source.kg');
  assert.match(config.id, /^pm\.[a-z0-9]+(\.[a-z0-9-]+)*$/);
  assert.ok(Array.isArray(config.sources) && config.sources.length > 0);
  assert.equal(config.sources[0].key, 'kg');
  for (const method of config.capabilities) {
    assert.equal(typeof config[method], 'function', `${method} 必须实现`);
  }
});

test('搜索音乐返回 Page<Track>', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://songsearch.kugou.com/song_search_v2': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            total: 1,
            lists: [
              {
                FileHash: 'ABCDEF0123456789ABCDEF0123456789',
                SongName: '晴天',
                SingerName: '周杰伦',
                AlbumName: '叶惠美',
                AlbumID: 123,
                Audioid: 456,
                Duration: 269,
                Image: 'http://img.example.com/{size}/cover.jpg',
              },
            ],
          },
        },
      }),
    },
  });

  const page = await config.search(ctx, { query: '晴天', page: 1, type: 'music' });
  assert.equal(page.hasMore, false);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, 'abcdef0123456789abcdef0123456789');
  assert.equal(page.items[0].title, '晴天');
  assert.deepEqual(page.items[0].artists, ['周杰伦']);
  assert.equal(page.items[0].duration, 269);
  assert.equal(page.items[0].cover, 'https://img.example.com/400/cover.jpg');
  assert.equal(page.items[0].extra.album_audio_id, 456);
});

test('取链返回播放地址', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://m.kugou.com/app/i/getSongInfo.php': () => ({
        status: 200,
        body: {
          status: 0,
          url: 'https://cdn.example.com/a.mp3',
          bitRate: 128,
          extName: 'mp3',
        },
      }),
    },
  });

  const source = await config.getMediaSource(ctx, {
    track: {
      id: 'abcdef0123456789abcdef0123456789',
      title: '晴天',
      artists: ['周杰伦'],
      extra: { hash: 'abcdef0123456789abcdef0123456789', album_id: 123, album_audio_id: 456 },
    },
    quality: '320k',
  });
  assert.equal(source.url, 'https://cdn.example.com/a.mp3');
  assert.equal(source.quality, '128k');
});

test('歌词返回 LRC 文本', async () => {
  const config = loadPlugin();
  const lrc = '[00:00.00] 故事的小黄花';
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': () => ({
        status: 200,
        body: { content: Buffer.from(lrc, 'utf8').toString('base64') },
      }),
    },
  });

  const lyric = await config.getLyric(ctx, {
    track: { id: 'hash', title: '晴天', artists: ['周杰伦'], duration: 269 },
  });
  assert.equal(lyric, lrc);
});

test('榜单返回 TopList 与曲目', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET http://mobilecdn.kugou.com/api/v3/rank/list': () => ({
        status: 200,
        body: {
          status: 1,
          data: { total: 1, info: [{ rankid: 8888, rankname: '飙升榜', img_9: '//img.example.com/9.jpg' }] },
        },
      }),
      'GET http://mobilecdn.kugou.com/api/v3/rank/song': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            total: 1,
            info: [
              {
                hash: 'ABCDEF0123456789ABCDEF0123456789',
                filename: '周杰伦 - 晴天',
                duration: 269,
                album_id: 123,
                audioid: 456,
              },
            ],
          },
        },
      }),
    },
  });

  const groups = await config.getTopLists(ctx, {});
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, '酷狗榜单');
  const tops = groups[0].items;
  assert.equal(tops.length, 1);
  assert.equal(tops[0].id, '8888');
  assert.equal(tops[0].cover, 'https://img.example.com/9.jpg');

  const page = await config.getTopListDetail(ctx, { topList: tops[0], page: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '晴天');
  assert.deepEqual(page.items[0].artists, ['周杰伦']);
  assert.equal(page.items[0].extra.album_audio_id, 456);
});

test('登录声明与统一入口', async () => {
  const config = loadPlugin();
  assert.ok(Array.isArray(config.login?.methods) && config.login.methods.length > 0);
  const types = new Set(config.login.methods.map((m) => m.type));
  assert.ok(types.has('qr'));
  assert.ok(types.has('form'));
  for (const method of config.login.methods) {
    assert.ok(method.id && method.label, '每个登录方式都要有 id 与 label');
    if (method.type === 'form') {
      assert.ok(Array.isArray(method.fields) && method.fields.length > 0, 'form 必须声明 fields');
    }
  }
  assert.ok(config.capabilities.includes('loginStart'));
  assert.ok(config.capabilities.includes('loginPoll'));

  const ctx = createMockCtx();
  const result = await config.loginStart(ctx, {
    method: 'token',
    inputs: { token: 'demo-token', userid: '123' },
  });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.credentials.token, 'demo-token');
  assert.equal(result.credentials.userid, '123');
});

test('扫码登录返回会话与二维码', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://login-user.kugou.com/v2/qrcode': () => ({
        status: 200,
        body: {
          status: 1,
          data: { qrcode: 'qr-key', qrcode_img: 'iVBORw0KGgo=' },
        },
      }),
    },
  });
  const start = await config.loginStart(ctx, { method: 'qr' });
  assert.equal(start.status, 'waiting');
  assert.equal(start.session, 'qr-key');
  assert.match(start.image, /^data:image\/png;base64,/);
  assert.match(start.url, /qrcode=qr-key/);
});

test('评论走概念版网关并归一化', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://gateway.kugou.com/index.php': () => ({
        status: 200,
        body: {
          count: 1,
          list: [
            {
              id: 99,
              user_name: '歌迷',
              user_pic: 'http://img.example.com/u.jpg',
              content: '好听',
              addtime: '2026-01-12 19:23:34',
              like: { likenum: 12, count: 12 },
            },
          ],
        },
      }),
    },
  });

  const page = await config.getMusicComments(ctx, {
    track: { id: 'hash', title: '晴天', artists: [], extra: { hash: 'hash' } },
    page: 1,
    sort: 'hot',
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].user, '歌迷');
  assert.equal(page.items[0].content, '好听');
  assert.equal(page.items[0].likedCount, 12);
  assert.equal(page.items[0].time, Math.floor(new Date(2026, 0, 12, 19, 23, 34).getTime() / 1000));
});

test('loginRefresh 未登录时抛 AUTH_REQUIRED', async () => {
  const config = loadPlugin();
  assert.equal(typeof config.loginRefresh, 'function');
  const ctx = createMockCtx({ auth: { token: '', userid: '' } });
  await assert.rejects(
    () => config.loginRefresh(ctx, {}),
    (error) => error.code === 'AUTH_REQUIRED',
  );
});

test('推荐位返回 Sheet 列表并按伪 id 路由', async () => {
  const config = loadPlugin();
  assert.equal(typeof config.getRecommend, 'function');
  assert.ok(config.capabilities.includes('getRecommend'));

  const ctx = createMockCtx({
    routes: {
      'POST https://gateway.kugou.com/everyday_song_recommend': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            info: [
              {
                hash: 'ABCDEF0123456789ABCDEF0123456789',
                filename: '周杰伦 - 晴天',
                duration: 269,
                album_id: 123,
                audioid: 456,
              },
            ],
          },
        },
      }),
    },
  });

  const sections = await config.getRecommend(ctx, {});
  assert.ok(sections.length >= 1);
  assert.equal(sections[0].id, 'recom');
  assert.equal(sections[0].title, '每日推荐');
  // 未登录时不出现需要登录的推荐位。
  assert.ok(!sections.some((s) => s.id === 'history'));

  const page = await config.getMusicSheetInfo(ctx, { sheet: sections[0], page: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '晴天');
  assert.deepEqual(page.items[0].artists, ['周杰伦']);
});

test('reportPlay 未登录时静默返回', async () => {
  const config = loadPlugin();
  assert.equal(typeof config.reportPlay, 'function');
  assert.ok(config.capabilities.includes('reportPlay'));
  const ctx = createMockCtx();
  await config.reportPlay(ctx, {
    track: { id: 'x', extra: { album_audio_id: 123 } },
  });
});

test('reportPlay 登录后按 album_audio_id 上报最近收听', async () => {
  const config = loadPlugin();
  let uploaded = null;
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'POST https://gateway.kugou.com/playhistory/v1/upload_songs': (opts) => {
        uploaded = opts.body;
        return { status: 200, body: { status: 1 } };
      },
    },
  });
  await config.reportPlay(ctx, {
    track: { id: 'x', extra: { album_audio_id: 999 } },
  });
  assert.ok(uploaded);
  assert.equal(uploaded.songs[0].mxid, 999);
  assert.equal(uploaded.songs[0].op, 1);
});

test('会员取链优先走 /v6/priv_url 并带上 vip 凭证', async () => {
  const config = loadPlugin();
  let body = null;
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U', vip_type: '6', vip_token: 'V' },
    routes: {
      'POST https://gateway.kugou.com/v6/priv_url': (opts) => {
        body = opts.body;
        return {
          status: 200,
          body: {
            status: 1,
            data: [
              { url: 'http://fs.example.com/priv.mp3', bitRate: 320, extName: 'mp3' },
            ],
          },
        };
      },
    },
  });
  const source = await config.getMediaSource(ctx, {
    track: {
      id: 'x',
      extra: {
        hash: 'ABCDEF0123456789ABCDEF0123456789',
        album_audio_id: 1,
        album_id: 2,
      },
    },
    quality: '320k',
  });
  assert.equal(source.url, 'https://fs.example.com/priv.mp3');
  assert.equal(source.quality, '320k');
  assert.equal(body.vip, 6);
  assert.equal(body.tracker_param.viptoken, 'V');
  assert.equal(body.tracker_param.priv_vip_type, '6');
});
