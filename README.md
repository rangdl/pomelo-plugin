# Pomelo 插件模板（PM v1）

按 [docs/plugin-format.md](./docs/plugin-format.md) 实现的单文件插件模板。产物只有一个
`dist/plugin.js`，直接导入 Pomelo 即可。仓库内置三个平台实现：`src/kugou/` 酷狗音乐、
`src/kugou-concept/` 酷狗概念版、`src/netease/` 网易云音乐，各自独立构建、代码互不引用。

## 环境要求

- Node.js 18+
- 不需要 Flutter 环境

## 开始

```bash
cd modules/plugin-template
npm ci            # 首次或依赖变更后
npm run build     # 产出 dist/plugin.js
npm test          # 用 mock ctx 跑声明与基础能力
```

## 改写插件

1. `src/index.ts` 顶部的 `pm.definePlugin({...})`：改 `id` / `name` / `version` / `sources`。
   - `id` 必须是 `pm.` 开头的反向域名形式，发布后不可变。
   - `sources[].key` 是完全自定义的音源标识；声明 `idSpace: 'shared'` 表示与其它
     声明同 key 且同为 shared 的插件共享曲目身份。
2. 方法签名统一 `(ctx, params)`，返回值按规范：
   - 分页一律 `{ items, hasMore }`；
   - `Track.duration` 单位秒；
   - 歌词一律 LRC 文本。
3. 只把真正实现的方法写进 `capabilities`，宿主只开放声明过的入口。
4. 网络请求一律走 `ctx.http`；临时数据放 `ctx.cache`，需要跨重启保留的数据放 `ctx.storage`；失败用 `ctx.error(code, msg)`。
   初始化不要放顶层副作用，放到首次调用里并缓存（见规范第 7 节）。

## 内置示例：酷狗音乐 / 酷狗概念版 / 网易云音乐

每个插件各自完整实现，目录、代码、平台参数都独立，互不引用：

| 插件 | 目录 | id | 平台参数 | 产物 |
|---|---|---|---|---|
| 酷狗音乐 | `src/kugou/` | `pm.source.kugou` | 标准版（appid 1005 / clientver 20489） | `dist/kugou.js` |
| 酷狗概念版 | `src/kugou-concept/` | `pm.source.kugou-concept` | lite（appid 3116 / clientver 11440） | `dist/kugou-concept.js` |
| 网易云音乐 | `src/netease/` | `pomelo`；名称 + 作者推导 | 明文接口 + eapi（AES-128-ECB） | `dist/netease.js` |

```bash
npm run build:kugou     # 产出 dist/kugou.js 与 dist/kugou-concept.js
npm run test:kugou      # 构建并用 mock ctx 跑单测
npm run build:netease   # 产出 dist/netease.js
npm run test:netease    # 构建并跑网易云单测
```

- 三个插件目录结构相同（`index.ts` / `api.ts` / `crypto.ts`），修改其中一个不会影响其余；
  平台相关的 appid、签名盐、RSA 公钥、登录密钥、tracker 分页参数都硬编码在各自实现里。
- 酷狗两个插件的 source key 都是 `kg`（`idSpace: 'shared'`，曲目 id 用 hash），二者共享曲目身份；
  网易云用用户指定的 `wy`（同样 `idSpace: 'shared'`）。以下条目描述酷狗实现。
- `crypto.ts`：纯 JS 的 MD5、Base64 解码、签名算法，不依赖宿主或 BigInt。
- `api.ts`：接口层。搜索/榜单/歌手/专辑/歌单详情/歌词走免签名接口；网关接口使用各自平台的参数与签名盐。
- 已实现全部 14 个标准能力：搜索（music/sheet/artist/album）、取链、歌词、歌曲详情、评论、榜单、
  榜单详情、推荐歌单分类与列表、歌单详情、歌手作品、专辑详情、导入歌曲、导入歌单。
