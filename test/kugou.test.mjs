import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import { deflateSync as zlibDeflateSync } from 'node:zlib';

import { createMockCtx } from './mock-ctx.mjs';

const bundled = readFileSync(new URL('../dist/kugou.js', import.meta.url), 'utf8');
const bundledConcept = readFileSync(new URL('../dist/kugou-concept.js', import.meta.url), 'utf8');

function loadPlugin(source = bundled, filename = 'kugou.js') {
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


/**
 * 把 KRC 明文按酷狗格式加密：magic `krc1` + 异或 + zlib，最后 base64。
 * 与插件里的 decodeKrc 互逆，用于构造真实形态的响应。
 */
function encryptKrc(plain) {
  const KEY = Buffer.from([
    0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
    0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
  ]);
  const compressed = zlibDeflateSync(Buffer.from(plain, 'utf8'));
  const body = Buffer.alloc(compressed.length);
  for (let i = 0; i < compressed.length; i += 1) {
    body[i] = compressed[i] ^ KEY[i % KEY.length];
  }
  return Buffer.concat([Buffer.from('krc1', 'ascii'), body]).toString('base64');
}

test('声明字段合法', () => {
  const config = loadPlugin();
  assert.equal(config.apiVersion, '2.0.0');
  assert.equal(config.id, undefined, 'id 由 name:author 推导，插件不再自报');
  assert.equal(config.name, '酷狗音乐');
  assert.ok(Array.isArray(config.permissions));
  assert.ok(config.permissions.includes('network'));
  assert.ok(Array.isArray(config.sources) && config.sources.length > 0);
  assert.equal(config.sources[0].key, 'kg');
});

test('酷狗音乐与酷狗概念版互相独立', () => {
  const music = loadPlugin();
  const concept = loadPlugin(bundledConcept, 'kugou-concept.js');
  assert.equal(concept.id, undefined);
  assert.equal(concept.name, '酷狗概念版');
  assert.deepEqual(music.capabilities, concept.capabilities);
  assert.deepEqual(music.sources, concept.sources);
  assert.match(music.version, /^\d+\.\d+\.\d+$/);
  assert.match(concept.version, /^\d+\.\d+\.\d+$/);
  // 更新地址必须是 GitHub raw，且各自指向自己的产物。
  for (const config of [music, concept]) {
    assert.match(config.update.url, /^https:\/\/raw\.githubusercontent\.com\//);
  }
  assert.ok(music.update.url.endsWith('/dist/kugou.js'));
  assert.ok(concept.update.url.endsWith('/dist/kugou-concept.js'));
  // 两套实现各自打包平台参数，不能互相夹杂。
  assert.ok(bundled.includes('OIlwieks28dk2k092lksi2UIkp'));
  assert.ok(!bundled.includes('LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'));
  assert.ok(bundledConcept.includes('LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'));
  assert.ok(!bundledConcept.includes('OIlwieks28dk2k092lksi2UIkp'));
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
      // KRC 与 LRC 并发请求同一个地址，必须按 fmt 区分，否则会把 LRC 当 KRC 解析。
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body:
          req.params?.fmt === 'krc'
            ? { content: '' }
            : { content: Buffer.from(lrc, 'utf8').toString('base64') },
      }),
    },
  });

  const lyric = await config.getLyric(ctx, {
    track: { id: 'hash', title: '晴天', artists: ['周杰伦'], duration: 269 },
  });
  assert.equal(lyric.lyric, lrc);
  assert.equal(lyric.wordByWord, undefined, 'KRC 为空时不应产生逐字歌词');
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
  assert.ok(config.capabilities.includes('login'));
  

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

