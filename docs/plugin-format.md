# Pomelo 插件规范 v1

> 状态：已实施（v1）
> 适用：宿主 `feat/music-complete` 分支起；QuickJS-NG 0.14.0
> 本文档是 Pomelo 插件格式的**唯一正式版本**，只在插件仓库维护；主仓 `docs/plugin-format.md` 只是指向本文件的存根，不再保留副本。老 MusicFree 插件与 LX 脚本分别由 docs/compat/musicfree.md、docs/compat/lx.md 描述，不受本规范约束。

## 1. 概述

Pomelo 插件格式 v1（下称 PM）是 Pomelo 自有的单文件插件格式。设计原则：

1. **单文件交付**：构建产物只有一个 `.js`，直接安装，无 zip、无 manifest 文件、无资源目录。
2. **纯自有结构**：不出现 `platform`、`sourceKeys`、`qualitys`、`musicList`、`isEnd` 等 MusicFree 兼容字段。
3. **显式入口**：只认 `pm.definePlugin({...})`，全局命名空间 `pm`。
4. **ctx 一次定型**：所有方法签名统一为 `(ctx, params)`，v1 即定型，后续加能力只往 ctx 加字段。
5. **统一返回形状**：所有分页统一 `Page<T> = { items, hasMore }`；所有实体使用规范定义的字段集。
6. **宿主零平台知识**：宿主不内置任何平台名、平台 key 注册表；平台相关内容全部来自插件声明。

### 非目标（v1 明确不做）

- zip 包、图标文件、assets 资源文件、多语言文件。
- 网络域名白名单等权限模型（`ctx.http` 不限制目标域）。
- `secret` 设置项的加密存储（仍以明文存 `library.sqlite` 的 `plugins` 表，UI 掩码显示）。
- 签名与插件市场。

## 2. 交付与文件格式

- 产物：单个普通脚本文件（建议 `dist/plugin.js`），UTF-8，≤ 5MB。
- 必须是**纯脚本**，不是 ES 模块：不允许 `import` / `export` / `import()`。
- 不允许顶层 `await`。
- 文件内唯一入口是一次顶层同步调用 `pm.definePlugin(config)`；不允许 `module.exports`（两者同时出现时仍按 PM 处理并记 warning，见 4.4）。

## 3. 入口与全局命名空间 pm

宿主在执行插件源码前注入 `pm` 全局，并作为包装函数的形参传入：

```js
// 宿主 prelude（示意）
Object.defineProperty(globalThis, 'pm', {
  value: namespace,
  writable: false,
  configurable: false,
});

// 包装执行
(function (pm, env, console, URL, process) {
  /* 插件源码 */
})(globalThis.pm, env, console, URL, process);
```

规则：

1. `pm.definePlugin` **必须顶层同步调用恰好一次**。多次调用、条件调用、异步调用一律视为非法，安装时报错。
2. 插件顶层若自行声明 `const pm = ...`，会因形参冲突直接抛 `SyntaxError`，在安装阶段即失败，不会运行时静默遮蔽。
3. `pm` 命名空间预留扩展位：`pm.version`、`pm.error` 等将来能力都挂在同一对象下，不再新增裸全局。

## 4. 插件声明

```js
pm.definePlugin({
  name: '示例音源',
  version: '1.0.0',
  apiVersion: '2.0.0',
  author: 'pomelo',
  // 权限：向宿主索要的资源
  permissions: ['network', 'cache'],
  // 能力：向宿主提供的功能分组
  capabilities: ['search', 'playback', 'lyric'],
  // …其余字段与方法
});
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | string | 是 | 显示名，≤ 32 字符；与 `author` 共同决定插件身份 |
| `version` | string | 是 | 插件版本，`x.y.z` 数字段；更新比较依据 |
| `apiVersion` | string | 是 | 三段式 API 版本，如 `'2.0.0'`；major 必须与宿主一致，minor 高于宿主时提示升级 App |
| `minHostVersion` | string | 否 | 与 App 版本逐段数字比较，不满足拒绝安装并提示 |
| `author` | string | 是 | 作者；与 `name` 共同决定插件身份，改名或换作者即视为另一个插件 |
| `description` | string | 否 | 简介 |
| `homepage` | string | 否 | 项目主页，仅 https |
| `icon` | string | 否 | 列表头像，仅 https URL（v1 不做包内图标文件） |
| `update` | `{ url, changelogUrl?, log? }` | 否 | 更新检查地址（返回同格式 `.js`，必须是可公开直链的 https 地址；仓库默认用 GitHub raw）、更新日志页，以及本次版本的更新说明 `log`（宿主发现新版本时展示） |
| `permissions` | string[] | 否 | 向宿主索要的资源，只允许 `network` / `cache` / `storage` / `auth`，见 4.3 |
| `capabilities` | string[] | 是 | 向宿主提供的功能分组，只允许 13 个分组（`search` / `playback` / `lyric` / `trackInfo` / `comment` / `toplist` / `sheet` / `recommend` / `artist` / `album` / `import` / `login` / `report`），见 4.3 |
| `login` | object | 否 | 登录方式声明，见 6.1 |
| `searchTypes` | string[] | 否 | `music` / `sheet` / `artist` / `album` / `lyric`，缺省全部 |
| `defaultSearchType` | string | 否 | 默认搜索 tab，缺省 `music` |
| `sources` | Source[] | 是 | 音源声明，见下 |
| `settings` | Setting[] | 否 | 设置表单 schema，见下 |

> **插件身份由 `name` + `author` 推导**，形如 `pm.1a2b3c4d`（SHA-1 前 8 位）。不再声明 `id`：任何脚本都能自称别人的 id，改由名字与作者共同决定后，改名或换作者即视为另一个插件。

### 4.1 Source

```ts
type Source = {
  key: string;                 // 音源标识，如 'kg'、'kw'；宿主只做字符串相等比较，不内置任何平台映射
  name: string;                // 显示名，由插件自带
  qualities: string[];         // 可用音质，宿主按声明顺序降档
};
```

- 宿主本体不含任何平台注册表；`key` 的语义完全由插件声明决定。
- 多个源时第一个为主源；未带 `source` 标记的曲目归属主源。

### 4.2 Setting

```ts
type Setting =
  | { key: string; type: 'string';  label: string; default?: string;  required?: boolean; description?: string }
  | { key: string; type: 'secret';  label: string; default?: string;  required?: boolean; description?: string }
  | { key: string; type: 'number';  label: string; default?: number;  min?: number; max?: number; description?: string }
  | { key: string; type: 'boolean'; label: string; default?: boolean; description?: string }
  | { key: string; type: 'select';  label: string; options: string[]; default?: string; description?: string };
