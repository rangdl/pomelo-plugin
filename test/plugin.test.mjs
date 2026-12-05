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
  assert.equal(config.apiVersion, '2.0.0');
  assert.equal(config.id, undefined, 'id 由 name:author 推导，插件不再自报');
  assert.ok(Array.isArray(config.permissions), 'permissions 必须是数组');
  for (const permission of config.permissions) {
    assert.ok(
      ['network', 'cache', 'storage', 'auth'].includes(permission),
      `未知的权限名：${permission}`,
    );
  }
  assert.ok(Array.isArray(config.capabilities) && config.capabilities.length > 0);
  assert.ok(Array.isArray(config.sources) && config.sources.length > 0);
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
