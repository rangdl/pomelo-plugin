# 各平台插件方案（索引与调研完整性说明）

本目录是 Pomelo PM v1 的逐平台实施方案。每份文档都是自包含的：接口地址、参数、签名算法、字段映射、TypeScript 代码骨架、登录流程、错误策略、测试断言都写在文档里，按文档可以直接落代码，不需要再回查外部项目。

---

## 0. 先回答三个问题

### 0.1 这次信息收集完整了吗？

**对“要实施的 9 个平台”是完整的；对“所有音乐平台”不是，也不可能是。**

- 9 个平台都拿到了**至少两套独立实现**的交叉验证，网易云、QQ、酷狗拿到了 4~6 套。
- 每个平台的“搜索、取链、歌词、详情”四条主链路都至少有一套实现是可直接照抄的；歌单/专辑/歌手/榜单/推荐/评论按平台实际能力给出，没有能力的明确写“不实现”，不编造接口。
- 仍存在**上线前必须回归**的点（不是“信息缺失”，而是上游会漂移）：签名盐、`toneFlag` 可用档位、分享页 HTML 结构、B 站 WBI 风控。每份文档最后一节都列了对应的“首轮联调断言”，用真实请求验证即可，不需要再查资料。

### 0.2 参考了多少项目？

**直接下载并逐行核对的项目/文件集共 5 套，覆盖 9 个平台；另有 2 套间接算法出处。**