```

- `secret` 在 UI 掩码显示；v1 明文存储，加密后置。
- 宿主在保存时校验 `required`、数字 `min/max`、`select` 范围；`ctx.settings` 拿到的一定是校验且转型后的值。

### 4.3 权限与能力

两个维度互不重叠：**权限**是插件向宿主索要的资源，**能力**是插件向宿主提供的功能。

#### 权限（`permissions`）

| 值 | 对应 API | 说明 |
|---|---|---|
| `network` | `ctx.http` | 发起 HTTP 请求 |
| `cache` | `ctx.cache` | 运行时缓存，闲置失效，不跨重启 |
| `storage` | `ctx.storage` | 持久化存储，跨重启保留，有配额 |
| `auth` | `ctx.auth` | 读取宿主托管的登录凭证 |

未声明的资源被调用时，宿主**记一条 warning 并继续执行**（当前阶段先观察，后续版本改为禁止）。所以漏写不会立刻坏，但会在宿主日志里留下 `插件未声明 xxx 权限` 的记录。

#### 能力（`capabilities`）

| 能力 | 组内方法（实现任意一个即可声明） |
|---|---|
| `search` | `search` |
| `playback` | `getMediaSource` |
| `lyric` | `getLyric` |
| `trackInfo` | `getMusicInfo` |
| `comment` | `getMusicComments` |
| `toplist` | `getTopLists` / `getTopListDetail` |
| `sheet` | `getRecommendSheetTags` / `getRecommendSheetsByTag` / `getMusicSheetInfo` |
| `recommend` | `getRecommend` |
| `artist` | `getArtistWorks` |
| `album` | `getAlbumInfo` |
| `import` | `importMusicSheet` / `importMusicItem` |
| `login` | `loginStart` / `loginAction` / `loginPoll` / `loginLogout` / `loginRefresh`（必须含 `loginStart` 与 `loginPoll`） |
| `report` | `reportPlay` |

能力是给用户看的粗粒度概括，安装预览按它分组展示（"搜索 · 取链播放 · 歌词"）。

### 4.4 声明校验

安装时按顺序校验，任一步失败不落库，报错文案必须可指导用户：

1. 捕获到恰好一次 `pm.definePlugin` 调用。
2. `name`（1-32 字符）、`author`（非空）、`version`（`x.y.z`）合法。
3. `apiVersion` 是三段式；major 与宿主一致；minor 不高于宿主，否则提示升级 App。
4. `minHostVersion` 满足。
5. `sources` 非空，`key` 非空且各源 `key` 不重复。
6. `permissions` 每个值都在 4.3 的权限表内。
7. `capabilities` 非空，每个值都在 4.3 的能力表内，且组内至少一个方法真实导出。
8. `login` 声明存在时，`capabilities` 必须含 `login`；含 `actions` 时必须实现 `loginAction`。
9. 同一文件同时出现 `pm.definePlugin` 与 `module.exports` → 按 PM 处理并记 warning。

> 方法清单以运行时实际导出为准：宿主安装时反射插件对象上挂载的方法。`capabilities` 是功能分组声明，不再逐个列方法；自检命令 `npm run check` 会提示"实现了某方法但没有任何能力分组覆盖"。

## 5. ctx 上下文

每次方法调用由宿主新建一个 `ctx`；数据只读；`cache` 在同一运行时实例内共享。

```js
ctx = {
  settings: { /* 已校验转型的设置值 */ },
  auth: { /* 宿主托管的登录凭证；未登录为 null，结构由 loginStart 返回 */ } | null,
  // platform 目前固定为 'android'（与 MusicFree 一致，插件普遍按它分支）
  host: { version: '0.1.16', platform: 'android' },
  sourceKey: 'kw',        // 取链/歌词调用时为当前曲目音源；内容方法为 undefined

  http: {
    get(url, opts),                // → { status, headers, data }
    post(url, body, opts),         // → { status, headers, data }
    request(method, url, opts),    // 逃生口，返回同 get/post
    // opts: { params?, headers?, timeout?, body?, form?, responseType?, redirect? }
    // responseType: 'json'（默认）| 'text' | 'base64'
    // redirect: 'follow'（默认）| 'manual'
  },

  crypto: {
    md5(text),                          // → hex
    sha1(text),                         // → hex
    aesEncrypt(text, key, iv, mode?),   // → base64 密文；mode 支持 aes-128/192/256-cbc 与 ecb，默认 aes-128-cbc
    aesDecrypt(base64, key, iv, mode?), // → 明文
    rsaEncrypt(text, pem),              // → base64
    rsaEncryptHex(text, pem),           // → hex
  },

  cache: {
    get(key),                    // → value | undefined
    set(key, value, ttlMs),
    getOrSet(key, ttlMs, () => Promise<T>),
    remove(key),
    clear(),
  },

  storage: {
    get(key),                    // → value | undefined
    set(key, value),             // 同步落盘
    remove(key),                 // → boolean
    keys(),                      // → string[]
    clear(),
  },

  log: { info(...), warn(...), error(...) },

  error(code, message, { retryable = false } = {}), // 返回 Error，直接 throw
};
```

约定：

- `http` 只允许 http/https；默认超时 20s；单响应上限 5MB（文本按 UTF-8 字节计，二进制同样限制）；自动带宿主 UA。所有请求统一返回 `{ status, headers, data }`，**只要收到 HTTP 响应就 resolve，不按状态码抛错**（4xx/5xx 由插件自己判断）。`headers` 键统一小写，同名头以逗号合并；`set-cookie` 例外，值是 `string[]`，每个元素是原始完整 Cookie（合并会破坏 `Expires` 里的逗号）。`data` 的形态由 `opts.responseType` 决定：`json`（默认，空响应体返回 `null`，非法 JSON 抛 `PARSE_ERROR`）、`text`、`base64`（二进制响应以 base64 返回）。对象 body 默认序列化为 JSON，`opts.form` 为 true 时编码为 `x-www-form-urlencoded`。`opts.redirect` 默认 `follow`；设为 `manual` 时不跟随重定向，3xx 作为正常响应返回（`headers.location` 可用）。真正拿不到响应（DNS/连接失败、超时、超 5MB）才抛 `UPSTREAM_ERROR`；`follow` 模式只暴露最终响应头，中间跳的 `Set-Cookie` 看不到，需要抓重定向 Cookie 时用 `manual` 逐跳处理。
- `crypto` 由宿主 Dart 侧统一实现（`crypto` + `pointycastle`），插件不要自带加解密算法；全部为同步调用。
- `auth` 由宿主托管：登录成功后宿主保存 `loginStart` 返回的 `credentials` 与 `profile`，插件只读，不写入 `settings`；`loginLogout` 时清空。
- `cache` 的 key 由宿主自动加 `插件id + sourceKey` 前缀；key ≤ 128 字符；value 必须 JSON 可序列化（禁止 BigInt、函数、循环引用）。运行时回收（闲置 10 分钟）即失效，不跨重启。
- `storage` 是**持久化**存储，按插件 id 隔离，跨重启与插件升级保留；与 `cache` 的区别是写入即落盘。key 为 1..128 字符且不能含控制字符；value 必须 JSON 可序列化。限制：单值 ≤ 256KB、单插件总量 ≤ 1MB、键数 ≤ 512，超限抛 `STORAGE_ERROR`。全部为同步调用。明文存储，不要放密码类敏感信息（登录凭证走 `ctx.auth`）。插件卸载时宿主删除对应文件；**随 `plugins` 范围一起备份**（备份包内为 `plugin-storage/<插件id>.json`），恢复时只覆盖包内出现的文件。
- `log` 输出桥接到宿主日志文件，自动带插件 id 前缀。
- `params`、返回值、`Track.extra` 只允许 JSON 可序列化类型。

### 错误码

标准错误码（字符串，可自定义扩展）：

| code | 含义 | 宿主行为 |
|---|---|---|
| `AUTH_REQUIRED` | 需要登录/设置缺失失效 | 不兜底，提示去插件设置 |
| `INVALID_SETTINGS` | 设置值不可用 | 同上 |
| `RATE_LIMITED` | 上游限流 | 走兜底链 |
| `UPSTREAM_ERROR` | 网络层失败（DNS/连接/超时/超 5MB） | 走兜底链 |
| `PARSE_ERROR` | `responseType: 'json'` 但响应不是合法 JSON | 走兜底链 |
| `NOT_FOUND` | 资源不存在 | 走兜底链 |
| `UNSUPPORTED` | 方法/参数不支持 | 不兜底，记日志 |
| `STORAGE_ERROR` | 持久化存储操作失败（超限、非法 key/value、落盘失败） | 不兜底，记日志 |

默认映射：插件抛出无 `code` 的异常或宿主超时 → 按 `UPSTREAM_ERROR` + `retryable: true` 处理。

## 6. 方法契约

14 个标准方法，签名统一 `(ctx, params)`；实际能调用哪些方法由运行时反射的实际导出决定，`capabilities` 只是面向用户的功能分组声明（见 4.3）。另有可选的登录方法见 6.1。

| 方法 | params | 返回 |
|---|---|---|
| `search` | `{ query, page, type }` | `Page<Track \| Sheet \| Artist \| Album \| LyricCandidate>`，按 `type`（`lyric` 见 6.4） |
| `getMediaSource` | `{ track, quality }` | `{ url, headers?, quality? } \| null` |
| `getLyric` | `{ track, candidate? }` | `string \| PluginLyric`（LRC 文本，见 6.4） |
| `getMusicInfo` | `{ track }` | `Track` |
| `getMusicComments` | `{ track, page, sort }` | `Page<Comment>` |
| `getTopLists` | `{}` | `TopList[] \| TopListGroup[]` |
| `getTopListDetail` | `{ topList, page }` | `Page<Track>` |
| `getRecommendSheetTags` | `{}` | `{ pinned: Tag[], groups: { title, tags: Tag[] }[] }` |
| `getRecommendSheetsByTag` | `{ tag, page }` | `Page<Sheet>` |
| `getMusicSheetInfo` | `{ sheet, page }` | `Page<Track>` |
| `getArtistWorks` | `{ artist, page, type }` | `Page<Track \| Album>`，`type` = `music` / `album` |
| `getAlbumInfo` | `{ album, page }` | `Page<Track>` |
| `importMusicSheet` | `{ url }` | `Track[]` |
| `importMusicItem` | `{ url }` | `Track \| null` |

可选方法：`getRecommend`（推荐位，见 6.2）与 `reportPlay`（播放上报，见 6.3）。

实体类型：

```ts
type Page<T> = { items: T[]; hasMore: boolean };

