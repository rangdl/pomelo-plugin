// 插件作者单测用的 ctx mock：HTTP 走可注入的路由表，cache 用 Map，settings 直接注入。
// 与宿主实现保持同一套形状（见 docs/plugin-format.md 第 5 节）。

export function createMockCtx({
  settings = {},
  auth = null,
  sourceKey,
  host = { version: '0.0.0', platform: 'test' },
  routes = {},
} = {}) {
  const logs = [];
  const cache = new Map();

  const resolve = (method, url, opts) => {
    const base = String(url).split('?')[0];
    const key = `${method.toUpperCase()} ${url}`;
    const baseKey = `${method.toUpperCase()} ${base}`;
    // 精确匹配优先，其次忽略 query（插件会把签名参数拼进 URL）。
    const handler = routes[key] ?? routes[baseKey] ?? routes[url] ?? routes[base];
    if (typeof handler === 'function') return handler(opts);
    return { status: 200, body: {} };
  };

  const request = async (method, url, opts = {}) => {
    const { status, body, text } = resolve(method, url, opts);
    if (status < 200 || status >= 300) {
      const err = new Error(`HTTP ${status}`);
      err.code = 'UPSTREAM_ERROR';
      err.status = status;
      err.bodySnippet = String(text ?? JSON.stringify(body ?? '')).slice(0, 200);
      throw err;
    }
    if (typeof text === 'string') return text;
    return body;
  };

  return {
    settings,
    auth,
    host,
    sourceKey,
    http: {
      getJson: (url, opts) => request('GET', url, opts),
      getText: async (url, opts) => {
        const r = await request('GET', url, opts);
        return typeof r === 'string' ? r : JSON.stringify(r);
      },
      postJson: (url, body, opts) => request('POST', url, { ...opts, body }),
      postForm: (url, fields, opts) => request('POST', url, { ...opts, body: fields }),
      request,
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
    __cache: cache,
  };
}
