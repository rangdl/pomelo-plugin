# 暂不实施的平台与阻塞原因

> 收录标准：**只有单一参考实现，且该实现依赖 PM 宿主不具备的能力**（本机进程、DRM、外部下载器）。这些平台不写"伪方案"，避免实施时才发现跑不通。

## 1. 判定表

| 平台 | 参考来源数 | 核心依赖 | 结论 |
|---|---:|---|---|
| YouTube Music | 1（MyGo `ytm.js`） | `yt-dlp` / `ffmpeg` 子进程；`permissions.process` | ⛔ 不做 |
| Spotify | 1（MyGo `spotify.js`） | Widevine CDM / 外部解密服务 | ⛔ 不做 |
| Apple Music | 1（MyGo `apple.js`） | Go 编译的解密 helper 子进程 | ⛔ 不做 |
| Tidal / Deezer / Qobuz | 0（未调研到可用实现） | 各自 DRM/授权 | ⛔ 不做 |
| 播客 / 有声书 | 0 | 各家独立 API，无统一契约 | 不做（另立项目） |
| 本地/自建曲库（Navidrome、Subsonic） | — | HTTP + 标准协议 | 可做，但不属于"音乐平台插件"，另议 |

## 2. YouTube Music

MyGo 的实现路径：

```text
搜索：调用 yt-dlp 的 JSON 输出
取链：yt-dlp -f bestaudio → 得到 webm/m4a → ffmpeg 转码/封装
```

PM 插件运行在 QuickJS 沙箱里，`ctx` 没有进程、文件系统、子进程能力；`ctx.http` 也不能执行外部二进制。没有 `yt-dlp` 就拿不到签名后的音频地址。

**解冻条件**：宿主提供受控的 `ctx.process`（白名单二进制 + 超时 + 参数校验），并且允许插件声明依赖。在这之前不做。

## 3. Spotify

MyGo 的实现依赖：

- Widevine CDM 解密；
- 或者把 track id 交给外部解析服务。

PM 没有 DRM 模块，也不应该内置解密。`ctx.crypto` 只有 MD5/SHA1/AES/RSA，无法处理 Widevine 的许可证与密钥链。

**解冻条件**：官方开放播放 API（目前没有），或宿主集成合规的 DRM 模块。不做。

## 4. Apple Music

MyGo 通过一个随插件分发的 Go helper 完成：

```text
Apple Music API → 取 m3u8 → helper 解密 → 输出音频
```

同样是子进程 + DRM，PM 两条都不具备。

**解冻条件**：同 YouTube Music 的进程能力 + 合规解密授权。不做。

## 5. 为什么不为它们写"可实施方案"

- 单一来源意味着参数/算法没有被第二套实现交叉验证，写出来也无法保证直接可跑；
- 依赖本机进程的插件即使把 JS 部分写全，到宿主里仍然会在"取链"这一步失败；
- 用假 URL、第三方聚合 API 或"让用户自己装 yt-dlp"来凑，会让插件在应用商店/审核环境里不可用。

## 6. 如果以后要解冻，需要宿主补的能力

| 能力 | 用途 | 最小契约 |
|---|---|---|
| `ctx.process.run(bin, args, {timeout, cwd})` | yt-dlp / ffmpeg / Apple helper | 白名单、参数数组、超时、stdout/stderr 上限 |
| `ctx.fs`（受控临时目录） | 下载分片、转码中间文件 | 插件隔离目录、5MB 配额 |
| DRM 模块 | Spotify / Apple Music | 合规许可，不建议做 |

## 7. 当前可交付的平台清单

已完成详细方案、可直接进入编码：

`qianqian`、`kuwo`、`migu`、`netease`、`qq`（Cookie 登录）、`bodian`、`kugou`（维护）、`bilibili`、`qishui`（部分能力）。

共 9 个平台，全部有 ≥2 套独立实现交叉验证。