- 可选能力：
  - 登录：扫码 / 短信 / 账号密码 / token 四种方式，统一走
    `loginStart / loginAction / loginPoll / loginLogout / loginRefresh`；凭证由宿主托管，插件只读 `ctx.auth`。
  - 推荐位：`getRecommend` 返回「每日推荐 / 最近收听 / 我的歌单」，详情复用 `getMusicSheetInfo`
    （伪 id `recom` / `history` / `pl:<id>`）。
  - 播放上报：`reportPlay` 把播放写入酷狗「最近收听」。
  - 榜单分组：`getTopLists` 返回 `TopListGroup[]`。
- 取链顺序：登录态 `/song/url/auth` 三步链（`/v1/user_verify` → `/v1/authorization` →
  `/tracker/v5/url`）→ `/v6/priv_url` → `/v5/url` → `m.kugou.com/getSongInfo.php`（免签名 128k）。
  未登录也能播放免费歌曲，会员曲目/高音质才依赖 `token` 与 `vip_token`。

### 网易云音乐（`src/netease/`）

- 两条链路：**明文接口**负责搜索（music/artist/album/sheet）、歌词、歌单、专辑、榜单、推荐；
  **eapi** 负责取链与扫码登录（AES-128-ECB + MD5 拼接，`ctx.crypto` 足够，无需 RSA）。
- 取链按 `hires → lossless → exhigh → standard` 降档，实际音质按响应里的 `level` / `br` 声明，
  不按请求档位伪造；VIP/无版权时返回 `null` 交给宿主换源。
- 扫码登录走 `login/qrcode/unikey` 与 `client/login`，从响应 `set-cookie` 取 `MUSIC_U`；
  `loginRefresh` 调 `nuser/account/get` 校验并刷新昵称/头像。
- 不做评论：需要额外加密，收益低。

## 开发约定

- 每个插件维护自己的版本号（`src/<plugin>/index.ts` 的 `version`），与 App 或本仓库
  `package.json` 的版本无关；每次修改插件都必须升该版本号。
- 升版本时必须同时更新同文件 `update.log`（本次更新说明）。宿主检测到新版本后，
  会在更新弹窗里把这段说明展示给用户。
- 禁止只改代码不升版本、不写更新说明；发布 `dist/` 前先确认版本与 `update.log` 已同步。
- 插件的 `update.url` 必须是可公开直链的 `https` `.js` 地址。仓库默认约定用 GitHub raw
  （`https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/dist/<file>.js`），
  也可以用自建对象存储；不要用 gh-proxy 这类会插入中间页的代理。
- 发布前先跑对应插件的自检：`npm run check:demo` / `check:kugou` / `check:kugou-concept`，
  或直接 `node scripts/check.mjs dist/<file>.js`。校验声明字段、id/版本格式、音质档位、
  `update.log`、`capabilities` 与真实导出是否一致、登录声明是否完整。CI 里也应跑这一条。

## 独立开发（不读宿主源码）

本仓库自带规范、类型、构建脚本、宿主模拟环境与自检命令，目标是**不打开 Pomelo 仓库**也能写出并验证插件：

- 契约：[docs/plugin-format.md](docs/plugin-format.md)，字段、方法签名、登录流程、错误码、更新规则都在里面。
- 类型：`src/types.ts`（`PluginCtx` / `PluginConfig` / `Track` / `Page` 等），新建插件直接 `import type`。
- 构建：`node scripts/build.mjs <目录名>`，固定 es2020 / iife / 单文件，产物在 `dist/`。
- 宿主模拟环境：[host/index.mjs](host/index.mjs)。加载 `dist` 产物后直接调用任意方法，`ctx` 与宿主同形：
  `http`（axios 风格 `get/post/request`，统一返回 `{ status, headers, data }`，params 拼 query、20s 超时、5MB 上限、不按状态码抛错、`redirect` 可设 `manual`、`set-cookie` 为数组）、
  `crypto`（MD5 / SHA-1 / AES-CBC/ECB / RSA PKCS#1）、`cache`（按插件 id 隔离 + TTL）、
  `storage`（持久化 KV，默认内存，传 `storagePath` 时落盘）、
  `auth` 与 `AUTH_EXPIRED → loginRefresh → 重试一次`。
