<h1 align="center" style="padding-top: 60px;padding-bottom: 40px;">
    <a href="https://electerm.org">
        <img src="https://github.com/electerm/electerm-resource/raw/master/static/images/electerm.png" alt="electerm" />
    </a>
</h1>

[![npm version](https://img.shields.io/npm/v/electerm.svg)](https://www.npmjs.com/package/electerm)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/electerm/electerm-npm/blob/master/LICENSE)
[![GitHub release](https://badgers.space/github/release/electerm/electerm?corner_radius=m)](https://github.com/electerm/electerm/releases)

[English](https://github.com/electerm/electerm-npm/blob/master/README.md) | [中文](https://github.com/electerm/electerm-npm/blob/master/README_cn.md)

> 这是 **electerm 的 npm 安装器**，不是 electerm 应用本身。
> 应用源码在 [electerm/electerm](https://github.com/electerm/electerm)。
> 本仓库（[electerm/electerm-npm](https://github.com/electerm/electerm-npm)）只包含 npm 安装器和发布流程。

## 这是什么？

`npm i -g electerm` 会安装一个小安装器：自动识别你的操作系统 / CPU 架构，从 [electerm releases](https://github.com/electerm/electerm/releases) 下载对应的预编译二进制包，并通过 `electerm` 命令启动。

包版本与 electerm 发行版版本一一对应，例如 `electerm@5.5.16` 安装的就是 `v5.5.16` 的二进制包。

## 安装

要求：Node.js >= 16。

```bash
npm i -g electerm
```

安装过程会自动执行 `postinstall`（`node npm/install.js`）下载对应平台的二进制包，无需手动下载。

如果下载失败（网络 / 代理问题），无需重装包，直接重试即可：

```bash
node "$(npm root -g)/electerm/npm/install.js"
```

### 下载镜像（自动选择最快）

二进制包会发布到多个镜像 —— GitHub、R2（`r2.electerm.org`）、gh-proxy（`mirror.electerm.org`）和 AtomGit（国内）。安装器默认并行探测所有镜像（各发一个小的 range 请求），从最快且可用的镜像下载，若下载失败、长时间卡住、或下到的文件不是发布的 release 资产，则自动切换到下一个。

每次下载都会校验 SHA-256，期望值取自与"提供文件的那个镜像"对应的校验和来源——与 electerm 更新器的划分一致：

| 镜像 | 校验和来源 |
| --- | --- |
| GitHub、R2、gh-proxy、SourceForge | `https://electerm.org/sha256/<资产名>.checksum` —— 一行 `sha256sum` 格式：`<64 位十六进制>  <资产名>` |
| AtomGit | `https://atomgit.com/electerm/electerm/releases/download/<tag>/checksum.json` —— 资产名到摘要的映射，由同步发行版到 AtomGit 的工作流写入 |

两者都通过 https 获取，且与提供压缩包的 URL 相互独立。每个来源最多读一次，且只在真正要从依赖它的镜像下载时才读。校验不通过的文件会被删除并换下一个镜像；某个镜像的校验和读不到时，直接跳过它、一个字节都不下载——因此 electerm.org 不可达时 AtomGit 这条路仍然可用，反之亦然。大小和 gzip 头会先查，作为低成本的快速排除，明显的错误页不必先哈希 150 MB 才被拒。

如果某个镜像最终用明文 http 返回内容、或跳转到明文 http，安装器会拒绝并换源（https 起步的下载绝不会在明文链路里完成）。SourceForge 需要显式开启
（`ELECTERM_MIRROR=sourceforge`）：它自己的跳转链就会降级到 http，所以 `auto` 永远不会选它。
即使走它，包同样要过 SHA-256 校验——这正是明文 http 内容可以被接受的前提。

文件大小会与发布信息比对：大小不符的镜像直接跳过；如果只有一个镜像应答且大小不符，则把它排到最后再试，由下载后的校验裁决。如果所有应答的镜像都认为大小是另一个值且彼此一致，则判定发布信息过期——继续安装但按镜像一致的大小校验（并打印警告），而字节是否为真正的 release 仍由发布的 SHA-256 裁决；如果这些镜像之间也互相矛盾，则弃用它们，回到发布信息所描述的 GitHub 源。

可用环境变量调整：

| 变量 | 作用 |
| --- | --- |
| `ELECTERM_MIRROR` | `auto`（默认：探测全部、选最快、失败自动切换）、`off`（仅 GitHub，仍遵循 `GITHUB_PROXY`），或锁定单一镜像：`github`、`r2`、`gh-proxy`、`sourceforge`（明文 http）、`atomgit`（锁定后不回退）。写错值会直接报错，不会静默退回 `auto`。 |
| `ELECTERM_MIRROR_SAMPLE_KB` | 每个镜像的探测采样大小（KB，默认 512，上限为资产大小 / 8192 KB） |
| `ELECTERM_MIRROR_TIMEOUT` | 单个镜像探测超时（毫秒，默认 8000，上限 60000） |
| `ELECTERM_DOWNLOAD_MIN_BPS` | 绝对卡死下限：宽限期过后连续两个 30 秒窗口的平均速率都低于该字节/秒即判定卡死并换源（默认 512；`0` 关闭速率下限，完全收不到数据的看门狗仍然生效）。另外，实际速率掉到探测实测速率的十分之一以下（上限 64 KB/s）也会放弃该镜像，用于识别"探测时很快、随后被限流"。 |
| `ELECTERM_DOWNLOAD_MAX_HOURS` | 按当前速率算完整下载要超过该小时数就放弃换源（默认 3；`0` 关闭）。这条负责兜住没被探测过的锁定镜像、以及不报大小的响应，且与 `ELECTERM_DOWNLOAD_MIN_BPS` 相互独立。 |
| `ELECTERM_DOWNLOAD_HEADERS_MS` | 镜像多久不返回响应头就放弃换源（毫秒，默认 30000；只有极慢链路才需要调大） |
| `GITHUB_PROXY` | 显式 GitHub 代理：优先使用代理后的 GitHub 地址并跳过探测（显式设置 `ELECTERM_MIRROR=auto` 时仍会探测），其余镜像仍作为失败回退（除非锁定了单一镜像；`ELECTERM_MIRROR=github` 锁定 GitHub，仍走该代理）。只有 `github.com` 的 URL 会走代理。 |

```bash
# 强制指定镜像
ELECTERM_MIRROR=atomgit npm i -g electerm

# 跳过测速，直接从 GitHub 下载
ELECTERM_MIRROR=off npm i -g electerm

# 使用自己的 GitHub 代理
GITHUB_PROXY=https://your-proxy.example npm i -g electerm
```

不安装、只查看本机各镜像的测速排名：

```bash
node "$(npm root -g)/electerm/npm/mirrors.js"
```

## 使用

```bash
electerm
```

- macOS：把 `electerm.app` 安装到 `/Applications`，然后启动 `/Applications/electerm.app/Contents/MacOS/electerm`。
- Windows：启动 `<global-node-modules>/electerm/electerm/electerm.exe`。
- Linux：启动 `<global-node-modules>/electerm/electerm/electerm`（除非 `chrome-sandbox` 已是 root 属主且权限为 `4755`，否则会自动加上 `--no-sandbox`）。

多余的命令行参数会透传给应用，例如 `electerm --help`。

## 升级 / 重装 / 卸载

```bash
# 升级到最新版
npm i -g electerm@latest

# 安装指定版本（对应 electerm 发行版 tag vX.Y.Z）
npm i -g electerm@5.5.16

# 强制重新下载当前版本的二进制包
node "$(npm root -g)/electerm/npm/install.js"

# 卸载
npm rm -g electerm
```

macOS 上卸载 npm 包不会删除 `/Applications/electerm.app`，如需删除请手动处理。

## 支持的平台

| 系统 | 架构 | 安装的包 |
| --- | --- | --- |
| Windows 10+ | x64, ia32 | `electerm-<ver>-win-x64.tar.gz` |
| Windows 10+ | arm64 | `electerm-<ver>-win-arm64.tar.gz` |
| Windows 7 | x64 | `electerm-<ver>-win7.tar.gz` |
| macOS 11+ | x64 | `electerm-<ver>-mac-x64.dmg` |
| macOS 11+ | arm64 | `electerm-<ver>-mac-arm64.dmg` |
| macOS 10.x | x64 | `electerm-<ver>-mac10-x64.dmg` |
| Linux | x64, arm64, armv7l, loong64 | `electerm-<ver>-linux-<arch>.tar.gz` |
| Linux（glibc < 2.34） | x64, arm64, armv7l, loong64 | `electerm-<ver>-linux-<arch>-legacy.tar.gz` |
| Linux | riscv64, ppc64le | `electerm-<ver>-linux-<arch>.tar.gz`（无 legacy 版本） |

说明：

- 64 位机器上的 32 位 Node（`ia32`）会安装 64 位构建。
- glibc < 2.34 的 Linux（如 UOS / 麒麟 / Ubuntu 18.04），在有 `-legacy`（glibc 2.17+）构建时会自动选用。
- `riscv64` / `ppc64le`（仅小端）没有 `-legacy` 构建，即使是旧 glibc 也会用标准构建。
- Linux 可选开启 Electron sandbox：
  `sudo chown root:root <pkg>/electerm/chrome-sandbox && sudo chmod 4755 <pkg>/electerm/chrome-sandbox`。

## 工作原理

1. `postinstall` 从 `https://electerm.org/version.html` 读取最新版本，从 `https://electerm.org/data/electerm-github-release.json` 读取发行版资源列表。
2. 根据 `os.platform()` / `os.arch()`（外加 win7 / mac10 / linux-legacy 识别）确定要下载的资源。
3. 探测各镜像并选用最快的，下载并解压到 `<package>/electerm/`（Linux/Windows），macOS 则把 `.app` 安装到 `/Applications`。
4. `electerm` 可执行脚本（`npm/electerm`）负责找到并启动该二进制文件。

发布由 electerm 发行版自动触发（[`npm.yml`](https://github.com/electerm/electerm-npm/blob/master/.github/workflows/npm.yml)），详见 [CONTRIBUTING.md](https://github.com/electerm/electerm-npm/blob/master/CONTRIBUTING.md)。

## 关于 electerm

electerm 是一款开源终端，支持 SSH、SFTP、Telnet、串口、RDP、VNC、Spice 和 FTP (Linux, Mac, Windows, Android, HarmonyOS, iOS)。

<p>
  <a href="https://electerm.org/zh-cn/#windows"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/windows.svg" width="104" alt="下载 Windows 版"></a>
  <a href="https://electerm.org/zh-cn/#mac"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/mac.svg" width="104" alt="下载 macOS 版"></a>
  <a href="https://electerm.org/zh-cn/#linux"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/linux.svg" width="104" alt="下载 Linux 版"></a>
  <a href="https://electerm.org/zh-cn/#android"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/android.svg" width="104" alt="下载 Android 版"></a>
  <a href="https://electerm.org/zh-cn/#harmony"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/harmony.svg" width="104" alt="下载 HarmonyOS 版"></a>
  <a href="https://electerm.org/zh-cn/#ios"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/ios.svg" width="104" alt="下载 iOS 版"></a>
</p>

<p>
  <a href="https://electerm.org/zh-cn/#windows-win7">Windows&nbsp;7</a>&nbsp;·&nbsp;<a href="https://electerm.org/zh-cn/#mac">macOS&nbsp;10.15+</a>
  &emsp;
  <a href="https://electerm.org/zh-cn/#linux-x86_64_legacy">Ubuntu&nbsp;18.04</a>&nbsp;·&nbsp;<a href="https://electerm.org/zh-cn/#linux-x86_64_legacy">UOS</a>&nbsp;·&nbsp;<a href="https://electerm.org/zh-cn/#linux-x86_64_legacy">麒&#8288;麟</a>
  &emsp;
  <a href="https://electerm.org/zh-cn/#linux-loong64">龙&#8288;芯</a>&nbsp;·&nbsp;<a href="https://electerm.org/zh-cn/#linux-riscv64">RISC&#8209;V</a>&nbsp;·&nbsp;<a href="https://electerm.org/zh-cn/#linux-ppc64le">PowerPC</a>
</p>

主要特性（完整文档见[主仓库](https://github.com/electerm/electerm)）：

- 终端 + 文件管理，ssh/sftp/ftp/telnet/serialport/RDP/VNC/Spice
- 全局快捷键切换窗口（默认 `ctrl + 2`）
- 多语言支持（[electerm-locales](https://github.com/electerm/electerm-locales)）
- 公钥 / 密码 / ssh-agent / 证书 / OTP 登录，隧道、跳板机
- Zmodem（`rz`/`sz`）与 [trzsz](https://github.com/trzsz/trzsz)（`trz`/`tsz`）
- 主题、透明窗口、背景图
- 全局 / 会话代理、快捷命令、经 gist / webdav / electerm cloud 同步
- AI 助手、MCP 组件、deep link（`ssh://`、`telnet://`）、命令行用法

相关链接 / 项目：

- [官网 / 下载](https://electerm.org) · [Releases](https://github.com/electerm/electerm/releases) · [视频教程](https://electerm.org/videos)
- [文档](https://docs.electerm.org) · [主题](https://theme.electerm.org) · [Docker](https://github.com/electerm/electerm-web-docker) · [在线演示](https://demo.electerm.org)
- [Android](https://github.com/electerm/electerm-android) · [HarmonyOS](https://github.com/electerm/electerm-harmony) · [网页版](https://github.com/electerm/electerm-web)
- [electerm online](https://cloud.electerm.org) · [electerm AI](https://ai.electerm.org)
- [Apple App Store](https://apps.apple.com/us/app/electerm/id6792971552) · [华为应用市场](https://appgallery.huawei.com/app/detail?id=org.electerm.electerm) · [Microsoft Store](https://www.microsoft.com/store/apps/9NCN7272GTFF) · [Snap Store](https://snapcraft.io/electerm)
- [deb 源](https://repos.electerm.org/deb) · [rpm 源](https://repos.electerm.org/rpm)

## 问题反馈 / 支持

- 安装器问题（`npm i -g electerm` 失败、下错二进制、启动失败）：请提 issue 到 [electerm-npm](https://github.com/electerm/electerm-npm/issues)。
- 应用本身的 bug / 功能建议：请提 issue 到 [electerm/electerm](https://github.com/electerm/electerm/issues)，或发起 [discussion](https://github.com/electerm/electerm/discussions)。
- 语言文件：[electerm-locales](https://github.com/electerm/electerm-locales)。

## 参与贡献

本仓库只放安装器（`npm/`）和发布流程。目录结构、测试（`npm test`、`npm run test-network`、`npm run pack-check`）与发行版驱动的发布流程见 [CONTRIBUTING.md](https://github.com/electerm/electerm-npm/blob/master/CONTRIBUTING.md)。

## 更新日志

见 [electerm releases](https://github.com/electerm/electerm/releases) —— npm 版本与之 1:1 对应。

## License

MIT
