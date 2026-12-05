// PM v1 插件产物自检：只依赖本仓库文档与类型，不读取宿主源码。
//
//   node scripts/check.mjs                      # 检查 dist/ 下全部产物
//   node scripts/check.mjs dist/kugou.js        # 检查指定文件
//   node scripts/check.mjs dist/kugou.js --live # 再按声明能力真实调用一遍
//
// 校验项对应 docs/plugin-format.md：声明字段、版本格式、更新地址、
// 音质档位、权限声明、能力分组与真实导出是否一致、登录声明是否完整。
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { runLive } from './live.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const API_VERSION_RE = /^\d+\.\d+\.\d+$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const QUALITIES = new Set(['128k', '320k', 'flac', 'flac24bit']);
const SEARCH_TYPES = new Set(['music', 'sheet', 'artist', 'album']);
const LOGIN_TYPES = new Set(['qr', 'form', 'oauth']);
// 权限：插件向宿主索要的资源。
const PERMISSIONS = new Set(['network', 'cache', 'storage', 'auth']);
// 能力：功能分组 → 组内方法。组内实现任意一个即可声明该能力。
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
const KNOWN_CAPABILITIES = new Set(Object.keys(CAPABILITY_METHODS));
// 14 个标准方法（docs/plugin-format.md §6）。
const STANDARD_METHODS = [
  'search',
  'getMediaSource',
  'getLyric',
  'getMusicInfo',
  'getMusicComments',
  'getTopLists',
  'getTopListDetail',
  'getRecommendSheetTags',
  'getRecommendSheetsByTag',
  'getMusicSheetInfo',
  'getArtistWorks',
  'getAlbumInfo',
  'importMusicSheet',
  'importMusicItem',
];
const OPTIONAL_METHODS = [
  'getRecommend',
  'reportPlay',
  'loginStart',
  'loginAction',
  'loginPoll',
  'loginLogout',
  'loginRefresh',
];
const KNOWN_METHODS = new Set([...STANDARD_METHODS, ...OPTIONAL_METHODS]);
// 最小可用插件：至少能搜、能取链。
const REQUIRED_METHODS = ['search', 'getMediaSource'];

function loadPlugin(file) {
  let config = null;
  let calls = 0;
  globalThis.pm = {
    definePlugin(value) {
      calls += 1;
      config = value;
    },
  };
  vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file });
  if (calls !== 1) throw new Error('必须且只能调用一次 pm.definePlugin');
  if (!config || typeof config !== 'object') throw new Error('definePlugin 未收到对象');
  return config;
}

