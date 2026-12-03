# 发布到 npm（网页版教程）

先纠正一个常见误解：**npm 没有「在网页上点一下上传」的发布入口**。`www.npmjs.com`
只负责注册账号、验证邮箱、开两步验证、管理包页面和团队成员；真正把一个包送上
registry 的唯一途径是命令行 `npm publish`。所以这份教程按「网页上要做什么 → 本机
要敲什么」分开写。

> 这个文件写在仓库根目录、但没有列进 `package.json` 的 `files`，所以它不会被打进
> npm 包，只给维护者看。

---

## 0. 一次性准备（都在网页上完成）

1. 打开 <https://www.npmjs.com/signup>，注册账号（用户名会成为包页面的作者名）。
2. 收邮件并**验证邮箱**。没验证的账号 `npm publish` 会被拒绝（`E403 Email verification required`）。
3. 打开 <https://www.npmjs.com/settings/~/profile>，强烈建议在 **Two-Factor Authentication**
   里开启 2FA（npm 现在也要求高权限操作走 2FA）。开启后发布时要输一次性验证码，
   命令里用 `--otp=123456` 传，或者让 npm 交互式问。
4. 免费额度：**公开包不限量、免费**；只有 private 包要付费（约 $7/用户/月），所以
   `package.json` 里的 `"private": true` 必须删掉——本项目已经删了。

## 1. 本机登录

```powershell
cd D:\JAVA项目\dsh-idea-plugin
npm adduser        # 第一次；已有账号用 npm login
npm whoami         # 打印用户名 = 登录成功
```

`npm adduser`/`npm login` 会打开浏览器让你在网页上点授权，终端随后显示
`Logged in as <用户名> on https://registry.npmjs.org/.`。如果一直卡在浏览器，可以
用 `npm login --auth-type=web`（默认）或生成 **Granular Access Token**（网页：
<https://www.npmjs.com/settings/~/tokens>）后写进 `~/.npmrc`：

```ini
//registry.npmjs.org/:_authToken=npm_xxxxxxxxxxxxxxxxxxxx
```

## 2. 发布前自查（不发错版本的关键）

```powershell
npm test                 # 三套离线测试：宿主半、浏览器半、快捷键
npm pack --dry-run       # 只看会打包哪些文件，不生成 tgz
```

`--dry-run` 应该看到 19 个文件、约 110 kB，包含 `lib/`（含 `executables.js`、
`text.js`）、`client.js`、`cordis.patch.yml`、`icon.svg`、`locale/`、两个 README、
`CHANGELOG.md`、`LICENSE`、`THIRD-PARTY-NOTICES.md`。`docs/` 和 `scripts/` 不在包里
（`docs/` 只服务于仓库读者和 coding agent，`scripts/` 是测试）。

判断标准很简单：**`files` 白名单是唯一合同**。本地 link 进 profile 时目录里的文件
全都在，链接安装会掩盖「新文件没写进 `files`」的问题；tarball 不会。

## 3. 发布

```powershell
npm publish
```

- 包名是 `dsh-idea-plugin`（无 scope），公开包默认 public，不需要 `--access`。
- 如果需要 scope（如 `@yourname/dsh-idea-plugin`），第一次发布要加
  `--access public`，否则默认 private、需要付费组织。
- 开了 2FA：`npm publish --otp=123456`。
- 想带来源证明（provenance，需在 GitHub Actions 里）：`npm publish --provenance`。

成功时终端会打印：

```text
+ dsh-idea-plugin@1.0.0
```

## 4. 验证

```powershell
npm view dsh-idea-plugin version          # → 1.0.0
npm view dsh-idea-plugin dist.tarball     # 看 registry 上的实际 tarball 地址

# 在空目录里真正装一遍
mkdir $env:TEMP\npm-try; cd $env:TEMP\npm-try
npm init -y; npm i dsh-idea-plugin
```

网页侧检查：

| 看什么 | 地址 |
|---|---|
| 包页面 | <https://www.npmjs.com/package/dsh-idea-plugin> |
| 版本历史 / README 渲染 | 同上页面右侧与正文 |
| 国内镜像（自动同步，急用可手动触发） | <https://npmmirror.com/sync/dsh-idea-plugin> |
| 谁有发布权 | <https://www.npmjs.com/package/dsh-idea-plugin/access> |