type Track = {
  id: string;
  title: string;
  artists: string[];
  album?: string;
  duration?: number;           // 单位：秒
  cover?: string;
  source?: string;             // 音源 key；缺省 = 主源；多源插件必须逐曲目填写
  extra?: Record<string, any>; // 插件私域数据，必须 JSON 可序列化
};

type Sheet  = { id: string; title: string; cover?: string; creator?: string;
                trackCount?: number; description?: string };
type Artist = { id: string; name: string; avatar?: string; description?: string };
type Album  = { id: string; title: string; artists: string[];
                cover?: string; publishDate?: string; trackCount?: number };
type Tag    = { id: string; title: string };
type TopList = { id: string; title: string; cover?: string; description?: string };
// 榜单可以分组返回；直接返回 TopList[] 时宿主自动归入单个默认分组。
type TopListGroup = { title: string; items: TopList[] };
type Comment= { id: string; user: string; avatar?: string; content: string;
                time?: number;               // Unix 秒
                likedCount?: number };
```

质量 token 推荐集：`128k` / `320k` / `flac` / `flac24bit`；插件可扩展，宿主按 `sources[].qualities` 声明顺序做降档。

宿主传给 `getMediaSource` 的 `quality` 就是这套档位名（`128k` / `320k` / `flac` / `flac24bit`），插件不需要再识别 MusicFree 的 `low` / `standard` / `high` / `super`；那套取值只用于 MusicFree 兼容插件，与 PM 插件无关。

### 6.1 登录能力（可选）

登录不是单一“扫码”流程：不同平台支持账号密码、手机验证码、App 扫码、微信/QQ 扫码与授权、手动填 Token 等。规范用**声明式登录方法 + 5 个通用方法**统一抽象，宿主只写一套登录 UI，协议细节全部留在插件里。

#### 声明：`login`

```ts
login: {
  description?: string;
  methods: LoginMethod[];
}