function checkFile(file) {
  const errors = [];
  const warnings = [];
  const fail = (message) => errors.push(message);
  const warn = (message) => warnings.push(message);

  let config;
  try {
    config = loadPlugin(file);
  } catch (error) {
    return { file, errors: [`加载失败：${error.message}`], warnings, config: null };
  }

  if (
    typeof config.apiVersion !== 'string' ||
    !API_VERSION_RE.test(config.apiVersion)
  ) {
    fail(`apiVersion 必须是三段式版本号，实际 ${config.apiVersion}`);
  }
  if (typeof config.name !== 'string' || !config.name.trim()) fail('name 不能为空');
  if (typeof config.author !== 'string' || !config.author.trim()) {
    fail('author 不能为空（插件身份由 name:author 推导）');
  }
  if (typeof config.version !== 'string' || !VERSION_RE.test(config.version)) {
    fail(`version 必须是 x.y.z，实际 ${config.version}`);
  }
  if (typeof config.description !== 'string' || !config.description.trim()) {
    warn('description 为空，插件列表会缺少介绍');
  }

  // 更新信息：地址必须是可公开直链的 https .js；GitHub raw 只是仓库默认约定。
  if (config.update != null) {
    const update = config.update;
    if (typeof update !== 'object') {
      fail('update 必须是对象');
    } else {
      if (typeof update.url !== 'string' || !/^https:\/\//.test(update.url)) {
        fail(`update.url 必须是 https 地址，实际 ${update.url}`);
      } else if (!update.url.endsWith('.js')) {
        fail('update.url 必须指向 .js 产物');
      } else if (!update.url.startsWith('https://raw.githubusercontent.com/')) {
        warn('update.url 不是 GitHub raw 地址（仓库默认约定，需自行保证可公开直链）');
      }
      if (typeof update.log !== 'string' || !update.log.trim()) {
        fail('声明了 update 就必须写 update.log（宿主更新弹窗展示）');
      }
    }
  }

  // 音源声明。
  if (!Array.isArray(config.sources) || config.sources.length === 0) {
    fail('sources 不能为空');
  } else {
    const keys = new Set();
    config.sources.forEach((source, index) => {
      if (!source || typeof source !== 'object') {
        fail(`sources[${index}] 必须是对象`);
        return;
      }
      if (typeof source.key !== 'string' || !source.key.trim()) {
        fail(`sources[${index}].key 不能为空`);
      } else if (keys.has(source.key)) {
        fail(`sources key 重复：${source.key}`);
      } else {
        keys.add(source.key);
      }
      if (typeof source.name !== 'string' || !source.name.trim()) {
        fail(`sources[${index}].name 不能为空`);
      }
      if (!Array.isArray(source.qualities) || source.qualities.length === 0) {
        fail(`sources[${index}].qualities 不能为空`);
      } else {
        for (const quality of source.qualities) {
          if (!QUALITIES.has(quality)) {
            fail(`未知音质档位 ${quality}（只允许 ${[...QUALITIES].join(' / ')}）`);
          }
        }
      }
      if (source.idSpace != null && !['shared', 'isolated'].includes(source.idSpace)) {
        fail(`sources[${index}].idSpace 只能是 shared 或 isolated`);
      }
    });
  }

  if (config.searchTypes != null) {
    if (!Array.isArray(config.searchTypes) || config.searchTypes.length === 0) {
      fail('searchTypes 必须是非空数组');
    } else {
      for (const type of config.searchTypes) {
        if (!SEARCH_TYPES.has(type)) fail(`未知搜索类型 ${type}`);
      }
    }
  }
  if (
    config.defaultSearchType != null &&
    !(config.searchTypes ?? []).includes(config.defaultSearchType)
  ) {
    fail(`defaultSearchType ${config.defaultSearchType} 不在 searchTypes 内`);
  }

  // 权限与能力声明必须与真实导出一致。
  const exported = new Set(
    Object.keys(config).filter((key) => typeof config[key] === 'function'),
  );
  if (config.permissions != null) {
    if (!Array.isArray(config.permissions)) {
      fail('permissions 必须是数组');
    } else {
      for (const permission of config.permissions) {
        if (!PERMISSIONS.has(permission)) {
          fail(`permissions 含未知权限 ${permission}`);
        }
      }
    }
  }
  if (!Array.isArray(config.capabilities) || config.capabilities.length === 0) {
    fail('capabilities 必须是非空数组');
  } else {
    for (const capability of config.capabilities) {
      const methods = CAPABILITY_METHODS[capability];
      if (!methods) {
        fail(`capabilities 含未知能力 ${capability}`);
        continue;
      }
      if (!methods.some((method) => typeof config[method] === 'function')) {
        fail(`能力 ${capability} 需要实现 ${methods.join(' / ')} 之一`);
      }
    }
    for (const method of exported) {
      if (!KNOWN_METHODS.has(method)) {
        warn(`导出了自定义方法 ${method}（宿主不会识别）`);
        continue;
      }
      const covered = config.capabilities.some((capability) =>
        (CAPABILITY_METHODS[capability] || []).includes(method),
      );
      if (!covered) warn(`实现了 ${method}，但没有任何能力分组覆盖它`);
    }
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof config[method] !== 'function') fail(`缺少必需方法 ${method}`);
  }

  // 登录声明。
  if (config.login != null) {
    const login = config.login;
    if (!Array.isArray(login.methods) || login.methods.length === 0) {
      fail('login.methods 必须是非空数组');
    } else {
      login.methods.forEach((method, index) => {
        if (!method || typeof method !== 'object') {
          fail(`login.methods[${index}] 必须是对象`);
          return;
        }
        if (typeof method.id !== 'string' || !method.id.trim()) {
          fail(`login.methods[${index}].id 不能为空`);
        }
        if (!LOGIN_TYPES.has(method.type)) {
          fail(`login.methods[${index}].type 只能是 qr / form / oauth`);
        }
        if (method.type === 'form' && !Array.isArray(method.fields)) {
          fail(`login.methods[${index}] 是 form 但缺少 fields`);
        }
        if (method.type === 'form' && Array.isArray(method.fields)) {
          for (const field of method.fields) {
            if (!field || typeof field.key !== 'string' || !field.key.trim()) {
              fail(`login.methods[${index}].fields 含缺少 key 的字段`);
            }
          }
        }
      });
    }
    if (typeof config.loginStart !== 'function') fail('声明了 login 但缺少 loginStart');
    if (typeof config.loginPoll !== 'function') fail('声明了 login 但缺少 loginPoll');
    if (typeof config.loginLogout !== 'function') fail('声明了 login 但缺少 loginLogout');
    if (typeof config.loginRefresh !== 'function') warn('未实现 loginRefresh，凭证过期只能重新登录');
  }

  // 可选方法如果实现，返回状态值必须落在规范集合内（静态可查的只有声明部分）。
  if (typeof config.getRecommend === 'function' && !config.capabilities?.includes('recommend')) {
    fail('实现了 getRecommend，但 capabilities 未声明 recommend');
  }
  if (typeof config.reportPlay === 'function' && !config.capabilities?.includes('report')) {
    fail('实现了 reportPlay，但 capabilities 未声明 report');
  }

  return { file, errors, warnings, config };
}

