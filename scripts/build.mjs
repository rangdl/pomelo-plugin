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

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  platform: 'neutral',
  minify: true,
  legalComments: 'none',
  outfile,
  banner: { js: '/* pomelo-plugin v1 */' },
});

console.log(`[build] ${entry} -> ${outfile}`);
