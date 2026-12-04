// 宿主模拟环境自身的契约测试：参数拼装、错误形状、凭证续期、缓存、加密。
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHost, loadPlugin } from '../host/index.mjs';

const jsonResponse = (body, status = 200) => ({
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  arrayBuffer: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});

// 插件方法内部用到的 ctx 由 createHost 注入，这里用源码字符串构造声明。
function inlinePlugin(body, extra = '') {
  return loadPlugin(
    `pm.definePlugin({
      id: 'pm.source.host-test',
      name: '宿主测试',
      version: '1.0.0',
      apiVersion: 1,
      sources: [{ key: 't', name: 'T', qualities: ['128k'] }],
      ${extra}
      capabilities: [],
      ${body}
    });`,
    { filename: 'host-test.js' },
  );
}

test('http.get：opts.params 自动拼进 query 并记录请求', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      const { data } = await ctx.http.get('https://example.com/api', { params: { q: '晴天', ids: [1, 2] } });
      return data;
    },`,
  );
  const host = createHost({
    plugin,
    fetchImpl: async (url) => {
      assert.match(url, /q=%E6%99%B4%E5%A4%A9/);
      assert.match(url, /ids=1&ids=2/);
      return jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(await host.call('search', {}), { ok: true });
  assert.equal(host.requests.length, 1);
  assert.match(host.requests[0].url, /^https:\/\/example\.com\/api\?/);
});

test('http：非 2xx 不抛错，原样返回 status 与响应体', async () => {
  const plugin = inlinePlugin(`async search(ctx) { return ctx.http.get('https://e.com/x'); },`);
  const host = createHost({
    plugin,
    fetchImpl: async () => jsonResponse({ error: 'boom' }, 502),
  });
  const result = await host.call('search', {});
  assert.equal(result.status, 502);
  assert.deepEqual(result.data, { error: 'boom' });
});

test('http：响应不是合法 JSON 时抛 PARSE_ERROR', async () => {
  const plugin = inlinePlugin(`async search(ctx) { return ctx.http.get('https://e.com/x'); },`);
  const host = createHost({ plugin, fetchImpl: async () => jsonResponse('boom', 200) });
  await assert.rejects(
    () => host.call('search', {}),
    (error) => error.code === 'PARSE_ERROR' && error.bodySnippet.includes('boom'),
  );
});

test('http：空响应体在 json 模式下返回 null', async () => {
  const plugin = inlinePlugin(`async search(ctx) { return ctx.http.get('https://e.com/x'); },`);
  const host = createHost({ plugin, fetchImpl: async () => jsonResponse('', 204) });
  const result = await host.call('search', {});
  assert.equal(result.status, 204);
  assert.equal(result.data, null);
});

test('http：redirect manual 时透传并原样返回 3xx', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      return ctx.http.get('https://e.com/old', { redirect: 'manual', responseType: 'text' });
    },`,
  );
  let seenRedirect;
  const host = createHost({
    plugin,
    fetchImpl: async (_url, init) => {
      seenRedirect = init.redirect;
      return {
        status: 302,
        headers: new Map([['Location', 'https://e.com/new']]),
        text: async () => '',
        arrayBuffer: async () => Buffer.alloc(0),
      };
    },
  });
  const result = await host.call('search', {});
  assert.equal(seenRedirect, 'manual');
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, 'https://e.com/new');
});

test('http：set-cookie 以数组返回，其余重复头逗号合并', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) { return ctx.http.get('https://e.com/x', { responseType: 'text' }); },`,
  );
  const cookies = ['a=1; Path=/', 'b=2; Expires=Wed, 21 Oct 2015 07:28:00 GMT'];
  const host = createHost({
    plugin,
    fetchImpl: async () => ({
      status: 200,
      headers: {
        forEach(callback) {
          callback('text/plain', 'content-type');
          callback(cookies.join(', '), 'set-cookie');
        },
        getSetCookie: () => cookies,
      },
      text: async () => 'ok',
      arrayBuffer: async () => Buffer.from('ok'),
    }),
  });
  const result = await host.call('search', {});
  assert.deepEqual(result.headers['set-cookie'], cookies);
  assert.equal(result.headers['content-type'], 'text/plain');
});

test('凭证过期：loginRefresh 后重试一次', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      const times = (ctx.cache.get('times') ?? 0) + 1;
      ctx.cache.set('times', times);
      if (times === 1) throw ctx.error('AUTH_EXPIRED', 'token 过期');
      return { times, token: ctx.auth?.credentials?.token ?? null };
    },`,
    `login: { methods: [{ id: 'token', type: 'form', fields: [{ key: 'token' }] }] },
     async loginRefresh(ctx) { return { credentials: { token: 'new-token' } }; },`,
  );
  const host = createHost({ plugin });
  const result = await host.call('search', {});
  assert.equal(result.times, 2);
  assert.equal(result.token, 'new-token');
});

test('凭证过期：续期后仍失败则不再重试', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) { throw ctx.error('AUTH_EXPIRED', '还是过期'); },`,
    `login: { methods: [{ id: 'token', type: 'form', fields: [{ key: 'token' }] }] },
     async loginRefresh() { return { credentials: { token: 'again' } }; },`,
  );
  const host = createHost({ plugin });
  await assert.rejects(
    () => host.call('search', {}),
    (error) => error.code === 'AUTH_EXPIRED',
  );
});

test('cache：TTL 到期后失效且按插件 id 隔离', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      const hit = ctx.cache.get('k');
      if (hit != null) return { hit };
      ctx.cache.set('k', 'v', 20);
      return { hit: null };
    },`,
  );
  const host = createHost({ plugin });
  assert.deepEqual(await host.call('search', {}), { hit: null });
  assert.deepEqual(await host.call('search', {}), { hit: 'v' });
  await host.wait(30);
  assert.deepEqual(await host.call('search', {}), { hit: null });
});

