# Pomelo 插件模板（PM v1）

按 [docs/plugin-format.md](./docs/plugin-format.md) 实现的单文件插件模板。产物只有一个
`dist/plugin.js`，直接导入 Pomelo 即可。仓库内置两个独立示例（`src/kugou/` 酷狗音乐、
`src/kugou-concept/` 酷狗概念版），平台参数不同，代码互不引用。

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
4. 网络请求一律走 `ctx.http`；临时数据放 `ctx.cache`；失败用 `ctx.error(code, msg)`。
   初始化不要放顶层副作用，放到首次调用里并缓存（见规范第 7 节）。

## 内置示例：酷狗音乐 / 酷狗概念版

两个插件各自完整实现，目录、代码、平台参数都独立，互不引用：

| 插件 | 目录 | id | 平台参数 | 产物 |
|---|---|---|---|---|
| 酷狗音乐 | `src/kugou/` | `pm.source.kugou` | 标准版（appid 1005 / clientver 20489） | `dist/kugou.js` |
| 酷狗概念版 | `src/kugou-concept/` | `pm.source.kugou-concept` | lite（appid 3116 / clientver 11440） | `dist/kugou-concept.js` |

```bash
npm run build:kugou     # 产出 dist/kugou.js 与 dist/kugou-concept.js
npm run test:kugou      # 构建并用 mock ctx 跑单测
```

- 两边目录结构相同（`index.ts` / `api.ts` / `crypto.ts`），修改其中一个不会影响另一个；
  平台相关的 appid、签名盐、RSA 公钥、登录密钥、tracker 分页参数都硬编码在各自实现里。
- source key 都是 `kg`（`idSpace: 'shared'`，曲目 id 用 hash），两个插件共享曲目身份。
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

## 开发约定

- 每个插件维护自己的版本号（`src/<plugin>/index.ts` 的 `version`），与 App 或本仓库
  `package.json` 的版本无关；每次修改插件都必须升该版本号。
- 升版本时必须同时更新同文件 `update.log`（本次更新说明）。宿主检测到新版本后，
  会在更新弹窗里把这段说明展示给用户。
- 禁止只改代码不升版本、不写更新说明；发布 `dist/` 前先确认版本与 `update.log` 已同步。
- 插件的 `update.url` 统一使用 GitHub raw 地址
  （`https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/dist/<file>.js`），
  不使用 gh-proxy 等加速代理，避免多一层不可控的中间服务。

## 安装到 App

设置 → 插件管理 → 从文件安装，选择 `dist/kugou.js`（酷狗音乐）或
`dist/kugou-concept.js`（酷狗概念版）。重复导入同一 `id` 视为更新，会保留启用状态与用户设置。

## 目录

```text
src/types.ts        # ctx / Page / Track / Setting 等类型
src/index.ts        # 模板插件实现与声明
src/kugou/          # 酷狗音乐（标准版平台参数）：index / api / crypto
src/kugou-concept/  # 酷狗概念版（lite 平台参数）：index / api / crypto
docs/plugin-format.md  # PM v1 插件规范
scripts/build.mjs   # esbuild 配置（es2020 / iife / 单文件），支持 `build.mjs <name>`
test/mock-ctx.mjs   # 作者单测用 ctx mock
test/plugin.test.mjs
test/kugou.test.mjs
```
