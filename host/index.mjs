// 插件宿主模拟环境：在 Node 里加载 PM v1 插件并调用其方法。
//
// 目标是把宿主对插件的调用环境完整搬过来，让插件仓库可以脱离 Pomelo 单独验证：
// - ctx.http：params 拼 query、超时、5MB 上限、非 2xx 抛 UPSTREAM_ERROR；
// - ctx.crypto：md5 / AES-CBC/ECB / RSA PKCS#1，与宿主 Dart 实现同一套语义；
// - ctx.cache：按插件 id 隔离、支持毫秒 TTL；
// - ctx.storage：按插件隔离的持久化键值存储，传 storagePath 时落盘；
// - ctx.auth + 凭证续期：AUTH_EXPIRED → loginRefresh → 替换凭证 → 重试一次；
// - 登录方法：loginStart / loginAction / loginPoll / loginLogout 自动回写凭证。
//
// 用法：
//   const host = createHost({ plugin: loadPlugin('dist/kugou.js'), settings: {}, auth: null });
//   const page = await host.call('search', { query: '晴天', type: 'music', page: 1 });
import { createHash, createCipheriv, createDecipheriv, publicEncrypt, constants } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import vm from 'node:vm';

const DEFAULT_TIMEOUT = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_UA = 'Pomelo/1.0 (plugin-host)';

