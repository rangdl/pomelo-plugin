// 酷狗扫码登录工具：拿到可填入插件的 token / userid。
//
// 用法：node scripts/kg-login.mjs
// 扫描输出的二维码（酷狗 App）并在手机上确认，脚本会把 token、userid 打印出来。
//
// 接口与签名对齐 KuGouMusicApi 的 login_qr_key / login_qr_create / login_qr_check。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const SRCAPPID = 2919;
// 概念版（lite）平台：appid 3116 / clientver 11440。
const APPID = 3116;
const CLIENTVER = 11440;
const DEV = Math.random().toString(36).slice(2, 12).toUpperCase().padEnd(10, 'A');

function webSignature(params, data = '') {
  const str = Object.keys(params)
    .map((k) => `${k}=${params[k]}`)
    .sort()
    .join('');
  return md5(`${WEB_SALT}${str}${data}${WEB_SALT}`);
}

function query(params) {
  return Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');
}

async function getJson(url, params) {
  const res = await fetch(`${url}?${query(params)}`, {
    headers: { 'User-Agent': ANDROID_UA },
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`响应不是 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
}

function baseParams(appid) {
  return {
    dfid: '-',
    mid: 'undefined',
    uuid: '-',
    appid,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1. 申请二维码 key
const keyParams = {
  ...baseParams(1001),
  type: 1,
  plat: 4,
  qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${APPID}&`,
  srcappid: SRCAPPID,
};
keyParams.signature = webSignature(keyParams);
const keyBody = await getJson('https://login-user.kugou.com/v2/qrcode', keyParams);
const qrcode = keyBody?.data?.qrcode;
if (!qrcode) throw new Error(`获取二维码失败：${JSON.stringify(keyBody).slice(0, 300)}`);

// 2. 保存二维码图片，方便扫码
const img = keyBody?.data?.qrcode_img || '';
const png = img.startsWith('data:image') ? img.slice(img.indexOf(',') + 1) : '';
const file = path.join(os.tmpdir(), 'kugou-login-qrcode.png');
if (png) {
  fs.writeFileSync(file, Buffer.from(png, 'base64'));
  console.log(`二维码图片：${file}`);
}
console.log('请用酷狗 App 扫码，然后在手机上确认登录（5 分钟内有效）...');

// 3. 轮询扫码状态：0 过期 / 1 等待扫码 / 2 待确认 / 4 成功
let lastStatus = -1;
for (let i = 0; i < 150; i += 1) {
  await sleep(2000);
  const checkParams = { ...baseParams(APPID), plat: 4, appid: APPID, srcappid: SRCAPPID, qrcode, dev: DEV };
  checkParams.signature = webSignature(checkParams);
  const body = await getJson('https://login-user.kugou.com/v2/get_userinfo_qrcode', checkParams);
  const status = body?.data?.status;

  if (status !== lastStatus) {
    lastStatus = status;
    if (status === 1) console.log('等待扫码...');
    if (status === 2) console.log('已扫码，请在手机上点确认...');
  }

  if (status === 4) {
    console.log('\n登录成功，把下面两项填进插件设置：');
    console.log(`token  = ${body.data.token}`);
    console.log(`userid = ${body.data.userid}`);
    process.exit(0);
  }
  if (status === 0) {
    console.log('二维码已过期，请重新运行脚本。');
    process.exit(1);
  }
}
console.log('等待超时，请重新运行脚本。');
process.exit(1);