test('评论走网关并归一化', async () => {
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

test('推荐位返回分组并按伪 id 路由', async () => {
  const config = loadPlugin();
  assert.equal(typeof config.getRecommend, 'function');
  assert.ok(config.capabilities.includes('recommend'));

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

  const groups = await config.getRecommend(ctx, {});
  assert.ok(groups.length >= 1);
  assert.equal(groups[0].title, '每日推荐');
  assert.equal(groups[0].items.length, 1);
  assert.equal(groups[0].items[0].id, 'recom');
  // 未登录时不出现需要登录的推荐位。
  const all = groups.flatMap((g) => g.items);
  assert.ok(!all.some((s) => s.id === 'history'));

  const page = await config.getMusicSheetInfo(ctx, { sheet: groups[0].items[0], page: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '晴天');
  assert.deepEqual(page.items[0].artists, ['周杰伦']);
});

test('最近收听解包 info 并归一秒级时长', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'POST https://gateway.kugou.com/playhistory/v1/get_songs': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            songs: [
              {
                mxid: 111,
                info: {
                  name: '自己的路自己走',
                  singername: '张野',
                  hash: '5E6BF016244216B6C94B1EE04DE53CF4',
                  timelen: 223000,
                  mixsongid: 985899920,
                  album_id: 214761090,
                },
              },
            ],
          },
        },
      }),
    },
  });
  const page = await config.getMusicSheetInfo(ctx, {
    sheet: { id: 'history', title: '最近收听' },
    page: 1,
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '自己的路自己走');
  assert.deepEqual(page.items[0].artists, ['张野']);
  assert.equal(page.items[0].duration, 223);
  assert.equal(page.items[0].extra.album_audio_id, 985899920);
});

test('概念版最近收听走 Lite 主列表，按 mxid 归并、去删除、时间倒序', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'GET https://gateway.kugou.com/playhistory/youth/v1/get_songs': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            bp_finished: true,
            songs: [
              { mxid: 1, ot: 100, op: 1, info: { name: 'A', singername: '甲', hash: 'H1', timelen: 100000, mixsongid: 1 } },
              { mxid: 2, ot: 200, op: 1, info: { name: 'B', singername: '乙', hash: 'H2', timelen: 100000, mixsongid: 2 } },
              // 同一首歌又播了一次：应只保留最新时间
              { mxid: 1, ot: 300, op: 1, info: { name: 'A', singername: '甲', hash: 'H1', timelen: 100000, mixsongid: 1 } },
              { mxid: 3, ot: 150, op: 1, info: { name: 'C', singername: '丙', hash: 'H3', timelen: 100000, mixsongid: 3 } },
              // 删除事件：C 应从列表里消失
              { mxid: 3, ot: 400, op: 0 },
              { mxid: 4, ot: 50, op: 1, info: { name: 'D', singername: '丁', hash: 'H4', timelen: 100000, mixsongid: 4 } },
            ],
          },
        },
      }),
    },
  });
  const page = await config.getMusicSheetInfo(ctx, {
    sheet: { id: 'history', title: '最近收听' },
    page: 1,
  });
  assert.deepEqual(
    page.items.map((item) => item.title),
    ['A', 'B', 'D'],
  );
  assert.equal(ctx.__requests.length, 1);
  assert.equal(ctx.__requests[0].method, 'GET');
  assert.match(ctx.__requests[0].url, /\/playhistory\/youth\/v1\/get_songs\?/);
  assert.match(ctx.__requests[0].url, /(^|&)type=1(&|$)/);
});

test('概念版最近收听主列表为空时回退标准版历史', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'GET https://gateway.kugou.com/playhistory/youth/v1/get_songs': () => ({
        status: 200,
        body: { status: 1, data: { bp_finished: true, songs: [] } },
      }),
      'POST https://gateway.kugou.com/playhistory/v1/get_songs': () => ({
        status: 200,
        body: {
          status: 1,
          data: {
            songs: [
              {
                mxid: 7,
                ot: 10,
                op: 1,
                info: { name: 'E', singername: '戊', hash: 'H7', timelen: 100000, mixsongid: 7 },
              },
            ],
          },
        },
      }),
    },
  });
  const page = await config.getMusicSheetInfo(ctx, {
    sheet: { id: 'history', title: '最近收听' },
    page: 1,
  });
  assert.deepEqual(
    page.items.map((item) => item.title),
    ['E'],
  );
  assert.equal(ctx.__requests.length, 2);
  assert.equal(ctx.__requests[1].method, 'POST');
});

test('我的歌单曲目按 name/singerinfo/albuminfo 归一', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'GET https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt': () => ({
        status: 200,
        body: {
          error_code: 0,
          data: {
            count: 1,
            songs: [
              {
                hash: 'DB4AE91DD0A099610A39CF01C253E732',
                name: '白龙马',
                timelen: 131000,
                mixsongid: 885564982,
                album_id: '192147944',
                singerinfo: [{ name: '吸引力组合', id: 170554 }],
                albuminfo: { name: '经典动漫歌曲合辑1' },
              },
            ],
          },
        },
      }),
    },
  });
  const page = await config.getMusicSheetInfo(ctx, {
    sheet: { id: 'pl:collection_3_1_2_0', title: '我喜欢' },
    page: 1,
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '白龙马');
  assert.deepEqual(page.items[0].artists, ['吸引力组合']);
  assert.equal(page.items[0].album, '经典动漫歌曲合辑1');
  assert.equal(page.items[0].duration, 131);
});