type LoginField = {
  key: string; label: string;
  type?: 'string' | 'secret' | 'number' | 'tel';
  placeholder?: string; required?: boolean;
};

type LoginAction = { id: string; label: string; cooldownSec?: number };

type LoginMethod = {
  id: string;                       // 唯一，如 'qr' / 'password' / 'sms'
  type: 'qr' | 'form' | 'oauth';    // 交互形态
  label: string;
  description?: string;
  fields?: LoginField[];            // form / oauth 必填
  actions?: LoginAction[];          // 如表单里的「发送验证码」
  authorizeUrl?: string;            // oauth：宿主打开授权页；也可由 loginStart 动态返回
  pollIntervalMs?: number;          // qr 轮询间隔，默认 2000
};
```

三种 `type` 覆盖全部场景：

| type | 宿主交互 | 覆盖 |
|---|---|---|
| `qr` | 展示二维码 + 定时轮询 | App 扫码、微信扫码、QQ 扫码 |
| `form` | 输入框（+ 动作按钮）+ 提交 | 账号密码、手机验证码、手动 Token |
| `oauth` | 打开授权页 + 输入回调 `code` + 提交 | 微信开放平台、QQ 授权 |

#### 方法

| 方法 | params | 返回 |
|---|---|---|
| `loginStart` | `{ method, inputs? }` | `LoginResult` |
| `loginAction` | `{ session, action, inputs? }` | `LoginResult` |
| `loginPoll` | `{ session }` | `LoginResult` |
| `loginLogout` | `{}` | `{}` |
| `loginRefresh` | `{}` | `LoginResult` |

```ts
type LoginResult = {
  status: 'waiting' | 'scanned' | 'need_input' | 'need_action'
        | 'confirmed' | 'expired' | 'error';
  session?: string;                  // 不透明会话标识，宿主原样回传
  message?: string;
  image?: string;                    // data url 或纯 base64（qr）
  url?: string;                      // 二维码内容 / 授权页
  fields?: LoginField[];             // need_input 时动态补字段
  actions?: LoginAction[];           // need_action 时补按钮
  profile?: { nickname?: string; avatar?: string; userId?: string; vip?: boolean };
  credentials?: Record<string, unknown>; // 不透明凭证，宿主落库
  errorCode?: string;
};
```

宿主统一循环：

```
loginStart(method, inputs)
  ├─ waiting / scanned         → 每 pollIntervalMs 调 loginPoll
  ├─ need_input / need_action  → 用户填写或点击 → loginAction
  ├─ confirmed                 → 保存 credentials + profile，关闭
  └─ expired / error           → 提示重试
