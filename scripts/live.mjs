// 动态自检：按插件声明的能力顺序，用宿主模拟环境真实调用接口。
//
//   node scripts/check.mjs dist/kugou.js --live
//   node scripts/check.mjs dist/kugou.js --live --auth auth.json --delay 1200
//
// 规则：
// - 按 `capabilities` 声明的功能分组展开成方法后逐个调用；参数由前面的结果推导（搜索 → 曲目 / 歌手 / 专辑 / 歌单）；
// - 每次调用之间等待 `--delay` 毫秒（默认 800），避免触发平台限流；
// - 需要登录的方法在未登录时记为 skip，不算失败；
// - `reportPlay` 这类写入方法默认跳过，加 `--allow-write` 才真正执行；
// - 登录方法需要人工交互，固定跳过。
import { createHost } from '../host/index.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 能力分组 → 组内方法，与宿主 PomeloDefinition.kPmCapabilities 保持一致。
const CAPABILITY_METHODS = {
  search: ['search'],
  playback: ['getMediaSource'],
  lyric: ['getLyric'],
  trackInfo: ['getMusicInfo'],
  comment: ['getMusicComments'],
  toplist: ['getTopLists', 'getTopListDetail'],
  sheet: ['getRecommendSheetTags', 'getRecommendSheetsByTag', 'getMusicSheetInfo'],
  recommend: ['getRecommend'],
  artist: ['getArtistWorks'],
  album: ['getAlbumInfo'],
  import: ['importMusicSheet', 'importMusicItem'],
  login: ['loginStart', 'loginAction', 'loginPoll', 'loginLogout', 'loginRefresh'],
  report: ['reportPlay'],
};

const LOGIN_METHODS = new Set([
  'loginStart',
  'loginAction',
  'loginPoll',
  'loginLogout',
  'loginRefresh',
]);
const WRITE_METHODS = new Set(['reportPlay']);
const SKIP_METHODS = new Set(['importMusicSheet', 'importMusicItem']);

function firstOf(value) {
  const first = Array.isArray(value)
    ? value[0]
    : Array.isArray(value?.items)
      ? value.items[0]
      : undefined;
  // 榜单接口可能返回分组（[{ title, items }]），取第一组里的第一个榜单。
  if (first && Array.isArray(first.items)) return first.items[0];
  return first;
}

function countOf(value) {
  if (Array.isArray(value)) return value.length;
  if (Array.isArray(value?.items)) return value.items.length;
  if (Array.isArray(value?.data)) return value.data.length;
  return 0;
}

/**
 * @param {object} plugin  loadPlugin() 返回的声明对象
 * @param {object} options
 * @param {string} options.file  产物路径，仅用于输出
 * @param {number} [options.delay]
 * @param {string} [options.query]
 * @param {object|null} [options.auth]
 * @param {object} [options.settings]
 * @param {boolean} [options.allowWrite]
 */