- 命令行：`node scripts/run.mjs <file> <method> '<json>' [--settings file] [--auth file] [--verbose]`，例如：

  ```bash
  npm run host -- dist/kugou.js search '{"query":"晴天","type":"music","page":1}'
  npm run host -- dist/kugou.js getMediaSource '{"track":{...},"quality":"320k"}' --auth auth.json --verbose
  ```

- 自检：`node scripts/check.mjs dist/<file>.js` 一次只校验一个插件。
- 动态自检：`node scripts/check.mjs dist/<file>.js --live`。按 `capabilities` 的声明顺序真实调用接口，
  每次调用间隔 `--delay`（默认 800ms）防限流；未登录时受限方法记 skip，`reportPlay` 需 `--allow-write`，
  登录方法固定跳过。已登录想验证会员取链时加 `--auth auth.json`。
- 单测：`test/mock-ctx.mjs`（轻量路由 mock）与 `test/host.test.mjs`（宿主环境契约）。
  宿主环境用 `node --test test/host.test.mjs` 或 `npm test` 验证。

推荐流程：`npm run build` → `npm run check:<plugin>` → `node --test` → `npm run check:<plugin> -- --live` 跑真实接口 → 安装到 App 用账号实测。

## 常见坑

- **音质档位**：PM 插件收到的是 `128k` / `320k` / `flac` / `flac24bit`，不是 MusicFree 的
  `low` / `standard` / `high` / `super`，不要再做那套映射。
- **时长单位**：`Track.duration` 是**秒**；接口返回毫秒时要 `/1000`。
- **歌手字段**：用 `artists: string[]`，不是 `artist` / `singer`；专辑用 `album` 对象。
- **登录态静默**：未登录时列表类方法返回空数组或省略条目即可，不要在
  `getRecommend` / `getTopLists` 里抛 `AUTH_REQUIRED`。只有 `getMediaSource`、
  `getLyric` 这类用户明确操作的方法才适合抛。
- **凭证失效**：接口返回 token 失效时抛 `ctx.error('AUTH_EXPIRED', ...)`，宿主会调用
  `loginRefresh` 换新凭证并重试一次；不要自己清空凭证或把用户踢回登录页。
- **缓存键**：`ctx.cache` 已按插件 id 隔离，不需要自己加前缀；缓存的 TTL 用毫秒。需要跨重启保留的数据（如游标、最近一次选择）用 `ctx.storage`，它写入即落盘，同样按插件隔离。
- **能力声明**：`capabilities` 必须与导出方法一致；宿主展示能力时以实际导出为准，
  漏写会导致声明与实际不一致（`npm run check` 会报错）。

## 安装到 App

设置 → 插件管理 → 从文件安装，选择 `dist/netease.js`（网易云音乐）、`dist/kugou.js`（酷狗音乐）
或 `dist/kugou-concept.js`（酷狗概念版）。插件身份由 `name` + `author` 推导，重复导入同一
身份视为更新，会保留启用状态与用户设置。

## 目录

```text
src/types.ts        # ctx / Page / Track / Setting 等类型
src/index.ts        # 模板插件实现与声明
src/kugou/          # 酷狗音乐（标准版平台参数）：index / api / crypto
src/kugou-concept/  # 酷狗概念版（lite 平台参数）：index / api / crypto
src/netease/        # 网易云音乐（明文接口 + eapi）：index / api / crypto
docs/plugin-format.md  # PM v1 插件规范
host/index.mjs      # 宿主模拟环境（ctx.http / crypto / cache / storage / auth 续期）
scripts/build.mjs   # esbuild 配置（es2020 / iife / 单文件），支持 `build.mjs <name>`
scripts/check.mjs   # 单插件自检：声明 / 能力 / 更新地址 / 音质档位
scripts/run.mjs     # CLI：在 Node 里直接调用插件方法
test/mock-ctx.mjs   # 轻量单测 ctx mock（路由表 + cache Map）
test/host.test.mjs  # 宿主模拟环境的契约测试
test/plugin.test.mjs
test/kugou.test.mjs
```