```

约定：

- `form` / `oauth` 的 `loginStart` 可直接返回 `confirmed`（同步登录成功），也可返回 `waiting`、`need_input`、`need_action` 继续多步。
- `qr` 的二维码图片优先用 `image`；缺失时宿主可用 `url` 文本兜底。
- 登录结果由**宿主**写入不可见于设置表单的 `auth` 存储；插件通过只读的 `ctx.auth` 取用凭证，不得自行持久化。
- 任何需要登录的方法在无凭证时应抛 `AUTH_REQUIRED`，宿主据此引导用户登录。
- 凭证过期应抛 `AUTH_EXPIRED`。若插件实现了 `loginRefresh`，宿主会自动用它续期（`ctx.auth` 中携带旧凭证，返回 `confirmed` + 新 `credentials`），成功后覆盖 `auth.credentials` 并重试原调用一次；失败则回到登录弹窗。
- 续期令牌（如 `refresh_token`、`vip_token`）与 `token` 一样放在 `credentials` 中，由插件自行取用，宿主不解析。
- `loginLogout` 由宿主在用户点「退出登录」时调用，之后清空 `auth`。
- 该能力为可选扩展，不影响其它 14 个标准方法。

#### 校验

1. 声明 `login` 时 `methods` 非空且 `id` 唯一；
2. `type:'form'|'oauth'` 必须提供 `fields`；
3. `capabilities` 必须含 `login`，且实际实现 `loginStart` 与 `loginPoll`；任何登录方式声明了 `actions` 时必须实现 `loginAction`；
4. `login` 声明涉及的登录方法必须真实存在。

### 6.2 推荐位（可选）

平台的「每日推荐 / 最近收听 / 私人电台 / 我的云盘」等个性化内容不是排行榜，规范用独立的可选方法承载，避免和 `getTopLists` 混在一起。

| 方法 | params | 返回 |
|---|---|---|
| `getRecommend` | `{}` | `Sheet[] \| RecommendGroup[]` |

其中 `RecommendGroup = { title: string; items: Sheet[] }`。

- 每一项按歌单语义（`Sheet`）展示，宿主在首页渲染成「为你推荐」区块。
- 可以返回扁平 `Sheet[]`，也可以按组返回：每个分组渲染成独立区块，标题取 `group.title`；扁平返回等价于一个无标题分组，宿主兜底显示「为你推荐」。
- 分组内只有一个条目时（如「每日推荐」），宿主直接展开该条目里的歌曲；多个条目时铺成封面网格。
- 点开条目时宿主调用 `getMusicSheetInfo`；`sheet.id` 由插件自定义（如 `recom`、`history`、`cloud`、`pl:<id>`），插件在自己的 `getMusicSheetInfo` 里按前缀路由。
- 依赖登录的条目在未登录时可以省略；若没有可用条目返回空数组即可，不要抛 `AUTH_REQUIRED`，推荐区保持静默。
- `getRecommend` 与 `getTopLists` 互不替代：榜单只放排行榜，推荐位放个性化集合。二者可以只实现其一。

### 6.3 播放上报（可选）

「最近收听 / 播放历史 / 听歌等级」这类数据保存在各平台服务端，宿主需要在真正开始播放时通知插件上报，否则插件侧永远拿不到新数据。

| 方法 | params | 返回 |
|---|---|---|
| `reportPlay` | `{ track: Track }` | `void` |

- 宿主在曲目真正出声时调用一次；点播与自动切歌都会触发，暂停/恢复不会重复。
- `track` 是宿主播放的曲目原始对象（已去掉宿主内部标记）。插件按自己的字段上报，例如酷狗用 `track.extra.album_audio_id` 作为 `mxid`。
- 未登录、缺少必要字段或上报失败时应静默返回，不要抛错，不要影响播放。
- 上报是「尽力而为」：宿主不等待结果、不重试，失败只写日志。
- 不实现该方法的插件不受影响；`getRecommend` 的「最近收听」只是读取，二者互不依赖。

### 6.4 歌词与逐字歌词（`getLyric`）

```ts
type PluginLyric = {
  lyric: string;        // 行级 LRC，必填
  translation?: string; // 翻译 LRC
  wordByWord?: string;  // 逐字增强 LRC，可选
};
```

| 字段 | 格式 | 说明 |
|---|---|---|
| `lyric` | 行级 LRC | `[mm:ss.xxx]整句`。**必填**，是兜底路径 |
| `translation` | 行级 LRC | 时间戳与 `lyric` 对齐；宿主按 300ms 容差匹配 |
| `wordByWord` | **增强 LRC** | 行首行级时间戳 + 行内逐字标签，见下 |

也可以直接返回字符串（等价于 `{ lyric: <字符串> }`）。

**`wordByWord` 可以是三种格式之一，宿主按内容自动识别**：

| 格式 | 行首 | 字标签 | 字时间 |
|---|---|---|---|
| 增强 LRC | `[mm:ss.xx]` | `<mm:ss.xx>` | 绝对 |
| 酷狗 KRC | `[start_ms,dur_ms]` | `<offset,dur,prop>` | 相对行首 |
| 网易云 YRC | `[start_ms,dur_ms]` | `(start,dur,prop)` | 绝对 |

```
增强 LRC: [00:12.500]<00:12.500>運<00:12.800>命
KRC     : [12500,4200]<0,300,0>運<300,400,0>命
YRC     : [12500,4200](12500,300,0)運(12800,400,0)命
```

**不要自己转格式，原样透传**。插件只负责解密（KRC 需要 base64 + 异或 + zlib），
把拿到的明文直接放进 `wordByWord` 即可。理由：

- 转换是**有损**的。第一版把 KRC 转成增强 LRC 时丢了字标签里的真实
  duration，宿主只能靠「到下一个字起点的距离」猜——行末字没有下一个字可参照，
  字间有间隔时又会把间隔算进前一个字。表现为「字已经唱过去了，光带还没扫完」。
- 每接一个音源就要再写一遍转换逻辑，而且每遍都可能漏字段。
- 宿主已经有完整的三种解析器，格式识别按行首 + 字标签语法判定，很可靠。

**一个字标签可以覆盖多个字符**：实测有 `<0,300,0>Single `、
`(13840,270,0)MUSIC `。宿主按标签切分，不会拆散一个词。

**增强 LRC 的补充说明**（只在这一种格式下适用）：

- 每个 `<mm:ss.xxx[,duration_ms]>` 是**绝对时间**，不是相对行首的偏移。
- 可选带时长 `,duration_ms`；不带时宿主退回到「到下一个字起点的距离」估算。
- 标签后到下一个标签前的内容属于该字；一行内至少两个标签才算逐字。
- 行首的行级时间戳仍然必填，否则宿主无法定位这一行。

**为什么单独开字段而不是塞进 `lyric`**：`lyric` 是兜底，任何情况下都要能显示；
`wordByWord` 是增强，宿主解析失败会**静默退回** `lyric`。混在一起的话，一处
逐字格式错误会让整首歌没有歌词。

**插件侧的职责只有「取 + 解密」**：网易云 YRC 走 eapi 加密接口、酷狗 KRC 是
zlib + 异或的二进制，解密后把明文原样放进 `wordByWord`。参考
`src/netease/api.ts` 的 `fetchYrc` 与 `src/kugou/api.ts` 的 `decodeKrc`——
两者都只解密，**没有任何格式转换代码**。

#### 6.4.1 歌词版本搜索（`search` 的 `type: 'lyric'`）

播放页的「选择歌词」弹窗让用户手动挑歌词版本。它复用了现有的 `search` 方法，
**没有新增方法名**：

```ts
// 搜歌词版本：query 约定为「歌手 - 歌名」，返回候选列表
search({ query: '周杰伦 - 晴天', page: 1, type: 'lyric' })
  → Page<LyricCandidate>