test('reportPlay 未登录时静默返回', async () => {
  const config = loadPlugin();
  assert.equal(typeof config.reportPlay, 'function');
  assert.ok(config.capabilities.includes('report'));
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

test('reportPlay 概念版走 Lite 上传并带 type', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U' },
    routes: {
      'POST https://gateway.kugou.com/playhistory/youth/v1/upload_songs': () => ({
        status: 200,
        body: { status: 1 },
      }),
    },
  });
  await config.reportPlay(ctx, {
    track: { id: 'x', extra: { album_audio_id: 999 } },
  });
  assert.equal(ctx.__requests.length, 1);
  assert.match(ctx.__requests[0].url, /\/playhistory\/youth\/v1\/upload_songs\?/);
  const body = JSON.parse(ctx.__requests[0].body);
  assert.equal(body.songs[0].mxid, 999);
  assert.equal(body.songs[0].op, 1);
  assert.equal(body.type, 1);
});

test('会员取链先匿名再带 vip 凭证请求 /v6/priv_url', async () => {
  const config = loadPlugin();
  const bodies = [];
  const ctx = createMockCtx({
    auth: { token: 'T', userid: 'U', vip_type: '6', vip_token: 'V' },
    routes: {
      'POST https://gateway.kugou.com/v6/priv_url': (opts) => {
        bodies.push(opts.body);
        // 第一次匿名拿不到明文，第二次带登录态返回明文 tracker_url。
        if (bodies.length === 1) return { status: 200, body: { status: 1, data: [] } };
        return {
          status: 200,
          body: {
            status: 1,
            data: [
              {
                info: {
                  tracker_url: ['http://fs.example.com/priv.mp3'],
                  bitrate: 320,
                  extname: 'mp3',
                  tracker_type: 'full',
                },
              },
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
  // 匿名请求不带 token、vip 为 0；album_audio_id 必须是字符串。
  assert.equal(bodies[0].vip, 0);
  assert.equal(bodies[0].token, undefined);
  assert.equal(bodies[0].resource.album_audio_id, '1');
  // 登录态请求带 vip / viptoken。
  assert.equal(bodies[1].vip, 6);
  assert.equal(bodies[1].token, 'T');
  assert.equal(bodies[1].tracker_param.viptoken, 'V');
  assert.equal(bodies[1].tracker_param.priv_vip_type, '6');
});

test('概念版每日 VIP：开关、单次运行去重与 131001', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const vipRoutes = {
    'POST https://kugouvip.kugou.com/youth/v1/recharge/receive_vip_listen_song': () => ({
      status: 200,
      body: { status: 1, error_code: 0 },
    }),
    'POST https://kugouvip.kugou.com/youth/v1/listen_song/upgrade_vip_reward': () => ({
      status: 200,
      body: { status: 1 },
    }),
  };
  const auth = { credentials: { token: 'T', userid: '42' }, profile: null, loggedAt: 0 };
  const vipRequests = (ctx) => ctx.__requests.filter((r) => r.url.includes('kugouvip'));

  // 开关关闭：不产生任何领取请求。
  const off = createMockCtx({ settings: { autoDailyVip: false }, auth, routes: vipRoutes });
  await config.getRecommend(off);
  assert.equal(vipRequests(off).length, 0);

  // 开关打开 + 已登录：领取 + 奖励各一次，参数按表单要求放在 query、body 为空串。
  const on = createMockCtx({ settings: { autoDailyVip: true }, auth, routes: vipRoutes });
  await config.getRecommend(on);
  const first = vipRequests(on);
  assert.equal(first.length, 2);
  const claim = first.find((r) => r.url.includes('receive_vip_listen_song'));
  assert.equal(claim.body, '');
  assert.equal(claim.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.ok(claim.url.includes('source_id=90139'));
  assert.ok(claim.url.includes('receive_day='));
  assert.ok(claim.url.includes('signature='));

  // 同一运行实例内再次加载首页：不再重复请求。
  await config.getRecommend(on);
  assert.equal(vipRequests(on).length, 2);

  // 服务端返回 131001：不抛错，日志里能看出“已领取过”。
  const dup = createMockCtx({
    settings: { autoDailyVip: true },
    auth,
    routes: {
      ...vipRoutes,
      'POST https://kugouvip.kugou.com/youth/v1/recharge/receive_vip_listen_song': () => ({
        status: 200,
        body: { status: 0, error_code: 131001, msg: 'already claimed' },
      }),
    },
  });
  await config.getRecommend(dup);
  assert.ok(
    dup.__logs.some((entry) => String(entry[1]).includes('已领取过')),
    '应记录“今日免费 VIP 已领取过”',
  );
});

test('KRC 转增强 LRC：字标签偏移要加行首时间', async () => {
  const config = loadPlugin();
  // KRC 的 <offset,...> 是相对行首的偏移，增强 LRC 要绝对时间。
  const krc = [
    '[id:$00000000]',
    '[ti:運命の華]',
    '[12500,4200]<0,300,0>運<300,400,0>命<700,500,0>の<1200,600,0>華',
    '[17000,1000]<0,500,0>二<500,500,0>行',
  ].join('\n');

  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[00:12.50]運命の華', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });

  // 元数据行必须被丢掉，逐字行保留绝对时间。
  assert.equal(
    result.wordByWord,
    '[00:12.500]<00:12.500,300>運<00:12.800,400>命<00:13.200,500>の<00:13.700,600>華\n' +
      '[00:17.000]<00:17.000,500>二<00:17.500,500>行',
  );
});

test('KRC 为空时只返回行级歌词，不产生逐字字段', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? ''
              : Buffer.from('[00:01.00]行级', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });
  assert.equal(result.lyric, '[00:01.00]行级');
  assert.equal(result.wordByWord, undefined);
});

test('概念版也返回逐字歌词（KRC 转增强 LRC）', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const krc = '[12500,4200]<0,300,0>運<300,400,0>命';
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[00:12.50]運命', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });
  assert.equal(result.lyric, '[00:12.50]運命');
  assert.equal(
    result.wordByWord,
    '[00:12.500]<00:12.500,300>運<00:12.800,400>命',
  );
});

test('KRC 由客户端解密：服务端只给密文', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  // 实测酷狗服务端不理会 decode 参数，content 始终是 base64 密文，
  // 也没有 decodeContent 字段。插件必须自己解：magic + 异或 + zlib。
  const krc = '[12500,4200]<0,300,0>運<300,400,0>命';
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[00:12.50]運命', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });
  assert.equal(result.lyric, '[00:12.50]運命');
  assert.equal(
    result.wordByWord,
    '[00:12.500]<00:12.500,300>運<00:12.800,400>命',
  );
});

test('KRC magic 不对时静默退回行级歌词', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          // 不是 krc1 开头：格式变了，不该继续猜，直接降级
          content:
            req.params?.fmt === 'krc'
              ? Buffer.from('garbage-not-krc', 'utf8').toString('base64')
              : Buffer.from('[00:12.50]行级', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });
  assert.equal(result.lyric, '[00:12.50]行级');
  assert.equal(result.wordByWord, undefined);
});

test('[language:] 按 type 区分翻译与音译，不是 language', async () => {
  const config = loadPlugin(bundledConcept, 'kugou-concept.js');
  // 实测：同一首歌两个 section 的 language 都是 0，只有 type 不同——
  // type=1 是翻译、type=0 是音译。按 language 取会两个都拿到同一个。
  const langJson = JSON.stringify({
    content: [
      { type: 1, language: 0, lyricContent: [['中'], ['文'], ['翻'], ['译']] },
      { type: 0, language: 0, lyricContent: [['zhong'], ['wen'], ['fan'], ['yi']] },
    ],
  });
  const krc = [
    '﻿[id:$00000000]',
    '[0,1000]<0,500,0>一<500,500,0>句',
    '[1000,1000]<0,500,0>二<500,500,0>句',
    '[2000,1000]<0,500,0>三<500,500,0>句',
    '[3000,1000]<0,500,0>四<500,500,0>句',
    `[language:${Buffer.from(langJson, 'utf8').toString('base64')}]`,
  ].join('\n');

  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[00:00.00]一句话', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });

  assert.equal(result.translation, '[00:00.000]中\n[00:01.000]文\n[00:02.000]翻\n[00:03.000]译');
  assert.equal(
    result.romanization,
    '[00:00.000]zhong\n[00:01.000]wen\n[00:02.000]fan\n[00:03.000]yi',
    '音译必须来自 type=0',
  );
});

// ---------- 歌词搜索与选择（search type=lyric / getLyric candidate） ----------

test('search type=lyric 返回宿主可用的歌词候选', async () => {
  const config = loadPlugin();
  // 字段取自真实接口（酷狗 /search 的 candidates[]）。
  const raw = [
    {
      id: '34988004',
      accesskey: 'KEY-A',
      song: '晴天',
      singer: '周杰伦',
      duration: 269000,
      score: 60,
      language: '',
      product_from: '第三方歌词',
      contenttype: 0,
      content_format: 1,
    },
    {
      id: '382052084',
      accesskey: 'KEY-B',
      song: '晴天',
      singer: '周杰伦',
      duration: 269635,
      score: 50,
      language: '国语',
      product_from: '官方推荐歌词',
      contenttype: 0,
      content_format: 2,
    },
  ];
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: raw },
      }),
    },
  });

  const page = await config.search(ctx, {
    query: '周杰伦 - 晴天',
    page: 1,
    type: 'lyric',
  });

  assert.equal(page.items.length, 2);
  assert.equal(page.hasMore, false, '歌词候选不分页');

  const [first, second] = page.items;
  assert.equal(first.id, '34988004');
  assert.equal(first.title, '晴天');
  assert.deepEqual(first.artists, ['周杰伦']);
  assert.equal(first.duration, 269, '毫秒要转成秒');
  assert.equal(first.score, 60);
  assert.equal(
    first.extra.accesskey,
    'KEY-A',
    'accesskey 必须放进 extra 供 getLyric 回传',
  );

  // content_format=2 才是 KRC（带逐字）；1 是普通 LRC。
  assert.ok(!first.tags.includes('逐字'), 'content_format=1 不该标逐字');
  assert.ok(second.tags.includes('逐字'), 'content_format=2 应标逐字');
  assert.ok(second.tags.includes('官方推荐歌词'));
  assert.ok(second.tags.includes('国语'));
});

