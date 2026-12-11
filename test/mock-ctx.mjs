// 插件作者单测用的 ctx mock：HTTP 走可注入的路由表，cache 用 Map，settings 直接注入。
// 与宿主实现保持同一套形状（见 docs/plugin-format.md 第 5 节）。
//
// 行为对齐宿主的几处细节：
// - `opts.params` 由 ctx 拼进 query，插件不需要自己拼 URL；
// - 每次请求都记进 `__requests`，断言签名参数、body 时不用再自己抓；
// - 统一返回 `{ status, headers, data }`，`responseType` 决定 data 形态；
// - 对象 body 默认转 JSON，`opts.form` 时转 x-www-form-urlencoded；
// - `crypto.md5/sha1` 用 Node 实现，加密类简单抛错（单测里通常不需要真加密）。
import { createHash } from 'node:crypto';
import {
  deflateSync as zlibDeflateSync,
  inflateSync as zlibInflateSync,
} from 'node:zlib';

export function createMockCtx({
  settings = {},
  auth = null,
  sourceKey,
  host = { version: '0.0.0', platform: 'test' },
  routes = {},
  storage = null,
} = {}) {
  const logs = [];
  const requests = [];
  const cache = new Map();
  const storageData = new Map(Object.entries(storage ?? {}));

  const withParams = (url, params) => {
    if (!params || typeof params !== 'object') return String(url);
    const query = Object.keys(params)
      .filter((key) => params[key] != null)
      .map((key) => {
        const value = params[key];
        const values = Array.isArray(value) ? value : [value];
        return values
          .map((item) => `${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`)
          .join('&');
      })
      .filter(Boolean)
      .join('&');
    if (!query) return String(url);
    return `${url}${String(url).includes('?') ? '&' : '?'}${query}`;
  };

  const resolve = (method, url, opts) => {
    const base = String(url).split('?')[0];
    const key = `${method.toUpperCase()} ${url}`;
    const baseKey = `${method.toUpperCase()} ${base}`;
    // 精确匹配优先，其次忽略 query（插件会把签名参数拼进 URL）。
    const handler = routes[key] ?? routes[baseKey] ?? routes[url] ?? routes[base];
    if (typeof handler === 'function') return handler(opts);
    return { status: 200, body: {} };
  };

  const encodeForm = (fields) =>
    Object.keys(fields ?? {})
      .filter((key) => fields[key] != null)
      .map((key) => {
        const values = Array.isArray(fields[key]) ? fields[key] : [fields[key]];
        return values
          .map((item) => `${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`)
          .join('&');
      })
      .join('&');

  const asBase64 = (value) =>
    Buffer.from(typeof value === 'string' ? value : JSON.stringify(value ?? ''), 'utf8').toString(
      'base64',
    );

  const httpRequest = async (method, url, opts = {}) => {
    const responseType = opts.responseType ?? 'json';
    if (!['json', 'text', 'base64'].includes(responseType)) {
      throw new Error(`UNSUPPORTED: 不支持的 responseType：${responseType}`);
    }
    const redirect = opts.redirect ?? 'follow';
    if (!['follow', 'manual'].includes(redirect)) {
      throw new Error(`UNSUPPORTED: 不支持的 redirect：${redirect}`);
    }
    const fullUrl = withParams(url, opts.params);
    const record = {
      method: String(method).toUpperCase(),
      url: fullUrl,
      params: opts.params ?? {},
      headers: opts.headers ?? {},
      body: opts.body,
      redirect,
    };
    requests.push(record);

    let serialized = opts.body;
    if (serialized != null && typeof serialized !== 'string') {
      serialized = opts.form ? encodeForm(serialized) : JSON.stringify(serialized);
    }
    record.body = serialized;

    const { status = 200, body: resBody, text, headers = {} } = resolve(method, fullUrl, {
      ...opts,
      __record: record,
    });

    // 与宿主一致：set-cookie 原样给数组，其余头小写并用逗号合并。
    const normalizedHeaders = Object.keys(headers).reduce((out, key) => {
      const name = String(key).toLowerCase();
      const value = headers[key];
      if (name === 'set-cookie') {
        out[name] = (Array.isArray(value) ? value : [value]).map(String);
        return out;
      }
      out[name] = String(value);
      return out;
    }, {});
    const rawText = typeof text === 'string' ? text : JSON.stringify(resBody ?? '');

    let data;
    if (responseType === 'base64') {
      data = asBase64(rawText);
    } else if (responseType === 'text') {
      data = rawText;
    } else if (typeof text === 'string') {
      if (text === '') {
        data = null;
      } else {
        try {
          data = JSON.parse(text);
        } catch {
          const err = new Error('响应不是合法 JSON');
          err.code = 'PARSE_ERROR';
          err.status = status;
          err.bodySnippet = text.slice(0, 200);
          throw err;
        }
      }
    } else {
      data = resBody ?? null;
    }
    return { status, headers: normalizedHeaders, data };
  };

  return {
    settings,
    auth,
    host,
    sourceKey,
    http: {
      get: (url, opts) => httpRequest('GET', url, opts),
      post: (url, body, opts) => httpRequest('POST', url, { ...opts, body }),
      request: (method, url, opts) => httpRequest(method, url, opts),
    },
    crypto: {
      md5: (text) => createHash('md5').update(String(text), 'utf8').digest('hex'),
      sha1: (text) => createHash('sha1').update(String(text), 'utf8').digest('hex'),
      aesEncrypt() {
        throw new Error('mock-ctx 未实现 aesEncrypt，请在用例里替换 ctx.crypto');
      },
      aesDecrypt() {
        throw new Error('mock-ctx 未实现 aesDecrypt，请在用例里替换 ctx.crypto');
      },
      rsaEncrypt() {
        throw new Error('mock-ctx 未实现 rsaEncrypt，请在用例里替换 ctx.crypto');
      },
      rsaEncryptHex() {
        throw new Error('mock-ctx 未实现 rsaEncryptHex，请在用例里替换 ctx.crypto');
      },
      b64ToBytes: (dataB64) => Array.from(Buffer.from(String(dataB64), 'base64')),
      bytesToB64: (bytes) => Buffer.from(bytes).toString('base64'),
    },
    // 与宿主同语义：入参/返回值都是 base64，用 Node 的 zlib 实现。
    zlib: {
      inflate: (dataB64) => zlibInflateSync(Buffer.from(String(dataB64), 'base64')).toString('base64'),
      deflate: (dataB64) => zlibDeflateSync(Buffer.from(String(dataB64), 'base64')).toString('base64'),
      b64ToUtf8: (dataB64) => Buffer.from(String(dataB64), 'base64').toString('utf8'),
      utf8ToB64: (text) => Buffer.from(String(text), 'utf8').toString('base64'),
    },
    cache: {
      get: (key) => {
        const hit = cache.get(key);
        if (!hit) return undefined;
        if (hit.expireAt && hit.expireAt <= Date.now()) {
          cache.delete(key);
          return undefined;
        }
        return hit.value;
      },
      set: (key, value, ttlMs = 0) => {
        cache.set(key, { value, expireAt: ttlMs > 0 ? Date.now() + ttlMs : 0 });
      },
      async getOrSet(key, ttlMs, factory) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        const value = await factory();
        this.set(key, value, ttlMs);
        return value;
      },
      remove: (key) => cache.delete(key),
      clear: () => cache.clear(),
    },
    storage: {
      get: (key) => (storageData.has(key) ? structuredClone(storageData.get(key)) : undefined),
      set: (key, value) => {
        storageData.set(key, structuredClone(value));
      },
      remove: (key) => storageData.delete(key),
      keys: () => [...storageData.keys()],
      clear: () => storageData.clear(),
    },
    log: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    error(code, message, opts = {}) {
      const err = new Error(message);
      err.code = code;
      err.retryable = opts.retryable === true;
      return err;
    },
    __logs: logs,
    __requests: requests,
    __cache: cache,
    __storage: storageData,
  };
}
