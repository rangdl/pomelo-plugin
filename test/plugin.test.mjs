import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import { createMockCtx } from './mock-ctx.mjs';

const bundled = readFileSync(new URL('../dist/plugin.js', import.meta.url), 'utf8');

function loadPlugin() {
  let config = null;
  globalThis.pm = {
    definePlugin(value) {
      config = value;
    },
  };
  vm.runInThisContext(bundled, { filename: 'plugin.js' });
  assert.ok(config, '插件必须顶层调用 pm.definePlugin');
  return config;
}

test('声明字段合法', () => {
  const config = loadPlugin();
  assert.equal(config.apiVersion, 1);
  assert.match(config.id, /^pm\.[a-z0-9]+(\.[a-z0-9-]+)*$/);
  assert.ok(Array.isArray(config.sources) && config.sources.length > 0);
  for (const method of config.capabilities) {
    assert.equal(typeof config[method], 'function', `${method} 必须实现`);
  }
});

test('搜索返回 Page<Track>', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    settings: { baseUrl: 'https://mock' },
    routes: {
      'GET https://mock/search': () => ({
        status: 200,
        body: {
          items: [{ id: '1', title: '歌名', artists: ['歌手'], duration: 240 }],
          hasMore: false,
        },
      }),
    },
  });
  const page = await config.search(ctx, { query: '测试', page: 1, type: 'music' });
  assert.equal(page.hasMore, false);
  assert.equal(page.items[0].id, '1');
  assert.equal(page.items[0].duration, 240);
});

test('取链返回 url', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    settings: { baseUrl: 'https://mock' },
    routes: {
      'GET https://mock/url': () => ({
        status: 200,
        body: { url: 'https://mock/a.mp3', quality: '320k' },
      }),
    },
  });
  const source = await config.getMediaSource(ctx, {
    track: { id: '1', title: '歌名', artists: [] },
    quality: '320k',
  });
  assert.equal(source.url, 'https://mock/a.mp3');
});

test('歌词返回 LRC 文本', async () => {
  const config = loadPlugin();
  const ctx = createMockCtx({
    settings: { baseUrl: 'https://mock' },
    routes: {
      'GET https://mock/lyric': () => ({
        status: 200,
        body: { lyric: '[00:00.00] 歌词' },
      }),
    },
  });
  const lyric = await config.getLyric(ctx, {
    track: { id: '1', title: '歌名', artists: [] },
  });
  assert.equal(lyric, '[00:00.00] 歌词');
});