test('歌词候选缺 accesskey 时被丢弃（取了也拿不到词）', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: {
          candidates: [
            { id: '1', accesskey: 'KEY', song: '有 key' },
            { id: '2', song: '没有 key' },
            { accesskey: 'KEY3', song: '没有 id' },
          ],
        },
      }),
    },
  });

  const page = await config.search(ctx, {
    query: 'x - y',
    page: 1,
    type: 'lyric',
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, '1');
});

test('getLyric 带 candidate 时按该候选取词，不再重新匹配', async () => {
  const config = loadPlugin();
  const krc = '[1000,1000]<0,500,0>选<500,500,0>中';
  const seen = [];
  const ctx = createMockCtx({
    routes: {
      // 若走自动匹配会先打 search；这里让它返回一个不同的候选，
      // 用于证明「带 candidate 时没有重新匹配」。
      'GET https://lyrics.kugou.com/search': () => {
        seen.push('search');
        return { status: 200, body: { candidates: [{ id: 'auto', accesskey: 'AUTO' }] } };
      },
      'GET https://lyrics.kugou.com/download': (req) => {
        seen.push(`download:${req.params?.id}:${req.params?.accesskey}`);
        return {
          status: 200,
          body: {
            content:
              req.params?.fmt === 'krc'
                ? encryptKrc(krc)
                : Buffer.from('[00:01.00]选中', 'utf8').toString('base64'),
          },
        };
      },
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
    candidate: { id: 'picked', extra: { accesskey: 'KEY-PICKED' } },
  });

  assert.equal(result.lyric, '[00:01.00]选中');
  assert.equal(
    result.wordByWord,
    '[00:01.000]<00:01.000,500>选<00:01.500,500>中',
  );
  assert.ok(!seen.includes('search'), '指定候选时不该再调歌词搜索接口');
  assert.ok(
    seen.some((s) => s === 'download:picked:KEY-PICKED'),
    '应使用候选自带的 id + accesskey 取词',
  );
});

test('getLyric 的 candidate 缺 accesskey 时返回空串，不静默改走自动匹配', async () => {
  const config = loadPlugin();
  let searched = false;
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => {
        searched = true;
        return { status: 200, body: { candidates: [{ id: 'auto', accesskey: 'AUTO' }] } };
      },
      'GET https://lyrics.kugou.com/download': () => ({
        status: 200,
        body: { content: Buffer.from('[00:01.00]x', 'utf8').toString('base64') },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
    candidate: { id: 'broken' },
  });

  assert.equal(result, '');
  assert.equal(searched, false, '用户选了却没 key：应报空，而不是偷偷换一版');
});

test('自动匹配按 duration 传毫秒，且优先用 hash', async () => {
  const config = loadPlugin();
  const urls = [];
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': (req) => {
        urls.push(req.__record.url);
        return { status: 200, body: { candidates: [{ id: '1', accesskey: 'K' }] } };
      },
      'GET https://lyrics.kugou.com/download': () => ({
        status: 200,
        body: { content: Buffer.from('[00:01.00]x', 'utf8').toString('base64') },
      }),
    },
  });

  await config.getLyric(ctx, {
    track: {
      id: 'HASH123',
      title: '晴天',
      artists: ['周杰伦'],
      duration: 269,
      extra: { hash: 'HASH123' },
    },
  });

  const url = urls[0];
  assert.ok(url.includes('hash=hash123'), 'hash 要小写并带上');
  assert.ok(url.includes('duration=269000'), 'duration 必须传毫秒');
  assert.ok(url.includes('man=yes'));
  // 关键词是「歌手 - 歌名」，与 EchoMusic 一致。
  assert.ok(
    decodeURIComponent(url).includes('keyword=周杰伦 - 晴天'),
    '关键词格式应为「歌手 - 歌名」',
  );
});

