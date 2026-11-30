# Pomelo 插件模板（PM v1）

按 [docs/plugin-format.md](./docs/plugin-format.md) 实现的单文件插件模板。产物只有一个
`dist/plugin.js`，直接导入 Pomelo 即可。仓库内置一个完整的酷狗音乐插件示例（`src/kugou/`）。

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

## 内置示例：酷狗音乐插件

`src/kugou/` 是一个完整实现，可作为多能力插件的参考。

```bash
npm run build:kugou     # 产出 dist/kugou.js
npm run test:kugou      # 构建并用 mock ctx 跑单测
```

- 入口 `src/kugou/index.ts`：声明 `id: 'pm.source.kg'`，source key `kg`（`idSpace: 'shared'`，曲目 id 用 hash）。
- `crypto.ts`：纯 JS 的 MD5、Base64 解码、签名算法，不依赖宿主或 BigInt。
- `api.ts`：接口层。搜索/榜单/歌手/专辑/歌单详情/歌词走免签名接口；评论走概念版网关。
- 已实现全部 14 个标准能力：搜索（music/sheet/artist/album）、取链、歌词、歌曲详情、评论、榜单、
  榜单详情、推荐歌单分类与列表、歌单详情、歌手作品、专辑详情、导入歌曲、导入歌单。
- 可选能力：
  - 登录：扫码 / 短信 / 账号密码 / token 四种方式，统一走
    `loginStart / loginAction / loginPoll / loginLogout / loginRefresh`；凭证由宿主托管，插件只读 `ctx.auth`。
  - 推荐位：`getRecommend` 返回「每日推荐 / 最近收听 / 我的歌单」，详情复用 `getMusicSheetInfo`
    （伪 id `recom` / `history` / `pl:<id>`）。
  - 播放上报：`reportPlay` 把播放写入酷狗「最近收听」。
  - 榜单分组：`getTopLists` 返回 `TopListGroup[]`。
- 取链顺序：`/v6/priv_url`（带 `vip` + `viptoken`，覆盖会员曲目与高音质）→ `/v5/url`
  （设备注册 + 登录态，320k/flac）→ `m.kugou.com/getSongInfo.php`（免签名 128k）。
  未登录也能播放免费歌曲，会员曲目/高音质才依赖 `token` 与 `vip_token`。

## 安装到 App

设置 → 插件管理 → 从文件安装，选择 `dist/plugin.js`。重复导入同一 `id` 视为更新，
会保留启用状态与用户设置。

## 目录

```text
src/types.ts        # ctx / Page / Track / Setting 等类型
src/index.ts        # 模板插件实现与声明
src/kugou/          # 酷狗音乐插件（index / api / crypto）
docs/plugin-format.md  # PM v1 插件规范
scripts/build.mjs   # esbuild 配置（es2020 / iife / 单文件），支持 `build.mjs <name>`
test/mock-ctx.mjs   # 作者单测用 ctx mock
test/plugin.test.mjs
test/kugou.test.mjs
```