## 5. 在 DSH 里安装

发布完成后，用户不需要 GitHub：

1. DSH → **设置 → 插件 → 安装第三方插件**，输入包名 `dsh-idea-plugin`；
2. 启用后刷新页面。

这条路宿主只向 registry 要版本号，不会触发那个 5 秒的 GitHub 预检查，所以之前
「连接 GitHub 超时」的问题自然绕开。国内网络慢就点弹窗里的「改用国内镜像」，或先
`npm config set registry https://registry.npmmirror.com`。

## 6. 以后发版

```powershell
# 1. 改代码 + 更新 CHANGELOG.md 的 Unreleased/版本段落
npm version patch --no-git-tag-version   # 或 minor / major；只改 package.json + lock
git commit -am "chore: release X.Y.Z"
git push origin-ssh HEAD
npm publish
```

`--no-git-tag-version` 是有意的：本仓库的发布提交走同一个分支，不推 tag，版本号由
`package.json` 和 `CHANGELOG.md` 记录。

版本号规则：修 bug 用 `patch`，加功能用 `minor`，破坏性改动用 `major`。**同一个版本
号发布后不可覆盖**，必须换号。

## 7. 发错了怎么办

| 情况 | 处理 |
|---|---|
| 刚发几分钟，还没人依赖 | 72 小时内 `npm unpublish dsh-idea-plugin@1.0.0`，然后修好换号重发 |
| 已有人依赖 | 只能 `npm deprecate dsh-idea-plugin@1.0.0 "reason"`，让安装的人看到警告 |
| 只是想改 README / 描述 | 直接改仓库 README，npm 页面会在下次发布或手动刷新后更新；无需发新版本也能改 description（网页上改不了，得 `npm pkg set` 后发版） |

## 8. 常见报错对照表

| 报错 | 含义 | 处理 |
|---|---|---|
| `ENEEDAUTH` | 没登录 | `npm adduser` / 配 token |
| `E403 Email verification required` | 邮箱没验证 | 去网页收信验证 |
| `E403 You do not have permission to publish` | 名字被别人占用，或你不是该包 owner | 换名字，或让对方 `npm owner add <你> dsh-idea-plugin` |
| `E409` / `EPUBLISHCONFLICT` | 这个版本号已经存在 | `npm version patch` 后重发 |
| `E402 Payment Required` | 在发私有包 | 删 `private` 或加 `--access public` |
| `EOTP` / `one-time password required` | 开了 2FA | 加 `--otp=123456` |
| `EPUBLISHCONFLICT` + 名字像官方包 | npm 保留名/相似名限制 | 换个不混淆的名字 |
| `ETIMEDOUT` / `ECONNRESET` | 到 registry 的网络问题 | 重试；或 `npm config set registry https://registry.npmmirror.com` 后**仅用于安装**（发布仍建议回官方源） |

> 注意：用国内镜像**安装**没问题，但**发布**必须指向官方 `registry.npmjs.org`
> （npmmirror 是只读镜像，不接受 publish）。

## 9. 自动化发布（可选）

在 GitHub 仓库里加 `.github/workflows/publish.yml`，用网页生成的 **Granular Access
Token**（权限只给 `dsh-idea-plugin` 的 read+write，勾选 bypass 2FA）存成仓库 secret
`NODE_AUTH_TOKEN`：

```yaml
name: publish
on:
  push:
    tags: ['v*']
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write        # 用于 --provenance
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          registry-url: https://registry.npmjs.org
      - run: npm ci
      - run: npm test
      - run: npm publish --provenance --access public
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NODE_AUTH_TOKEN }}
```

之后发版只剩三步：`npm version patch` → `git push --follow-tags` → 等 CI。

## 10. 费用与规则速查

| 项目 | 规则 |
|---|---|
| 公开包 | 免费、不限量 |
| 私有包 | 付费（npm Pro/Teams，约 $7/用户/月起） |
| 覆盖版本 | 不允许 |
| 撤回 | 发布后 72 小时内可 unpublish，之后只能 deprecate |
| 名字归属 | 先到先得；`dsh-idea-plugin` 目前未被占用，尽快发布占位 |
| 2FA | 高权限操作（发布、改权限）会要求 OTP |
| 国内下载 | 用 npmmirror 镜像，发布仍走官方源 |