// 取某一版：candidate 原样回传 search 返回的候选
getLyric({ track, candidate: { id, extra } })
  → string | PluginLyric
```

```ts
type LyricCandidate = {
  id: string;                      // 必填；宿主按它记住用户选了哪一版
  title?: string;                  // 候选自己的歌名
  artists?: string[];              // 候选的歌手
  duration?: number;               // 秒；与曲目差超过 5 秒会提示「可能不同步」
  score?: number;                  // 0-100，宿主按 20 分一星换算
  tags?: string[];                 // 自报标签，约定值见下
  extra?: Record<string, unknown>; // 插件私域数据，宿主原样回传给 getLyric
};
```

要点：

1. **`id` 必须稳定**。用户的选中按 `id` 记住，不是按整个候选对象——
   插件私域数据（酷狗的 accesskey）在两次搜索之间会变，按对象记会导致
   「刚选的又跳回默认」。
2. **`extra` 由插件自己定义**，宿主不解读。取词需要的凭证（accesskey 之类）
   就放这里；`getLyric({ candidate })` 会原样带回来。
3. **不分页**。歌词候选通常只有十来条，`hasMore` 一律给 `false`。
4. **`tags` 用中文约定值**：`逐字` / `翻译` / `音译` / `官方推荐`。
   宿主会原样展示，不认识的标签也能显示，所以插件可以按自己的语汇补充。
5. **不实现 `type: 'lyric'` 不影响任何东西**。没声明时宿主不会调用，
   弹窗里只显示「按曲目自动匹配」的结果。

**`getLyric({ candidate })` 的语义**：指定了候选就取那一版，**不做自动匹配、
也不兜底**。取不到时返回空串——宿主据此提示「这个版本没取到歌词」。
静默换一版会让用户以为自己的选择没生效。

**插件侧实现参考**：`src/kugou/api.ts` 的 `searchLyricCandidates`（搜索）与
`getLyric`（按 `candidate.extra.accesskey` 取词）。酷狗的实测要点：

- 搜索接口 `/search` 的 `duration` 要传**毫秒**，传对后服务端按时长接近度排序；
  不传会拿到同名翻唱或片段（实测「晴天」首条只有 116 秒）。
- `man=no` 只返回最佳匹配一条，可用来标记「智能推荐」。
- **不能按 `krctype` 判逐字**：该接口实测恒为 2，但所有候选都能取到带字标签的
  KRC。真正能区分的是 `content_format`：`2` = KRC，`1` = 普通 LRC。

## 7. 初始化与生命周期

- **没有 `setup` / `init` 钩子**。初始化 = 执行一遍脚本顶层代码。
- 顶层只放定义和纯函数；异步准备（登录、换 token）放在首次方法调用里自行缓存，失败必须清缓存以便重试：

```js
let ready = null;
function ensureReady(ctx) {
  if (ready) return ready;
  ready = (async () => {
    if (!ctx.settings.token) throw ctx.error('AUTH_REQUIRED', '请先填写 Token');
    return { token: ctx.settings.token };
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
```

- 脚本会被执行多次：安装探测一次、每次新建运行时一次。任何“只应发生一次”的副作用不得放顶层。
- 运行时闲置 10 分钟被宿主回收（当前选中的搜索插件常驻）；`ctx.cache`、顶层变量随实例销毁，`ctx.storage` 不受影响。
- 宿主对插件方法的调用串行化；超时直接 kill 该 worker，不影响 UI。

### 每方法默认超时

| 方法 | 超时 |
|---|---|
| `search` / `getLyric` / `getMusicInfo` / `getMusicComments` / `getTopLists` / `getRecommend` / `getRecommendSheetTags` | 30s |
| `reportPlay` | 10s（失败静默） |
| `getMediaSource` / `getTopListDetail` / `getRecommendSheetsByTag` / `getArtistWorks` / `getAlbumInfo` / `importMusicSheet` / `importMusicItem` | 45s |
| `getMusicSheetInfo` | 60s |
| 安装 probe | 10s |
| 运行时加载 / 首次加载 | 20s |

## 8. 音源命名空间与曲目身份

### 8.1 命名空间

- 宿主只做**字符串相等比较**：两个插件声明相同 `key`，它们的 `key:id` 指向同一条记录。
- 宿主不内置、不认识任何平台。插件无需额外声明，声明同一个 key 即为共享。

### 8.2 身份规则

```text
带 sourceKey：identity = sourceKey + ':' + id
不带 sourceKey：identity = pluginId  + ':' + id
```

`pluginId` 不参与带 sourceKey 的来源的身份，只是**归属标记**：合并时取谁的数据、播放时优先找谁、兜底时排除谁。
宿主模型里对应字段就是 `Track.pluginId`（不是插件契约字段）。

### 8.3 宿主行为

| 场景 | 行为 |
|---|---|
| 搜索/聚合 | 按 identity 合并重复条目；字段更全者优先（有封面的赢）；归属取首个返回的启用插件 |
| 播放队列 | 去重 key = identity；同一首歌不会重复入队 |
| 收藏 | 存储 key = identity；插件失效后仍可由同 sourceKey 的其他插件解析播放 |
| 兜底 | 候选池 = 启用 + 实现 `getMediaSource` + 声明同一 sourceKey 的插件 |
| 内容接口 | 参数中无 `source`；混合源结果由插件自行组织，逐曲目带 `source` 标记 |
| UI | 不做“按源筛选”tab；条目上显示来源源名（取首个声明插件给的 `name`） |

边界：

1. 同 key 一方 shared 一方 private → 各算各的，互不干扰。
2. 插件声明 shared 但塞私域 ID（说谎）→ 兜底时 `NOT_FOUND`，继续下一候选，不会错播。
3. 搜索/聚合阶段不做基于标题/歌手/时长的模糊合并（现场版、Remix 会误合并）；用户产生持久化意图（收藏/入队/播放）时，宿主媒体库会按「精确 → 版本否决 → 规则 → 打分」做实体合并（见主仓 `docs/local-library-plan.md`）。
4. 合并只发生在同一次聚合返回内；持久层（队列/收藏）用 identity 关联媒体库实体。

## 9. 安装、探测与更新

### 9.1 格式探测顺序

```text
执行脚本后：
1. 捕获到 pm.definePlugin → PM
2. 否则 module.exports 含函数 → MusicFree 兼容（走 docs/compat/musicfree.md）
3. 否则出现 lx.send('inited') → LX（走 docs/compat/lx.md）
4. 都不满足 → 报错
```

三条路径完全独立，PM 不为兼容做任何妥协。

### 9.2 记录模型

`PluginRecord` 新增字段（全部可空，老数据不受影响）：

```jsonc
{
  "format": "pm" | "musicfree" | "lx",   // 安装探测写入，之后只读；驱动徽章与分支
  "apiVersion": "2.0.0",
  "minHostVersion": "0.1.16",
  "permissions": ["network", "cache"],
  "capabilities": ["search", "playback", "lyric"],
  "sources": [ /* 声明原样保存 */ ],
  "settingsSchema": [ /* 声明原样保存 */ ]
}
```

v1 记录的主键 `id` 由 `name` + `author` 的哈希推导（`pm.<8 位 hex>`），不再读声明的 `id`；`supportedMethods` 取安装时反射到的实际导出方法。

### 9.3 安装体验

- 安装方式沿用现有三种：文件选择（`.js`/`.txt`）、网络 URL、（LX 粘贴入口保留给旧脚本）。
- 下载沿用现有保护：15s 连接超时、30s 读取超时、5MB 上限、拒绝网页响应。
- 解析成功后先弹预览：`format / name / version / author / 能力 / 权限 / sources`，其中能力按分组列出中文名（"搜索 · 取链播放 · 歌词"），权限列出索要的资源；确认后落库，解析失败直接显示校验错误。
- MusicFree / LX 插件无法声明权限，预览显示「未声明（第三方格式）」，运行时按实际调用告警。

### 9.4 更新

- `GET update.url`（同 9.3 保护规则）→ 探测新版本 → `version` 逐段数字比较 → 替换 `source`。
- 有新版本时，更新弹窗展示新版本声明的 `update.log`（本次更新说明）；未提供时退回 `description`。
- 更新保留：`enabled`、`allowFallback`、用户设置值、排序位置。
- 设置合并规则：同 `key` 同 `type` 保留旧值；`type` 变化重置为 `default`；schema 删除的 key 丢弃。
- `changelogUrl` 存在时详情页展示“查看更新日志”。
- `update.url` 必须是可公开直链的 `https` `.js` 地址。仓库默认约定使用 GitHub raw
  （`https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/dist/<file>.js`），
  也可以换成自建对象存储等地址，但不能依赖需要鉴权或会插入中间页的域名。

## 10. 构建规范

**运行时**：packages/quickjs_engine 内置 **QuickJS-NG 0.14.0**（`native/CMakeLists.txt` 的 `CONFIG_VERSION="ng-0.14.0"`）。

**构建目标**：esbuild 固定如下配置：

```js
// scripts/build.mjs
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2020',        // 语法下限，QuickJS-NG 0.14.0 完全支持
  platform: 'neutral',
  minify: true,
  legalComments: 'none',
  outfile: 'dist/plugin.js',
  banner: { js: '/* pomelo-plugin v1 */' },
});
```

- esbuild 锁到精确版本（`devDependencies` 不使用 `^`）。
- `tsconfig.json`：`target: ES2020`，`lib: ["ES2023"]`，`strict: true`。

**允许**：ES2020 全部语法；ES2021–ES2023 内置方法（`replaceAll`、`findLast`、`toSorted`、`toReversed`、`Object.groupBy` 等，已在 vendored `quickjs.c` 确认存在）。

**禁止**：`import` / `export`、顶层 `await`、`import()`、`Promise.withResolvers`、`Array.fromAsync`、`Set.prototype.union/intersection/difference`、`structuredClone`，以及 DOM、Worker、Node 原生模块。

## 11. 宿主改造清单

| 位置 | 改动 |
|---|---|
| 新增 `lib/features/plugins/domain/plugin_definition.dart` | `PomeloDefinition`：解析 `definePlugin` 参数、执行第 4.3 节校验 |
| 新增 worker 内 ctx 桥 | 构造 `ctx`：`settings`/`host`/`sourceKey` 注入；`http` 复用现有 XHR 通道；`cache` 内存 KV；`log` 走现有日志桥 |
| lib/features/plugins/runtime/plugin_worker.dart | 注入不可写 `pm` 全局；捕获注册；`invoke(name, params)` 改为 `fn(ctx, params)`；返回形状统一 |
| lib/features/plugins/runtime/pomelo_plugin_runtime.dart | v1 分支：14 方法参数对象化，`Page<T>` 与实体映射到内部模型 |
| lib/features/plugins/domain/plugin_record.dart | 新增 9.2 节字段 |
| lib/features/plugins/data/plugin_repository.dart | 校验后落库；`update.url` 检查更新；v1 不做平台名推断 |
| `lib/shared/models/track.dart`（`identity`/`pluginId`/`sourceKey` 字段）+ `lib/features/plugins/compat/track_adapter.dart` + `domain/source_keys.dart` | 按 identity 规则在兼容层打标记；删除 v1 的平台推断，保留 legacy 推断不动 |
| 搜索聚合 / play_queue / 收藏 | 去重 key 换成第 8 节 identity 函数（单一工具方法） |
| lib/features/plugins/presentation/plugin_manager_screen.dart | `PM` / `MusicFree` / `LX` 徽章；安装预览弹窗；详情页展示 sources/capabilities/homepage；设置表单按 schema 渲染 |
| lib/features/playback/application/player_actions.dart | 按 `error.code` 分流兜底；owner-first 逻辑沿用 |
| lib/features/home/presentation/home_sections.dart | 榜单按 `TopListGroup` 分组渲染；「为你推荐」区块消费 `getRecommend`，按其分组逐组渲染 |
| lib/features/plugins/presentation/toplists_screen.dart | 榜单页按分组渲染 |
| docs/plugin-template.js | 改为指向本文档的占位说明 |

## 12. 模板项目 packages/pomelo-plugin

> 该目录是**独立仓库**，不纳入主项目版本管理（主仓库 `.gitignore` 已排除）。
> 本地开发时检出到 `packages/pomelo-plugin` 即可。

```text
packages/pomelo-plugin/
├── package.json          # build / check / test / host；"pm": { "apiVersion": "2.0.0" }
├── tsconfig.json
├── src/
│   ├── index.ts          # 示例插件：搜索 + 取链 + 歌词
│   ├── types.ts          # ctx / Page / Track / Setting 等类型
│   └── manifest.ts       # 声明对象（可选拆分）
├── host/
│   └── index.mjs         # 宿主模拟环境：ctx.http / crypto / cache / storage / auth 续期
├── scripts/
│   ├── build.mjs         # esbuild 配置（第 10 节）
│   ├── check.mjs         # 单插件自检：声明 / 能力 / 更新地址 / 音质档位
│   └── run.mjs           # CLI：在 Node 里直接调用插件方法
├── test/
│   ├── mock-ctx.mjs      # 轻量 ctx mock（http 路由、cache Map、settings 注入）
│   ├── host.test.mjs     # 宿主模拟环境的契约测试
│   └── plugin.test.mjs
└── README.md             # 从 clone 到装进 App 的完整步骤
```

- 不是 Dart 包，不进 `pubspec.yaml`；packages/PATCHES.md 开头注明它是独立仓库的工具项目。
- 独立验证：`host/` 提供与宿主同形（见第 5 节）的 `ctx`，插件可以脱离 App 跑真实接口：
  `node scripts/run.mjs dist/kugou.js search '{"query":"晴天","type":"music","page":1}'`。
- 自检按插件粒度执行：`node scripts/check.mjs dist/kugou.js` 只校验这一个产物；
  `npm run check:demo` / `check:kugou` / `check:kugou-concept` 是对应插件的快捷入口，
  `npm run check:all` 才扫描 `dist/` 全部产物。
- 动态自检：`node scripts/check.mjs dist/kugou.js --live [--delay 800] [--auth auth.json]`，
  按能力分组顺序真实调用（搜索→取链→歌词→榜单→推荐→歌单→歌手→专辑），
  每次调用间隔 `--delay` 毫秒防限流。未登录时受限方法记 skip，`reportPlay` 需 `--allow-write`，
  登录方法固定跳过；失败（非 skip）会以非零退出码结束。
- Flutter 侧 `test/plugins/pm_template_contract_test.dart`：用真实 `PomeloPluginRuntime` 加载模板 `dist/plugin.js`，断言声明解析、搜索、取链通过；模板未检出或未构建时自动跳过。
- 模板仓库 CI：`npm ci → npm run build → npm test`。需要跑 Dart 契约测试时，先检出模板仓库再执行 `flutter test`。

## 13. 兼容边界

| 类型 | 识别 | 处理 |
|---|---|---|
| PM | 捕获到 `pm.definePlugin` | 本规范 |
| MusicFree | 无 `pm.definePlugin`，`module.exports` 有函数 | docs/compat/musicfree.md，原样保留 |
| LX | `lx.send('inited')` | docs/compat/lx.md，原样保留 |

- 现有 13 个自有插件与 LX 脚本不迁移、不受影响。
- legacy 兼容层中的平台名推断逻辑保持不动；PM 不引入任何平台相关内容。
- 三轨长期并存，统一落在同一 `PluginRecord` 模型。

## 14. 验收标准

1. 模板 `dist/plugin.js` 能安装、搜索、取链，设置表单按 schema 渲染并保存。
2. `apiVersion: '3.0.0'`（major 不同）被拒绝并给出可读提示；`apiVersion: '2.1.0'`（minor 高于宿主）提示升级 App；`minHostVersion` 不满足同理。
3. 两个声明同一 shared key 的插件，搜索结果按 identity 合并、队列去重生效。
4. 老 MusicFree / LX 插件行为与改动前完全一致。
5. `flutter analyze` 无告警，契约测试与全部单测通过。
6. 插件返回 `TopListGroup[]` 时首页与榜单页按组展示；实现 `getRecommend` 的插件在首页出现推荐区块，返回扁平 `Sheet[]` 兜底为一个「为你推荐」区块，返回 `RecommendGroup[]` 时逐组展示。
7. 未声明 `network` 却调用 `ctx.http` 时，宿主日志出现一条 warning，调用本身仍然成功（当前阶段不阻断）。
8. 安装预览按能力分组展示中文名，权限行列出 `network` / `cache` 等资源名；MusicFree / LX 显示「未声明（第三方格式）」。

## 15. 实施顺序

1. 本文档 + `packages/pomelo-plugin`（不动宿主，先能产出合法插件）。
2. `pm` 注入、`definePlugin` 捕获、`PomeloDefinition` 校验。
3. ctx 桥 + v1 调用的 14 个方法适配。
4. 安装校验、设置表单、徽章、错误码分流、identity 去重。
5. 契约测试 + 文档同步（README、ARCHITECTURE）。

每步单独提交、单独可验证；第 1 步即可交付用于开发插件。