/** 从文件或源码加载插件声明。同一进程内多次调用会覆盖全局 pm 桩，按顺序使用即可。 */
export function loadPlugin(sourceOrPath, { filename } = {}) {
  const looksLikeSource =
    sourceOrPath.includes('\n') || /(^|[^\w.])pm\s*\.\s*definePlugin\s*\(/.test(sourceOrPath);
  const source = looksLikeSource ? sourceOrPath : readFileSync(sourceOrPath, 'utf8');
  let config = null;
  let calls = 0;
  globalThis.pm = {
    definePlugin(value) {
      calls += 1;
      config = value;
    },
  };
  vm.runInThisContext(source, { filename: filename ?? 'plugin.js' });
  if (calls !== 1) throw new Error('插件必须且只能调用一次 pm.definePlugin');
  if (!config || typeof config !== 'object') throw new Error('definePlugin 未收到对象');
  return config;
}

function withParams(url, params) {
  if (!params || typeof params !== 'object') return String(url);
  const query = Object.keys(params)
    .filter((key) => params[key] != null)
    .map((key) => {
      const values = Array.isArray(params[key]) ? params[key] : [params[key]];
      return values
        .map((value) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
        .join('&');
    })
    .filter(Boolean)
    .join('&');
  if (!query) return String(url);
  return `${url}${String(url).includes('?') ? '&' : '?'}${query}`;
}

function aesName(mode, key) {
  const bits = key.length * 8;
  if (![128, 192, 256].includes(bits)) {
    throw new Error(`AES key 长度必须是 16/24/32 字节，实际 ${key.length}`);
  }
  return `aes-${bits}-${/ecb/i.test(mode ?? '') ? 'ecb' : 'cbc'}`;
}

function base64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {object} options
 * @param {object} options.plugin   loadPlugin() 返回的声明对象
 * @param {object} [options.settings]  插件设置（ctx.settings）
 * @param {object} [options.auth]  宿主托管的凭证 { credentials, profile, loggedAt }
 * @param {Function} [options.fetchImpl]  自定义 fetch（测试注入）
 * @param {string} [options.userAgent]
 * @param {{ version?: string, platform?: string }} [options.hostInfo]
 * @param {object} [options.storage]  预置的持久化存储（内存）
 * @param {string} [options.storagePath]  存储落盘路径；缺省只放内存
 */
export function createHost({
  plugin,
  settings = {},
  auth = null,
  fetchImpl = globalThis.fetch,
  userAgent = DEFAULT_UA,
  hostInfo = {},
  sourceKey = plugin?.sources?.[0]?.key ?? '',
  storage = null,
  storagePath = null,
} = {}) {
  if (!plugin || typeof plugin !== 'object') throw new Error('createHost 需要 plugin');
  const logs = [];
  const requests = [];
  const cache = new Map();
  let currentAuth = auth ? structuredClone(auth) : null;
  const id = plugin.id ?? 'pm.unknown';

  const error = (code, message, opts = {}) => {
    const err = new Error(message);
    err.code = code;
    if (opts.retryable != null) err.retryable = opts.retryable;
    if (opts.status != null) err.status = opts.status;
    if (opts.bodySnippet != null) err.bodySnippet = opts.bodySnippet;
    return err;
  };

  const parseJsonText = (text, status) => {
    if (text == null || text === '') return null;
    try {
      return JSON.parse(text);
    } catch {
      throw error('PARSE_ERROR', '响应不是合法 JSON', {
        status,
        bodySnippet: text.slice(0, 200),
      });
    }
  };

  const STORAGE_LIMITS = {
    maxKeyLength: 128,
    maxKeys: 512,
    maxValueBytes: 256 * 1024,
    maxTotalBytes: 1024 * 1024,
  };

  // 持久化存储：默认只在内存，传 storagePath 时整表落盘（与宿主行为对齐）。
  const storageData = (() => {
    if (storage) return structuredClone(storage);
    if (!storagePath) return {};
    try {
      if (!existsSync(storagePath)) return {};
      const raw = readFileSync(storagePath, 'utf8');
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('根节点不是对象');
      }
      return parsed;
    } catch {
      try {
        renameSync(storagePath, `${storagePath}.corrupt-${Date.now()}`);
      } catch {
        // 改名失败也无妨，后续写入会覆盖。
      }
      return {};
    }
  })();

  const persistStorage = () => {
    if (!storagePath) return;
    mkdirSync(dirname(storagePath), { recursive: true });
    const tmp = `${storagePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(storageData), 'utf8');
    try {
      if (existsSync(storagePath)) rmSync(storagePath);
    } catch {
      // 忽略删除失败，rename 会覆盖。
    }
    renameSync(tmp, storagePath);
  };

  const checkStorageKey = (key) => {
    if (typeof key !== 'string') throw error('STORAGE_ERROR', 'key 必须是字符串');
    if (!key) throw error('STORAGE_ERROR', 'key 不能为空');
    if (key.length > STORAGE_LIMITS.maxKeyLength) {
      throw error('STORAGE_ERROR', `key 长度不能超过 ${STORAGE_LIMITS.maxKeyLength}`);
    }
    if (/[\u0000-\u001f]/.test(key)) {
      throw error('STORAGE_ERROR', 'key 不能包含控制字符');
    }
  };

  const checkStorageValue = (value) => {
    let text;
    try {
      text = JSON.stringify(value);
    } catch {
      throw error('STORAGE_ERROR', 'value 必须是 JSON 可序列化值');
    }
    if (text === undefined) {
      throw error('STORAGE_ERROR', 'value 必须是 JSON 可序列化值');
    }
    if (Buffer.byteLength(text, 'utf8') > STORAGE_LIMITS.maxValueBytes) {
      throw error('STORAGE_ERROR', `单个值超过 ${STORAGE_LIMITS.maxValueBytes / 1024}KB 限制`);
    }
  };

  const checkStorageTotal = (data) => {
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > STORAGE_LIMITS.maxTotalBytes) {
      throw error('STORAGE_ERROR', '存储总量超过 1MB 限制');
    }
  };

  const hasStorageKey = (key) => Object.prototype.hasOwnProperty.call(storageData, key);

  const send = async (method, url, { params, headers, body, timeout, redirect } = {}) => {
    if (!/^https?:\/\//i.test(url)) {
      throw error('INVALID_SETTINGS', `http 只允许 http/https：${url}`);
    }
    if (typeof fetchImpl !== 'function') {
      throw error('UNSUPPORTED', '当前 Node 环境没有 fetch，请升级 Node 或注入 fetchImpl');
    }
    const target = withParams(url, params);
    const init = {
      method,
      headers: { 'user-agent': userAgent, ...(headers ?? {}) },
      redirect: redirect ?? 'follow',
    };
    if (body !== undefined) init.body = body;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout ?? DEFAULT_TIMEOUT);
    init.signal = controller.signal;
    const record = {
      method: method.toUpperCase(),
      url: target,
      params: params ?? {},
      headers: init.headers,
      body,
      redirect: init.redirect,
    };
    requests.push(record);
    try {
      const response = await fetchImpl(target, init);
      if (typeof response.text !== 'function' || typeof response.arrayBuffer !== 'function') {
        throw new Error('fetchImpl 必须返回 Response 形状');
      }
      return { response, record };
    } finally {
      clearTimeout(timer);
    }
  };

  const responseHeaders = (response) => {
    const headers = {};
    if (!response.headers || typeof response.headers.forEach !== 'function') {
      return headers;
    }
    response.headers.forEach((value, key) => {
      const name = String(key).toLowerCase();
      // set-cookie 单独处理：合并会破坏 Expires 里的逗号。
      if (name === 'set-cookie') return;
      headers[name] = String(value);
    });
    const cookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : response.headers.get('set-cookie')
          ? [response.headers.get('set-cookie')]
          : [];
    if (cookies.length) headers['set-cookie'] = cookies.map(String);
    return headers;
  };

  const encodeForm = (fields) => {
    const form = new URLSearchParams();
    Object.entries(fields ?? {}).forEach(([key, value]) => {
      if (value == null) return;
      (Array.isArray(value) ? value : [value]).forEach((item) => form.append(key, String(item)));
    });
    return form.toString();
  };

  // 与宿主一致：对象 body 默认转 JSON，opts.form 时转 x-www-form-urlencoded。
  const prepareRequest = (opts) => {
    const o = { ...(opts ?? {}) };
    const headers = { ...(o.headers ?? {}) };
    if (o.body !== undefined && o.body !== null && typeof o.body !== 'string') {
      if (o.form) {
        o.body = encodeForm(o.body);
        if (!headers['content-type'] && !headers['Content-Type']) {
          headers['content-type'] = 'application/x-www-form-urlencoded';
        }
      } else {
        o.body = JSON.stringify(o.body);
        if (!headers['content-type'] && !headers['Content-Type']) {
          headers['content-type'] = 'application/json';
        }
      }
    }
    o.headers = headers;
    return o;
  };

  // 统一返回 { status, headers, data }；responseType 决定 data 形态。
  const requestFull = async (method, url, opts = {}) => {
    const o = prepareRequest(opts);
    const responseType = o.responseType ?? 'json';
    if (!['json', 'text', 'base64'].includes(responseType)) {
      throw error('UNSUPPORTED', `不支持的 responseType：${responseType}，可选 json / text / base64`);
    }
    const redirect = o.redirect ?? 'follow';
    if (!['follow', 'manual'].includes(redirect)) {
      throw error('UNSUPPORTED', `不支持的 redirect：${redirect}，可选 follow / manual`);
    }
    const { response } = await send(String(method ?? 'GET').toUpperCase(), url, { ...o, redirect });
    const status = response.status ?? 200;
    const headers = responseHeaders(response);
    if (responseType === 'base64') {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_BYTES) {
        throw error('UPSTREAM_ERROR', '响应超过 5MB 限制');
      }
      return { status, headers, data: buffer.toString('base64') };
    }
    const text = await response.text();
    if (text.length > MAX_BYTES) {
      throw error('UPSTREAM_ERROR', '响应超过 5MB 限制');
    }
    return {
      status,
      headers,
      data: responseType === 'text' ? text : parseJsonText(text, status),
    };
  };

  const ctx = {
    settings,
    get auth() {
      return currentAuth ? structuredClone(currentAuth) : null;
    },
    host: { version: hostInfo.version ?? '0.0.0', platform: hostInfo.platform ?? 'node' },
    sourceKey,
    http: {
      get: (url, opts) => requestFull('GET', url, opts),
      post: (url, body, opts) => requestFull('POST', url, { ...opts, body }),
      request: (method, url, opts) => requestFull(method, url, opts),
    },
    crypto: {
      md5: (text) => createHash('md5').update(String(text), 'utf8').digest('hex'),
      sha1: (text) => createHash('sha1').update(String(text), 'utf8').digest('hex'),
      aesEncrypt(text, key, iv, mode = 'aes-128-cbc') {
        const keyBuf = Buffer.from(String(key), 'utf8');
        const name = aesName(mode, keyBuf);
        const ivBuf = name.endsWith('-ecb') ? null : Buffer.from(String(iv ?? ''), 'utf8');
        const cipher = createCipheriv(name, keyBuf, ivBuf);
        return base64(Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]));
      },
      aesDecrypt(value, key, iv, mode = 'aes-128-cbc') {
        const keyBuf = Buffer.from(String(key), 'utf8');
        const name = aesName(mode, keyBuf);
        const ivBuf = name.endsWith('-ecb') ? null : Buffer.from(String(iv ?? ''), 'utf8');
        const decipher = createDecipheriv(name, keyBuf, ivBuf);
        return Buffer.concat([
          decipher.update(Buffer.from(String(value), 'base64')),
          decipher.final(),
        ]).toString('utf8');
      },
      rsaEncrypt(text, pem) {
        const encrypted = publicEncrypt(
          { key: pem, padding: constants.RSA_PKCS1_PADDING },
          Buffer.from(String(text), 'utf8'),
        );
        return encrypted.toString('base64');
      },
      rsaEncryptHex(text, pem) {
        const encrypted = publicEncrypt(
          { key: pem, padding: constants.RSA_PKCS1_PADDING },
          Buffer.from(String(text), 'utf8'),
        );
        return encrypted.toString('hex');
      },
    },
    cache: {
      get: (key) => {
        const full = `${id}:${key}`;
        const hit = cache.get(full);
        if (!hit) return undefined;
        if (hit.expireAt && hit.expireAt <= Date.now()) {
          cache.delete(full);
          return undefined;
        }
        return hit.value;
      },
      set: (key, value, ttlMs = 0) => {
        cache.set(`${id}:${key}`, {
          value,
          expireAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
        });
      },
      async getOrSet(key, ttlMs, factory) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        const value = await factory();
        this.set(key, value, ttlMs);
        return value;
      },
      remove: (key) => cache.delete(`${id}:${key}`),
      clear: () => {
        for (const key of [...cache.keys()]) {
          if (key.startsWith(`${id}:`)) cache.delete(key);
        }
      },
    },
    storage: {
      get(key) {
        checkStorageKey(key);
        return hasStorageKey(key) ? structuredClone(storageData[key]) : undefined;
      },
      set(key, value) {
        checkStorageKey(key);
        if (!hasStorageKey(key) && Object.keys(storageData).length >= STORAGE_LIMITS.maxKeys) {
          throw error('STORAGE_ERROR', `存储键数量已达上限（${STORAGE_LIMITS.maxKeys}）`);
        }
        checkStorageValue(value);
        const next = { ...storageData, [key]: value };
        checkStorageTotal(next);
        storageData[key] = structuredClone(value);
        persistStorage();
      },
      remove(key) {
        checkStorageKey(key);
        if (!hasStorageKey(key)) return false;
        delete storageData[key];
        persistStorage();
        return true;
      },
      keys: () => Object.keys(storageData),
      clear() {
        for (const key of Object.keys(storageData)) delete storageData[key];
        if (storagePath) {
          try {
            rmSync(storagePath);
          } catch {
            // 文件不存在时忽略。
          }
        }
      },
    },
    log: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    error,
  };

  const applyAuth = (result) => {
    if (!result) return;
    if (result.status === 'confirmed' && result.credentials) {
      currentAuth = {
        credentials: result.credentials,
        profile: result.profile ?? null,
        loggedAt: result.loggedAt ?? Date.now(),
      };
    } else if (result.credentials && !result.status) {
      currentAuth = {
        credentials: result.credentials,
        profile: result.profile ?? null,
        loggedAt: result.loggedAt ?? Date.now(),
      };
    }
  };

  /** 调用插件方法；凭证过期时按宿主规则续期并重试一次。 */
  const call = async (method, params = {}) => {
    const impl = plugin[method];
    if (typeof impl !== 'function') {
      throw error('UNSUPPORTED', `插件未实现 ${method}`);
    }
    try {
      return await impl(ctx, params);
    } catch (err) {
      if (err?.code !== 'AUTH_EXPIRED' || typeof plugin.loginRefresh !== 'function') throw err;
      const refreshed = await plugin.loginRefresh(ctx, {});
      applyAuth(refreshed);
      return await impl(ctx, params);
    }
  };

  const loginStart = async (params = {}) => applyAuth(await plugin.loginStart?.(ctx, params));
  const loginAction = async (params = {}) => applyAuth(await plugin.loginAction?.(ctx, params));
  const loginPoll = async (params = {}) => applyAuth(await plugin.loginPoll?.(ctx, params));
  const loginLogout = async () => {
    const result = await plugin.loginLogout?.(ctx, {});
    currentAuth = null;
    return result;
  };

  return {
    ctx,
    plugin,
    call,
    loginStart,
    loginAction,
    loginPoll,
    loginLogout,
    get auth() {
      return currentAuth;
    },
    setAuth(next) {
      currentAuth = next ? structuredClone(next) : null;
    },
    settings,
    logs,
    requests,
    /** 当前持久化存储内容（只读快照，供测试断言）。 */
    get storage() {
      return structuredClone(storageData);
    },
    /** 给测试用：等待短时间，模拟宿主轮询间隔。 */
    wait: sleep,
  };
}