test('hash 查不到候选时退回关键词再查一次', async () => {
  const config = loadPlugin();
  const urls = [];
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': (req) => {
        urls.push(req.__record.url);
        // 第一次（带 hash）返回空，第二次（关键词）给候选。
        const hasHash = req.__record.url.includes('hash=');
        return {
          status: 200,
          body: { candidates: hasHash ? [] : [{ id: 'kw', accesskey: 'K' }] },
        };
      },
      'GET https://lyrics.kugou.com/download': () => ({
        status: 200,
        body: { content: Buffer.from('[00:01.00]关键词命中', 'utf8').toString('base64') },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'H', title: '歌', artists: ['手'], extra: { hash: 'H' } },
  });

  assert.equal(result.lyric, '[00:01.00]关键词命中');
  assert.ok(urls.length >= 2, 'hash 失败后应再用关键词查一次');
});

test('KRC 逐字时长原样带进增强 LRC，不被「到下一个字」替代', async () => {
  const config = loadPlugin();
  // 实测 Lemon 的真实数据：行末字「ば」要唱 456ms，而它下一个标签不存在。
  // 旧实现按「到下一个字起点」估算 → 行末字时长 0 → 渲染层退化成固定值，
  // 表现为「字已经唱过去了，光带还没扫完」。
  const krc = [
    '[62220,1530]<0,551,0>夢<551,368,0>な<919,153,0>ら<1072,456,0>ば',
  ].join('\n');

  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[01:02.22]夢ならば', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'Lemon', artists: [] },
  });

  assert.equal(
    result.wordByWord,
    '[01:02.220]<01:02.220,551>夢<01:02.771,368>な<01:03.139,153>ら<01:03.292,456>ば',
    '每个字都要带上自己的真实时长，尤其是行末字',
  );
});

test('KRC 时长非法时退回不带时长的写法（由宿主兜底）', async () => {
  const config = loadPlugin();
  const krc = '[1000,1000]<0,0,0>甲<500,-1,0>乙';
  const ctx = createMockCtx({
    routes: {
      'GET https://lyrics.kugou.com/search': () => ({
        status: 200,
        body: { candidates: [{ id: 1, accesskey: 'key' }] },
      }),
      'GET https://lyrics.kugou.com/download': (req) => ({
        status: 200,
        body: {
          content:
            req.params?.fmt === 'krc'
              ? encryptKrc(krc)
              : Buffer.from('[00:01.00]甲乙', 'utf8').toString('base64'),
        },
      }),
    },
  });

  const result = await config.getLyric(ctx, {
    track: { id: 'hash', title: 'x', artists: [] },
  });
  assert.equal(
    result.wordByWord,
    '[00:01.000]<00:01.000>甲<00:01.500>乙',
    '时长 <= 0 时不应写出 ,0 这类无意义标签',
  );
});