const USAGE = `用法：
  node scripts/check.mjs [文件...]            静态检查（缺省扫描 dist/）
  node scripts/check.mjs <文件> --live        静态 + 动态检查（真实调用声明能力）
      --delay <ms>      每次调用间隔，默认 800
      --query <词>      动态检查用的搜索词，默认「晴天」
      --auth <file|json>    已登录凭证
      --settings <file|json> 插件设置
      --allow-write     执行 reportPlay 这类写入方法`;

const readJson = (value) => {
  if (value == null) return null;
  const text = String(value);
  if (text.trim().startsWith('{')) return JSON.parse(text);
  return JSON.parse(readFileSync(text, 'utf8'));
};

const args = process.argv.slice(2);
const flags = {
  live: false,
  delay: 800,
  query: '晴天',
  auth: null,
  settings: {},
  allowWrite: false,
};
const fileArgs = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (!arg.startsWith('--')) {
    fileArgs.push(arg);
    continue;
  }
  const name = arg.slice(2);
  const take = () => {
    const value = args[index + 1];
    if (value == null || value.startsWith('--')) throw new Error(`${name} 缺少参数`);
    index += 1;
    return value;
  };
  if (name === 'live') flags.live = true;
  else if (name === 'allow-write') flags.allowWrite = true;
  else if (name === 'delay') flags.delay = Number(take());
  else if (name === 'query') flags.query = take();
  else if (name === 'auth') flags.auth = readJson(take());
  else if (name === 'settings') flags.settings = readJson(take()) ?? {};
  else if (name === 'help') {
    console.log(USAGE);
    process.exit(0);
  } else {
    console.error(`未知参数 --${name}\n\n${USAGE}`);
    process.exit(1);
  }
}

const targets = fileArgs.length
  ? fileArgs.map((item) => path.resolve(item))
  : readdirSync(path.join(root, 'dist'))
      .filter((name) => name.endsWith('.js'))
      .map((name) => path.join(root, 'dist', name));

if (targets.length === 0) {
  console.error('没有找到可检查的产物；先执行 npm run build');
  process.exit(1);
}

let failed = 0;
if (flags.live && targets.length !== 1) {
  console.error('--live 需要且只能指定一个插件产物，例如：node scripts/check.mjs dist/kugou.js --live');
  process.exit(1);
}
for (const file of targets) {
  const { errors, warnings, config } = checkFile(file);
  const label = path.relative(root, file).replace(/\\/g, '/');
  if (errors.length === 0) {
    console.log(`✓ ${label}`);
  } else {
    failed += 1;
    console.log(`✗ ${label}`);
    for (const error of errors) console.log(`  - ${error}`);
  }
  for (const warning of warnings) console.log(`  ! ${warning}`);

  if (flags.live) {
    if (errors.length > 0) {
      console.log('  跳过动态检查：静态检查未通过');
      continue;
    }
    console.log('');
    const result = await runLive(config, {
      file: label,
      delay: flags.delay,
      query: flags.query,
      auth: flags.auth,
      settings: flags.settings,
      allowWrite: flags.allowWrite,
    });
    if (result.failed > 0) failed += 1;
  }
}

if (failed > 0) {
  console.error(`\n${failed} 个产物未通过检查`);
  process.exit(1);
}
console.log('\n全部产物通过检查');
