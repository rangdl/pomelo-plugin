// 网易云 eapi 所需的纯 JS 编解码工具。
// 加密算法本身由宿主 ctx.crypto 提供（AES-128-ECB / MD5），这里只做 base64 ↔ hex 转换。

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64 → 字节数组。QuickJS 不保证有 atob，这里纯 JS 实现。 */
function base64ToBytes(input: string): number[] {
  const clean = String(input || '').replace(/[\s=]+/g, '');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = B64_ALPHABET.indexOf(clean[i]);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return out;
}

/**
 * base64 → 大写 hex。
 * eapi 的 params 必须是密文的 hex 大写形式；宿主 aesEncrypt 返回的是 base64。
 */
export function b64ToHexUpper(input: string): string {
  return base64ToBytes(input)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

/** 生成长度为 len 的随机十六进制串（设备号用）。 */
export function randomHex(len: number): string {
  let out = '';
  for (let i = 0; i < len; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}