| # | 项目 | 形态 | 直接核对的平台 | 说明 |
|---|---|---|---|---|
| 1 | [Wow-CaiCai/Coda](https://github.com/Wow-CaiCai/Coda) | SwiftUI 客户端，AGPL-3.0 | 网易云、QQ、酷狗、汽水、波点 | 已下载 `NeteaseAPI/NeteaseCrypto/NeteaseClient`、`QQMusicAPI/QQMusicAuth/QQMusicCollectionTransport`、`KugouMusicAPI/KugouMusicAuth`、`QishuiMusicAPI/QishuiAudio`、`BodianMusicAPI/BodianCatalog` |
| 2 | MyGo Music 插件生态 | 单文件 JS + `plugin.json` | 12 个插件全量 | `netease.js`、`qq.js`、`qq-auth-wechat.js`、`kugou-lite.js`、`kuwo.js`、`migu.js`、`qishui.js`、`bodian.js`、`qianqian.js`、`bilibili.js`、`ytm.js`、`spotify.js`、`apple.js` |
| 3 | Listen1 扩展的 provider 集 | 浏览器扩展 JS | 网易云、QQ、酷狗、酷我、咪咕、B 站 | `qianqian.js` 只有 14 字节（空桩），因此千千不计入 Listen1 来源 |
| 4 | [fuzz1og/mplayer](https://github.com/fuzz1og/mplayer) | TypeScript 直连库 + 单测 | 千千、酷我、咪咕、汽水、酷狗、网易云、QQ | 本目录里“精确参数”的主要依据：`qianqianDirect.ts`、`kuwoDirect.ts`、`miguDirect.ts`、`sodaDirect.ts`、`kugouDirect.ts`、`neteaseDirect.ts`、`neteaseWeapi.ts`、`qqDirect.ts` |
| 5 | 本项目 | TypeScript 插件 | 酷狗（标准版/概念版） | `src/kugou`、`src/kugou-concept`，已是可运行基线 |
| 间接 | NeteaseCloudMusicApi | 算法出处 | 网易云 | mplayer 的 weapi 实现注明参考它；本次未单独下载，只把它作为算法旁证 |
| 间接 | KuGouMusicApi / MusicFree 酷狗插件 | 算法出处 | 酷狗 | 本项目 `src/kugou/crypto.ts` 注释已标注；本次以本项目实现为准 |

### 0.3 每个平台都是复数参考吗？

| 平台 | 直接参考数 | 来源 | 是否有两套以上独立实现 |
|---|---:|---|---|
| 网易云 | 4 | Coda、MyGo、Listen1、mplayer | 是 |
| QQ 音乐 | 4 | Coda、MyGo、Listen1、mplayer | 是 |
| 酷狗 | 6 | 本项目标准版、本项目概念版、Coda、MyGo、Listen1、mplayer | 是 |
| 酷我 | 3 | MyGo、Listen1、mplayer | 是 |
| 千千音乐 | 2 | MyGo、mplayer | 是（Listen1 为空桩，不计） |
| 咪咕音乐 | 3 | MyGo、Listen1、mplayer | 是 |
| 波点音乐 | 2 | MyGo、Coda | 是 |
| Bilibili | 2 | MyGo、Listen1 | 是 |
| 汽水音乐 | 3 | Coda、MyGo、mplayer | 是 |
| YouTube Music | 1 | MyGo（依赖 yt-dlp/ffmpeg） | **否 → 不实施** |
| Spotify | 1 | MyGo（依赖 Widevine/外部服务） | **否 → 不实施** |
| Apple Music | 1 | MyGo（依赖 Go helper） | **否 → 不实施** |

结论：**要实施的 9 个平台全部是复数参考；3 个 DRM/进程依赖平台只有单一来源，因此只给阻塞说明，不给实施方案。**

---

## 1. 对早期文档的更正（必须以此为准）

早期两份文档（`docs/platform-plugin-plan.md`、`docs/mygo-platform-plugin-survey.md`）里有几条结论是**基于误读宿主能力**得出的，已作废：

| 早期结论 | 实际情况（已核对 `docs/plugin-format.md` 与 `host/index.mjs`） |
|---|---|
| `ctx.http` 只有响应体，拿不到响应头/`Set-Cookie` | **错**。`ctx.http.get/post/request` 统一返回 `{ status, headers, data }`，`headers` 键小写、同名头逗号合并，`set-cookie` 为 `string[]`。**扫码登录、`pacmtoken` 读取全部可实现。** |
| `ctx.crypto` 没有 SHA1 | **错**。`crypto.sha1(text)` 存在。 |
| 网易云/QQ/B 站扫码登录做不了 | **错**。用 `res.headers['set-cookie']` 取凭证即可。 |
| 咪咕登录做不了、只能匿名 | **错**。登录响应头 `pacmtoken` 可读；匿名也能取 `PQ`。 |
| 汽水完全阻塞 | **部分错**。`api.qishui.com/luna/search/track` 匿名可搜；分享页 `_ROUTER_DATA` 可取直链与歌词。只有“完整歌单/专辑/榜单”仍依赖签名，暂不做。 |
| 酷我歌词必须 zlib + GB18030 | **不采用**。PM 无 zlib。改用 `m.kuwo.cn/newh5/singles/songinfoandlrc` 的 JSON 歌词。 |
| `ctx.http` 有 `requestFull/getJson/getBytes` | **错**。宿主只暴露 `get/post/request`；JSON/文本/二进制由 `opts.responseType` 决定。本文档所有代码只用这三个方法。 |

> 旧文档保留作历史记录，但**实施一律以本目录为准**。

---

## 2. 通用约定（所有平台共用）

### 2.1 工程结构

每个平台一个独立插件，目录与构建命令固定：

```text
src/<platform>/
  index.ts     # pm.definePlugin + 方法绑定
  api.ts       # 请求封装、接口实现、字段映射
  crypto.ts    # 签名/加密（仅需要的平台）
  types.ts     # 该平台原生响应类型（可选）
```

```bash
node scripts/build.mjs <platform>   # → dist/<platform>.js，IIFE，es2020，单文件
node scripts/check.mjs dist/<platform>.js
```

### 2.2 请求封装模板

```ts
import type { PluginCtx } from '../types';

type Json = Record<string, any>;

export async function getJson<T = Json>(
  ctx: PluginCtx,
  url: string,
  params?: Record<string, string | number | undefined>,
  headers?: Record<string, string>,
  timeout = 15000,
): Promise<T> {
  const res = await ctx.http.get<T>(url, { params, headers, timeout });
  return res.data;
}

export async function postForm<T = Json>(
  ctx: PluginCtx,
  url: string,
  form: Record<string, string | number>,
  headers?: Record<string, string>,
  timeout = 15000,
): Promise<T> {
  const res = await ctx.http.post<T>(url, form, { form: true, headers, timeout });
  return res.data;
}
```

要点：

- 宿主 `http` 不按状态码抛错：4xx/5xx 也会正常返回 `{ status, headers, data }`，插件要自己判断 `status`；
- 业务码（`code` / `status` / `error_code`）同样自己判，失败抛 `ctx.error('UPSTREAM_ERROR', msg, { retryable: true })`；
- 需要二进制时用 `responseType: 'base64'`，再用文档内的纯 JS `base64ToBytes` 解码（QuickJS 不保证有 `atob` / `TextDecoder`，不要依赖）；
- 需要响应头时直接用 `res.headers`；`set-cookie` 是 `string[]`，其余头是字符串；
- 需要拦截 3xx 时传 `redirect: 'manual'`，否则宿主自动跟随。

### 2.3 会话与凭证

- `ctx.auth` 的实际结构是 `{ credentials, profile, loggedAt } | null`，**不是平铺的 token**。每份文档统一用下面的辅助函数兼容两种形态，实施时直接照抄：

```ts
function credentials(ctx: any): Record<string, any> {
  const auth = ctx.auth;
  if (!auth) return {};
  return auth.credentials ?? auth;
}
```

- 宿主托管的凭证只从 `ctx.auth` 读，**不写 settings**；
- 插件自己的设备号、匿名 cookie 放 `ctx.cache`（TTL 长一点），运行时可重建；需要跨重启保留且无法重建的状态（游标、上次选择）放 `ctx.storage`；
- 任何需要登录的方法在无凭证时抛 `AUTH_REQUIRED`；凭证失效抛 `AUTH_EXPIRED`。

### 2.4 统一音质 token

`128k` / `320k` / `flac` / `flac24bit`。平台档位映射写在各自的 `qualities` 与 `getMediaSource` 里；宿主按 `sources[].qualities` 顺序降档。

### 2.5 曲目 identity

- 单平台插件优先 `idSpace: 'shared'`，key 用社区通用短名：`ne`、`qq`、`kg`、`kw`、`qqqm`、`mg`、`bd`、`bili`、`qs`。
- `Track.id` 只放平台原生 id（网易云数字 id、QQ songmid、酷狗 hash、酷我 rid、千千 TSID、咪咕 contentId、波点 musicId、B 站 bvid、汽水 track_id）。
- 额外字段（album_audio_id、copyrightId、cid、media_mid 等）放 `Track.extra`，`getMediaSource` / `getLyric` 从 `extra` 取。

### 2.6 实施顺序

1. 千千（只有 MD5，最快验证宿主能力）
2. 酷我（无签名搜索 + 两条取链）
3. 咪咕（二进制 XOR 解密）
4. Bilibili（WBI + 扫码登录）
5. 波点（无签名 + 扫码）
6. 汽水（部分能力）
7. 网易云（eapi + 扫码）
8. QQ（musicu + Cookie 导入，最复杂；扫码受宿主限制，见 `qq.md` §9）
9. 酷狗（在现有实现上补专辑兜底、权限标记、概念版每日 VIP）

---

## 3. 文档索引

| 文档 | 平台 | 推荐度 | 登录 | 关键难点 |
|---|---|---|---|---|
| [qianqian.md](./qianqian.md) | 千千音乐 | P0 | 无 | MD5 排序签名 |
| [kuwo.md](./kuwo.md) | 酷我音乐 | P0 | 无（匿名链路完整） | 两条取链、歌词接口选择 |
| [migu.md](./migu.md) | 咪咕音乐 | P0 | 扫码（pacmtoken） | 二进制 XOR 解密 |
| [bilibili.md](./bilibili.md) | Bilibili | P1 | 扫码 | WBI 签名、cid 两级请求 |
| [bodian.md](./bodian.md) | 波点音乐 | P1 | 扫码 | 设备头、可选签名 |
| [qishui.md](./qishui.md) | 汽水音乐 | P1（部分） | 暂不做 | 分享页解析 |
| [netease.md](./netease.md) | 网易云音乐 | P1 | 扫码（MUSIC_U） | eapi AES-ECB + 响应头取 cookie |
| [qq.md](./qq.md) | QQ 音乐 | P2 | Cookie 导入（扫码受阻） | musicu + vkey，见 §9 |
| [kugou.md](./kugou.md) | 酷狗音乐 | 维护 | 现有四种 | 在现有基线上补强 |
| [blocked.md](./blocked.md) | YTM/Spotify/Apple 等 | 不实施 | — | 进程/DRM 依赖 |

### 3.1 章节结构约定

除 `kugou.md`（维护方案）与 `blocked.md`（阻塞说明）外，所有平台文档按同一套章节顺序编写，以 [netease.md](./netease.md) 为模板：

```text
1. 结论与范围        能力表（逐项 ✅/❌）+ 参考来源 + 关键取舍
2. 插件声明          index.ts 完整 PluginConfig
3. 常量与请求封装    常量、签名/加密、请求辅助函数
4. 字段映射          原生字段 → 宿主 Track 的对照表
5. 搜索              HTTP 说明 + 响应样例 + 实现
6. 取链              降档顺序 + 实现
7. 歌词
8. 曲目详情
9. 登录（无登录的平台省略，或写"不声明 login"的理由）
10~12. 榜单 / 歌单推荐 / 歌单详情（能力多少决定用几章，顺序固定）
13. 其他能力         专辑/歌手/评论/导入等未实现能力的取舍
14. 音质映射         宿主 quality → 平台档位 → 实际声明
15. 错误与降级
16. 首轮联调断言
17. 风险
```

各文档实际章数在 13~18 之间浮动，允许的例外只有下面这几种：

- **没有登录的平台**去掉「登录」章（`qianqian.md` / `kuwo.md` / `qishui.md`）；
- **没有歌单能力的平台**省略「歌单推荐 / 歌单详情」（`qianqian.md` / `qishui.md` / `bilibili.md`）；
- **能力较少的平台**把「歌词」与「曲目详情」合并（`qishui.md` 的 §7）；
- **`qianqian.md` 多一个 §14「完整实现（附录）」**：它是唯一一份给出整份 `api.ts` 的文档，附录与前面章节仅约 14% 重叠，用于整文件粘贴。

除此之外**章节顺序必须一致**，便于按同一份清单核对所有平台。

---

## 4. 调研方法与证据

- 所有接口都至少在两套实现中出现过，才写进“可直接实施”部分；
- 只有单一来源、或来源依赖本机进程/DRM 的，写入 `blocked.md`；
- 文档中的常量（appid、secret、盐、XOR key、RSA 模数）均来自上述代码，不是猜测；
- 对上游可能漂移的值，文档标注“首轮联调断言”，给出期望响应形状，联调时用真实请求确认一次即可。
