// 酷狗接口所需的纯 JS 密码学/编码工具。
// 运行环境是 QuickJS：不依赖 BigInt、atob、TextEncoder、crypto 等宿主能力。

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K: number[] = (() => {
  const k: number[] = [];
  for (let i = 0; i < 64; i += 1) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  return k;
})();

function utf8Bytes(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let c = str.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const c2 = str.charCodeAt((i += 1));
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return out;
}

function wordToHexLE(word: number): string {
  let s = '';
  for (let i = 0; i < 4; i += 1) {
    const b = (word >>> (i * 8)) & 0xff;
    s += (b < 16 ? '0' : '') + b.toString(16);
  }
  return s;
}

/** 标准 MD5，返回 32 位小写 hex。 */
export function md5(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLen = bytes.length * 8;
  const msg = bytes.slice();
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  const lo = bitLen >>> 0;
  const hi = Math.floor(bitLen / 4294967296) >>> 0;
  msg.push(lo & 0xff, (lo >>> 8) & 0xff, (lo >>> 16) & 0xff, (lo >>> 24) & 0xff);
  msg.push(hi & 0xff, (hi >>> 8) & 0xff, (hi >>> 16) & 0xff, (hi >>> 24) & 0xff);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m: number[] = new Array(16);

  for (let off = 0; off < msg.length; off += 64) {
    for (let j = 0; j < 16; j += 1) {
      m[j] =
        (msg[off + j * 4] |
          (msg[off + j * 4 + 1] << 8) |
          (msg[off + j * 4 + 2] << 16) |
          (msg[off + j * 4 + 3] << 24)) >>>
        0;
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0;
      const rotated = ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))) >>> 0;
      const prevD = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
      a = prevD;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  return wordToHexLE(a0) + wordToHexLE(b0) + wordToHexLE(c0) + wordToHexLE(d0);
}

const RANDOM_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 生成指定长度的随机串（仅用于设备指纹，不要求密码学安全）。 */
export function randomString(len: number): string {
  let s = '';
  for (let i = 0; i < len; i += 1) {
    s += RANDOM_ALPHABET[Math.floor(Math.random() * RANDOM_ALPHABET.length)];
  }
  return s;
}

/** 16 进制字符串转 10 进制字符串（逐位乘 16，避免 BigInt）。 */
export function hexToDecimal(hex: string): string {
  const digits: number[] = [0];
  for (let i = 0; i < hex.length; i += 1) {
    const v = parseInt(hex[i], 16);
    if (!Number.isFinite(v)) continue;
    let carry = v;
    for (let j = 0; j < digits.length; j += 1) {
      const cur = digits[j] * 16 + carry;
      digits[j] = cur % 10;
      carry = Math.floor(cur / 10);
    }
    while (carry > 0) {
      digits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  return digits.reverse().join('') || '0';
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64ToBytes(input: string): number[] {
  const clean = input.replace(/[^A-Za-z0-9+/]/g, '');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const idx = B64_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return out;
}

function utf8Decode(bytes: number[]): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 < 0xe0) {
      const b1 = bytes[i + 1] ?? 0;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
    } else if (b0 < 0xf0) {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      const b3 = bytes[i + 3] ?? 0;
      let cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      i += 4;
    }
  }
  return out;
}

/** base64 → UTF-8 字符串（用于歌词内容解码）。 */
export function base64DecodeUtf8(input: string): string {
  return utf8Decode(base64ToBytes(input));
}

function bytesToBase64(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : B64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** base64 → 小写 16 进制（宿主 AES 输出为 base64，酷狗协议要求 hex）。 */
export function b64ToHex(input: string): string {
  return base64ToBytes(input)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 16 进制 → base64（解密前把酷狗的 hex 密文转成宿主 AES 需要的 base64）。 */
export function hexToB64(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 2) {
    bytes.push(parseInt(input.slice(i, i + 2), 16));
  }
  return bytesToBase64(bytes);
}

// ---------- 酷狗签名 ----------

// 概念版（lite）平台盐：appid 3116 / clientver 11440 全套按参考项目 platform=lite 取值。
export const ANDROID_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
export const KEY_SALT = '185672dd44712f60bb1736df5a377e82';

function stringifyParam(value: unknown): string {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

/** Android 版请求 signature：MD5(盐 + 排序后的 k=v 串 + body + 盐)。 */
export function signatureAndroid(params: Record<string, unknown>, data = ''): string {
  const paramsString = Object.keys(params)
    .sort()
    .map((key) => `${key}=${stringifyParam(params[key])}`)
    .join('');
  return md5(`${ANDROID_SALT}${paramsString}${data || ''}${ANDROID_SALT}`);
}

/** Web 端签名：MD5(web盐 + 排序 k=v 串 + data + web盐)。 */
export function signatureWeb(params: Record<string, unknown>, data = ''): string {
  const paramsString = Object.keys(params)
    .sort()
    .map((key) => `${key}=${stringifyParam(params[key])}`)
    .join('');
  return md5(`NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt${paramsString}${data || ''}NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt`);
}

/** 取链 key：MD5(hash + 盐 + appid + mid + userid)。 */
export function signKey(
  hash: string,
  mid: string,
  userid: string | number,
  appid: string | number,
): string {
  return md5(`${hash}${KEY_SALT}${appid}${mid}${userid || 0}`);
}

/** 参数 key：MD5(appid + 盐 + clientver + data)。 */
export function signParamsKey(
  data: string | number,
  appid: string | number,
  clientver: string | number,
): string {
  return md5(`${appid}${ANDROID_SALT}${clientver}${data}`);
}