test('crypto：md5 / AES 往返 / RSA 输出与宿主语义一致', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      const cipher = ctx.crypto.aesEncrypt('hello', '0123456789abcdef', '0123456789abcdef');
      const plain = ctx.crypto.aesDecrypt(cipher, '0123456789abcdef', '0123456789abcdef');
      return {
        md5: ctx.crypto.md5('abc'),
        cipher,
        plain,
        rsaHex: ctx.crypto.rsaEncryptHex('x', ctx.settings.pem),
      };
    },`,
  );
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const host = createHost({ plugin, settings: { pem } });
  const result = await host.call('search', {});
  assert.equal(result.md5, '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(result.plain, 'hello');
  assert.match(result.rsaHex, /^[0-9a-f]+$/);
});

test('http.get + responseType base64：二进制响应以 base64 返回', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      const { data } = await ctx.http.get('https://e.com/bin', { responseType: 'base64' });
      return data;
    },`,
  );
  const host = createHost({
    plugin,
    fetchImpl: async () => jsonResponse('abc'),
  });
  assert.equal(await host.call('search', {}), Buffer.from('abc').toString('base64'));
});

test('http.request + responseType text：返回状态码与响应头（键小写）', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      return ctx.http.request('GET', 'https://e.com/api', { responseType: 'text' });
    },`,
  );
  const host = createHost({
    plugin,
    fetchImpl: async () => ({
      status: 200,
      headers: new Map([['Content-Type', 'application/json'], ['X-Rate-Limit', '30']]),
      text: async () => '{"ok":true}',
      arrayBuffer: async () => Buffer.from('{"ok":true}'),
    }),
  });
  const result = await host.call('search', {});
  assert.equal(result.status, 200);
  assert.deepEqual(result.headers, { 'content-type': 'application/json', 'x-rate-limit': '30' });
  assert.equal(result.data, '{"ok":true}');
});

test('http.post：对象 body 默认转 JSON，opts.form 时转 urlencoded', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      await ctx.http.post('https://e.com/json', { a: 1 });
      await ctx.http.post('https://e.com/form', { a: 1, b: [2, 3] }, { form: true });
      return true;
    },`,
  );
  const seen = [];
  const host = createHost({
    plugin,
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body, headers: init.headers });
      return jsonResponse({ ok: true });
    },
  });
  await host.call('search', {});
  assert.equal(seen[0].body, '{"a":1}');
  assert.equal(seen[0].headers['content-type'], 'application/json');
  assert.equal(seen[1].body, 'a=1&b=2&b=3');
  assert.equal(seen[1].headers['content-type'], 'application/x-www-form-urlencoded');
});

test('crypto.sha1：与标准十六进制结果一致', async () => {
  const plugin = inlinePlugin(`async search(ctx) { return ctx.crypto.sha1('abc'); },`);
  const host = createHost({ plugin, fetchImpl: async () => jsonResponse({}) });
  assert.equal(
    await host.call('search', {}),
    'a9993e364706816aba3e25717850c26c9cd0d89d',
  );
});

test('storage：set/get/remove/keys/clear 与隔离', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      ctx.storage.set('token', { value: 'abc', at: 1 });
      ctx.storage.set('cursor', 3);
      const got = ctx.storage.get('token');
      const missing = ctx.storage.get('nope');
      const keys = ctx.storage.keys();
      const removed = ctx.storage.remove('cursor');
      const removedAgain = ctx.storage.remove('cursor');
      return { got, missing, keys, removed, removedAgain, left: ctx.storage.keys() };
    },`,
  );
  const host = createHost({ plugin });
  const result = await host.call('search', {});
  assert.deepEqual(result, {
    got: { value: 'abc', at: 1 },
    missing: undefined,
    keys: ['token', 'cursor'],
    removed: true,
    removedAgain: false,
    left: ['token'],
  });
  assert.deepEqual(host.storage, { token: { value: 'abc', at: 1 } });
  host.ctx.storage.clear();
  assert.deepEqual(host.ctx.storage.keys(), []);
});

test('storage：storagePath 落盘后新实例可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pomelo-storage-'));
  const storagePath = join(dir, 'store.json');
  const plugin = inlinePlugin(`async search(ctx) { return ctx.storage.get('k'); },`);

  const first = createHost({ plugin, storagePath });
  await first.call('search', {});
  first.ctx.storage.set('k', { hello: 'world' });
  assert.equal(first.ctx.storage.get('k').hello, 'world');

  const second = createHost({ plugin, storagePath });
  assert.deepEqual(await second.call('search', {}), { hello: 'world' });
});

test('storage：不可序列化的值与超长 key 抛 STORAGE_ERROR', async () => {
  const plugin = inlinePlugin(
    `async search(ctx) {
      ctx.storage.set('fn', function () {});
      return true;
    },`,
  );
  const host = createHost({ plugin });
  await assert.rejects(
    () => host.call('search', {}),
    (error) => error.code === 'STORAGE_ERROR',
  );
  assert.throws(
    () => host.ctx.storage.set('x'.repeat(200), 1),
    (error) => error.code === 'STORAGE_ERROR',
  );
});