export async function runLive(
  plugin,
  {
    file = 'plugin.js',
    delay = 800,
    query = '晴天',
    auth = null,
    settings = {},
    allowWrite = false,
    log = console,
  } = {},
) {
  const host = createHost({ plugin, settings, auth });
  // 能力是功能分组，展开成方法名后再逐个真实调用。
  const declaredCapabilities = Array.isArray(plugin.capabilities)
    ? plugin.capabilities
    : [];
  const declared = declaredCapabilities.flatMap(
    (capability) => CAPABILITY_METHODS[capability] ?? [],
  );
  const results = [];
  const state = { track: null, artist: null, album: null, sheet: null, topList: null, tag: null };
  let called = 0;

  const tick = async () => {
    if (called > 0 && delay > 0) await sleep(delay);
    called += 1;
  };

  const call = async (method, params) => {
    await tick();
    return host.call(method, params);
  };

  const push = (label, status, detail = '') => {
    results.push({ label, status, detail });
    if (status === 'running') return;
    const mark = status === 'pass' ? '✓' : status === 'skip' ? '-' : '✗';
    log.log(`${mark} ${label.padEnd(22)} ${detail}`);
  };

  /** 包一层：自动把 AUTH_REQUIRED 归为 skip。 */
  const step = async (label, fn) => {
    try {
      const detail = await fn();
      push(label, 'pass', detail ?? '');
    } catch (error) {
      if (error?.code === 'AUTH_REQUIRED' || error?.code === 'AUTH_EXPIRED') {
        push(label, 'skip', '需要登录');
      } else {
        push(label, 'fail', `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`);
      }
    }
  };

  const ensureSearch = async (type) => {
    if (state[`search:${type}`]) return state[`search:${type}`];
    const page = await call('search', { query, type, page: 1 });
    const items = Array.isArray(page?.items) ? page.items : [];
    if (items.length === 0) throw new Error(`搜索 ${type} 没有结果`);
    state[`search:${type}`] = items;
    return items;
  };

  const ensureTrack = async () => {
    if (!state.track) state.track = (await ensureSearch('music'))[0];
    return state.track;
  };

  const ensureArtist = async () => {
    if (!state.artist) state.artist = (await ensureSearch('artist'))[0];
    return state.artist;
  };

  const ensureAlbum = async () => {
    if (!state.album) state.album = (await ensureSearch('album'))[0];
    return state.album;
  };

  const ensureSheet = async () => {
    if (state.sheet) return state.sheet;
    if (state.recommendSheet) {
      state.sheet = state.recommendSheet;
      return state.sheet;
    }
    if (state.tagSheet) {
      state.sheet = state.tagSheet;
      return state.sheet;
    }
    state.sheet = (await ensureSearch('sheet'))[0];
    return state.sheet;
  };

  log.log(`动态检查 ${file}（间隔 ${delay}ms，query=${query}）`);

  for (const method of declared) {
    if (LOGIN_METHODS.has(method)) {
      push(method, 'skip', '需要人工交互');
      continue;
    }
    if (WRITE_METHODS.has(method) && !allowWrite) {
      push(method, 'skip', '写入类，加 --allow-write 执行');
      continue;
    }
    if (SKIP_METHODS.has(method)) {
      push(method, 'skip', '需要可导入的 URL');
      continue;
    }

    if (method === 'search') {
      await step('search', async () => {
        await ensureSearch('music');
        return `${countOf({ items: state['search:music'] })} 条，首条「${state['search:music'][0]?.title ?? ''}」`;
      });
      continue;
    }

    if (method === 'getMediaSource') {
      await step('getMediaSource', async () => {
        const tracks = state['search:music'] ?? (await ensureSearch('music'));
        const quality = plugin.sources?.[0]?.qualities?.[0] ?? '128k';
        // 前几首里可能混着会员/付费曲，未登录时逐首尝试，避免误报插件取链失败。
        let lastError = null;
        for (const track of tracks.slice(0, 3)) {
          try {
            const source = await call('getMediaSource', { track, quality });
            const url = `${source?.url ?? ''}`.trim();
            if (!url) throw new Error('未返回播放地址');
            if (!/^https?:\/\//i.test(url)) throw new Error(`地址非法：${url.slice(0, 60)}`);
            return `${quality} ${url.slice(0, 72)}`;
          } catch (error) {
            if (error?.code === 'AUTH_REQUIRED' || error?.code === 'AUTH_EXPIRED') throw error;
            lastError = error;
          }
        }
        if (!auth) {
          const error = new Error('未登录，前 3 首均无可用地址');
          error.code = 'AUTH_REQUIRED';
          throw error;
        }
        throw lastError ?? new Error('未获取到播放地址');
      });
      continue;
    }

    if (method === 'getLyric') {
      await step('getLyric', async () => {
        const track = await ensureTrack();
        const lyric = await call('getLyric', { track });
        const text = typeof lyric === 'string' ? lyric : `${lyric?.lyric ?? ''}`;
        if (!text.trim()) throw new Error('歌词为空');
        return `${text.length} 字`;
      });
      continue;
    }

    if (method === 'getMusicInfo') {
      await step('getMusicInfo', async () => {
        const track = await ensureTrack();
        const info = await call('getMusicInfo', { track });
        if (!info || typeof info !== 'object') throw new Error('未返回曲目信息');
        return `${info.title ?? info.id ?? ''}`;
      });
      continue;
    }

    if (method === 'getMusicComments') {
      await step('getMusicComments', async () => {
        const track = await ensureTrack();
        const page = await call('getMusicComments', { track, page: 1, sort: 'hot' });
        return `${countOf(page)} 条`;
      });
      continue;
    }

    if (method === 'getTopLists') {
      await step('getTopLists', async () => {
        const lists = await call('getTopLists', {});
        const list = firstOf(lists);
        if (!list) throw new Error('榜单为空');
        state.topList = list;
        return `${countOf(lists)} 个榜单，首个「${list.title ?? ''}」`;
      });
      continue;
    }

    if (method === 'getTopListDetail') {
      await step('getTopListDetail', async () => {
        if (!state.topList) throw new Error('缺少榜单对象（getTopLists 未执行）');
        const page = await call('getTopListDetail', { topList: state.topList, page: 1 });
        return `${countOf(page)} 首`;
      });
      continue;
    }

    if (method === 'getRecommendSheetTags') {
      await step('getRecommendSheetTags', async () => {
        const data = await call('getRecommendSheetTags', {});
        const tags = [...(data?.pinned ?? []), ...(data?.groups ?? []).flatMap((g) => g.tags ?? [])];
        if (tags.length === 0) throw new Error('标签为空');
        state.tag = tags[0];
        return `${tags.length} 个标签，首个「${state.tag.title ?? ''}」`;
      });
      continue;
    }

    if (method === 'getRecommendSheetsByTag') {
      await step('getRecommendSheetsByTag', async () => {
        if (!state.tag) throw new Error('缺少标签对象（getRecommendSheetTags 未执行）');
        const page = await call('getRecommendSheetsByTag', { tag: state.tag, page: 1 });
        const sheet = firstOf(page);
        if (sheet) state.tagSheet = sheet;
        return `${countOf(page)} 个歌单`;
      });
      continue;
    }

    if (method === 'getRecommend') {
      await step('getRecommend', async () => {
        const data = await call('getRecommend', {});
        const items = Array.isArray(data) ? data.flatMap((g) => g.items ?? g) : [];
        if (items.length === 0) throw new Error('推荐位为空');
        state.recommendSheet = items[0];
        return `${items.length} 个条目，首个「${items[0].title ?? ''}」`;
      });
      continue;
    }

    if (method === 'getMusicSheetInfo') {
      await step('getMusicSheetInfo', async () => {
        const sheet = await ensureSheet();
        const page = await call('getMusicSheetInfo', { sheet, page: 1 });
        return `${countOf(page)} 首`;
      });
      continue;
    }

    if (method === 'getArtistWorks') {
      await step('getArtistWorks', async () => {
        const artist = await ensureArtist();
        const page = await call('getArtistWorks', { artist, page: 1, type: 'music' });
        return `${countOf(page)} 条`;
      });
      continue;
    }

    if (method === 'getAlbumInfo') {
      await step('getAlbumInfo', async () => {
        const album = await ensureAlbum();
        const page = await call('getAlbumInfo', { album, page: 1 });
        return `${countOf(page)} 首`;
      });
      continue;
    }

    if (method === 'reportPlay') {
      await step('reportPlay', async () => {
        const track = await ensureTrack();
        await call('reportPlay', { track });
        return '已上报';
      });
      continue;
    }

    push(method, 'skip', '自检未覆盖');
  }

  const passed = results.filter((item) => item.status === 'pass').length;
  const failed = results.filter((item) => item.status === 'fail');
  const skipped = results.filter((item) => item.status === 'skip').length;
  log.log(`\n通过 ${passed}，跳过 ${skipped}，失败 ${failed.length}`);
  if (failed.length > 0) {
    for (const item of failed) log.log(`  ✗ ${item.label}：${item.detail}`);
  }
  return { results, passed, failed: failed.length, skipped };
}
