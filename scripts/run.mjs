// 在 Node 里调用一个 PM v1 插件，用来脱离 App 验证接口与取链。
//
//   node scripts/run.mjs dist/kugou.js search '{"query":"晴天","type":"music","page":1}'
//   node scripts/run.mjs dist/kugou.js getMediaSource '{"track":{...},"quality":"320k"}'
//   node scripts/run.mjs dist/kugou.js getRecommend '{}' --auth auth.json --verbose
//
// 选项：
//   --settings <file|json>   插件设置（ctx.settings）
//   --auth <file|json>       已保存凭证（{ credentials, profile?, loggedAt? }）
//   --source-key <key>       ctx.sourceKey，缺省取 sources[0].key
//   --quality <token>        输出里附带请求音质，仅用于日志
//   --user-agent <ua>        覆盖默认 UA
//   --verbose                把 ctx.log 与请求记录打到 stderr
import { readFileSync } from 'node:fs';
import { createHost, loadPlugin } from '../host/index.mjs';

const argv = process.argv.slice(2);
const positional = [];
const flags = {};
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (!arg.startsWith('--')) {
    positional.push(arg);
    continue;
  }
  const name = arg.slice(2);
  const next = argv[index + 1];
  if (next != null && !next.startsWith('--')) {
    flags[name] = next;
    index += 1;
  } else {
    flags[name] = true;
  }
}

const [pluginPath, method, paramsRaw] = positional;
if (!pluginPath || !method) {
  console.error(
    '用法：node scripts/run.mjs <插件文件> <方法> [paramsJSON] [--settings file|json] [--auth file|json]',
  );
  process.exit(1);
}

const readJsonOption = (value) => {
  if (value == null || value === true) return undefined;
  const text = String(value);
  if (text.trim().startsWith('{')) return JSON.parse(text);
  return JSON.parse(readFileSync(text, 'utf8'));
};

const plugin = loadPlugin(pluginPath, { filename: pluginPath });
const settings = readJsonOption(flags.settings) ?? {};
const auth = readJsonOption(flags.auth) ?? null;
const params = paramsRaw ? JSON.parse(paramsRaw) : {};

const host = createHost({
  plugin,
  settings,
  auth,
  sourceKey: flags['source-key'] ?? plugin.sources?.[0]?.key ?? '',
  userAgent: flags['user-agent'],
});

const LOGIN_METHODS = new Set(['loginStart', 'loginAction', 'loginPoll', 'loginLogout']);

try {
  const result = LOGIN_METHODS.has(method)
    ? await host[method](params)
    : await host.call(method, params);
  if (flags.verbose) {
    for (const entry of host.logs) console.error(`[log:${entry[0]}]`, ...entry.slice(1));
    for (const entry of host.requests) {
      console.error(`[http] ${entry.method} ${entry.url}`);
    }
    if (flags.quality) console.error(`[quality] ${flags.quality}`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`✗ ${error.code ?? 'ERROR'}: ${error.message}`);
  if (error.status != null || error.bodySnippet != null) {
    console.error(`  status=${error.status ?? '-'} body=${error.bodySnippet ?? '-'}`);
  }
  if (flags.verbose) {
    for (const entry of host.logs) console.error(`[log:${entry[0]}]`, ...entry.slice(1));
    for (const entry of host.requests) {
      console.error(`[http] ${entry.method} ${entry.url}`);
    }
  }
  process.exit(2);
}
