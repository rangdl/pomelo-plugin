import { readFileSync } from 'node:fs';

import { build } from 'esbuild';

// Pomelo 插件格式 v1 构建配置。
// 运行时为 QuickJS-NG 0.14.0：语法下限 es2020，产物必须是单文件纯脚本。
//
// 用法：
//   node scripts/build.mjs          → src/index.ts      -> dist/plugin.js
//   node scripts/build.mjs kugou    → src/kugou/index.ts -> dist/kugou.js
const name = process.argv[2] || '';
const entry = name ? `src/${name}/index.ts` : 'src/index.ts';
const outfile = name ? `dist/${name}.js` : 'dist/plugin.js';

/**
 * 从入口文件里读插件自己声明的版本号。
 *
 * 版本号在 `pm.definePlugin({ version: '1.2.3' })` 里，是运行期才执行的字面量，
 * 构建时读不到。这里按源码文本取第一个 `version:` 字段——入口文件的 definePlugin
 * 调用一定在文件末尾、且是唯一的版本声明。
 *
 * 读不到就报错退出：banner 里印一个过期版本号比不印更糟，会让人误判装的是哪一版。
 */
function readPluginVersion(file) {
  const source = readFileSync(file, 'utf8');
  const match = /\bversion:\s*['"]([^'"]+)['"]/.exec(source);
  if (!match) {
    throw new Error(`无法从 ${file} 解析插件版本号（找不到 version: 'x.y.z'）`);
  }
  return match[1];
}

const version = readPluginVersion(entry);

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  platform: 'neutral',
  minify: true,
  legalComments: 'none',
  outfile,
  banner: { js: `/* pomelo-plugin v1 | ${version} */` },
});

console.log(`[build] ${entry} -> ${outfile} (v${version})`);
