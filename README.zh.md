# dsh-idea-plugin

**IDEA 式的类检索、文件检索和只读 Git 浏览器，做成 DSH 右侧栏面板，和 `dsh-ide` 并排。**

IntelliJ IDEA 里「按类名找类」是 `Ctrl+N`；在 DeepSeek Harness 里 `Ctrl+N` 已被桌面端的「新建会话」占用，所以本插件把同一个手势放在 **`Ctrl+Shift+N`**（macOS 上是 `Cmd+Shift+N`）：一个右侧面板在后台索引 Java 源码，按 IDEA *symbol chooser* 的方式检索，并就地查看差异。

- **全项目类检索** — 类名、包片段、路径片段、驼峰缩写都能用（`COS`、`shop/order`、`Shop-CommerceOrder`、`billing.CommerceOrderService`）；结果排序、分页，并可按声明类型（class / interface / enum / annotation）过滤。
- **先预览再打开** — 单击在列表右侧看声明上下文；双击 / 回车 / 右键「在标签页中打开」才新开 tab 并滚动到声明行。
- **文件也能搜** — 同样的分页与预览，覆盖**所有**文件，不只 Java。
- **只读 Git** — 分支、上游、领先/落后、暂存与未暂存变更、彩色差异；可按「列表 / 目录 / 模块」分组，支持全部展开与全部折叠；任何改动（含未跟踪文件）都能直接开源码 tab。
- **源码 tab 内 `Ctrl+F`** — IDE 风格查找条，全部匹配高亮、当前匹配加深、`Enter` / `Shift+Enter` 逐个跳转。

Git 部分**不写**仓库：没有 stage、commit、checkout，也不会执行任何会改仓库的 git 命令。

## 整体实现

两半，一条进程边界。浏览器半只负责渲染，从不碰文件系统；宿主半拥有全部读取。两者只通过 Host 自己 web 服务上的一个**带鉴权的 POST 前缀**通信——与页面同源，所以会话 cookie 自动随 `fetch` 带走，客户端不需要额外存凭据。

```mermaid
flowchart LR
  subgraph Browser["浏览器半 — client.js（无构建步骤）"]
    Panel["面板：文件 / 类检索 / Git<br/>结果列表 + 预览 + 分页"]
    FileTab["idea-file 标签页<br/>只读源码 + Ctrl+F"]
  end

  subgraph Host["宿主半 — lib/（Node，跑在 DSH 里）"]
    API["POST /dsh-idea-plugin/api/*<br/>围栏 → 路由 → JSON"]
    Idx["indexer.js<br/>解析 · 缓存 · 监听 · 排序"]
    Git["git.js<br/>execFile，只读 argv"]
    Env["preflight.js<br/>环境预检"]
  end

  Cache[("索引缓存<br/>%LOCALAPPDATA%/dsh-idea-plugin/index")]
  Src[("根目录下的 .java / 任意文件")]
  GitBin["git（自动定位）"]

  Panel -- "fetch，同源" --> API
  FileTab -- "fetch，同源" --> API
  API --> Idx
  API --> Git
  API --> Env
  Idx <--> Cache
  Idx -- "读取 + fs.watch" --> Src
  Git -- "rev-parse · status · log · diff" --> GitBin
```

### 一次检索的完整链路

```mermaid
sequenceDiagram
  autonumber
  participant U as 你
  participant P as 面板（浏览器）
  participant H as 宿主 API
  participant I as 索引器
  participant D as 缓存

  U->>P: 输入 "Shop-CommerceOrder"
  P->>H: POST /index/search {query, offset, limit, kinds}
  H->>I: search(root, query, 分页)
  I->>D: 载入快照（每个根目录一次）
  alt 快照与磁盘一致
    I-->>H: 排序后的分页 + 总数
  else 文件有变化
    I-->>H: 旧快照 + rebuilding: true
    I->>I: 后台重建
    I->>D: 建完落盘
  end
  H-->>P: {results, total, state}
  P->>P: 渲染列表；单击右侧预览声明
  U->>P: 双击 / 回车
  P->>H: POST /index/file {file, line}
  H-->>P: 带行号的源码（≤ 1 MiB、≤ 4000 行）
  P->>P: 新开 idea-file tab，滚到该行，Ctrl+F 就绪
```

### 索引生命周期

IDEA 不是等你敲第一个字才索引，而是打开工程就索引、之后保持最新。本插件同理：

```mermaid
stateDiagram-v2
  [*] --> Restoring: 启用插件
  Restoring --> Ready: 缓存载入且目录未变（≈0.8 s）
  Restoring --> Building: 无缓存 / 文件有变
  Ready --> Building: fs.watch 事件或 mtime 变化
  Building --> Ready: 解析完成（每 20 个文件让出一次）
  Building --> Ready: 重建期间查询 → 返回旧快照并标 rebuilding
  Ready --> [*]: 停用插件 → 释放 watcher 与轮询
```

每个文件以 `mtime` + 大小作键，所以一次构建只重解析变化的文件；改一个文件就是一个文件，不是整个工程。

## 环境要求

插件本身**不需要额外安装任何东西**：唯一的运行时依赖 [`java-parser`](https://github.com/jhipster/prettier-java) 随插件一起装好，解析 Java **不需要 JDK**。

| | |
|---|---|
| DSH | 带右侧栏（`dsh-client-ui-sidebar-right`）的桌面版，0.2.x |
| Node.js | 22 及以上（用 Host 自带运行时） |
| Git | 任意版本；插件会自己定位，只有 Git 视图需要 |
| Java | **不需要**，解析器随插件分发 |

插件行与右侧栏标签显示的名字是 **`dsh-idea-plugin`**，与 npm 包名一致，装完不用在「包名」和「显示名」之间换算。

### git 从哪里来

GUI 进程的 `PATH` 不一定和终端一致：Git for Windows 可以装好却不写 `PATH`，从快捷方式启动的桌面应用可能带着一份过期的环境变量，macOS 上 Xcode 命令行工具也不在 `/usr/bin`。所以插件不信单一环境变量，而是按四步定位，命中即停：

1. 该插件行配置里的 `gitPath`（`cordis.patch.yml`，见 [配置](#配置)）；
2. 环境变量 `DSH_IDEA_GIT`；
3. Host 的 `PATH` 里每一个目录，按顺序；
4. 各平台的常见安装目录 —— `%ProgramFiles%\Git\cmd`、`%LOCALAPPDATA%\Programs\Git\cmd`、GitHub Desktop 自带的 git、Chocolatey、Scoop、`/opt/homebrew/bin`、`/usr/local/bin`、`/Applications/Xcode.app/.../usr/bin` 等。

解析到的绝对路径会被缓存；如果它失效了（git 被移动或卸载），会在报错前重新找一次。环境预检会把找到的路径显示出来，所以「我终端里明明有 git」在面板里就有答案。

### 配置

插件行认两个可选的字符串配置：

```yaml
- id: dsh-idea-plugin
  name: "dsh-idea-plugin"
  config:
    gitPath: "C:/Program Files/Git/cmd/git.exe"
```

| 键 | 含义 |
|---|---|
| `gitPath` | 要使用的 `git` 绝对路径，优先于其它所有查找方式 |
| `DSH_IDEA_GIT`（环境变量） | 同上，适合 CI 或不便改 profile 的场景 |

### 环境预检

面板一打开就会问宿主「这套安装缺什么」（`POST /api/env/check`），只有真出问题时才显示一条可关闭的提示条：

- 解析器缺失 → 类检索退化为正则模式（只识别顶层类型）；
- `git` 在 `PATH` 和常见安装目录里都找不到 → Git 视图不可用（类检索与文件搜索不受影响）；位置特殊时用 `gitPath` 或 `DSH_IDEA_GIT` 指定；
- 缓存目录不可写 → 每次启动都要重建索引；
- 宿主服务缺失（`fs` / `webServer` / `connection`）→ 直接指出缺哪一个。

每条都给出可直接执行的修复命令，例如 `winget install --id Git.Git -e --source winget`。同一份结果在启用插件时也会写进 DSH 日志，所以还没打开面板就能看出环境问题。

**不做自动安装。** 一个源码浏览器去装系统级软件，意味着联网、通常还要提权、并且会运行你并没有要求的安装器，所以这里选择「检测 + 告诉你确切命令」。唯一能零副作用修好的东西——缺失的缓存目录——由插件自己创建。

## 安装

插件是一个 Cordis bundle：宿主半 `lib/index.js` + 浏览器半 `client.js`。已发布到 npm，包名 `dsh-idea-plugin`，直接按名字装即可；下面几条本地路线是给「改插件本身」用的。

### 1. 从 npm 安装（推荐）

在 DSH 里：**设置 → 插件 → 安装第三方插件**，输入包名：

```text
dsh-idea-plugin
```

启用后刷新页面（**菜单 → 刷新页面**；桌面窗口不响应 `F5`）。

也可以直接在终端装进 profile：

```bash
cd ~/.dsh/profiles/desktop        # 你的 profile 目录
pnpm add dsh-idea-plugin
```

再把 `"dsh-idea-plugin"` 加进该 profile `package.json` 的 `dsh.profile.bundles` 数组（放在任意位置），然后重启 DSH。

这条路不会触发那个会超时的 GitHub 预检查——宿主只向 npm 源要版本号，所以 GitHub 访问不通时应该用这种方式。公共源慢就换镜像：

```bash
npm config set registry https://registry.npmmirror.com
```

### 2. 从本地目录安装（改插件时用）

1. 克隆仓库；
2. DSH 里 **设置 → 插件 → 安装第三方插件 → 从本地目录**，指向克隆目录；
3. 启用并刷新页面。

link 进去的目录会忽略 `files` 白名单，所以「还没写进 `package.json` 的新文件」也能这样测。

### 3. 手动 link 进 profile

```bash
git clone https://github.com/aMazingSakura0521/dsh-idea-plugin.git
cd ~/.dsh/profiles/desktop            # 你的 profile 目录
pnpm add link:$HOME/projects/dsh-idea-plugin
```

再把 `"dsh-idea-plugin"` 加进该 profile `package.json` 的 `dsh.profile.bundles` 数组（放在任意位置），然后重启 DSH。

### 4. 从打包的 tarball 安装

```bash
cd dsh-idea-plugin && npm pack        # 生成 dsh-idea-plugin-1.0.0.tgz
```

用插件管理器的「从文件安装」选中它，或 `pnpm add file:./dsh-idea-plugin-1.0.0.tgz` 并同样补 `dsh.profile.bundles`。

> 依赖随插件一起走：唯一运行时依赖是 [`java-parser`](https://github.com/jhipster/prettier-java)（Apache-2.0，约 257 KB，纯 JavaScript）。没有原生模块、没有外部二进制、不需要 JDK。

## 使用

用 **`Ctrl+Shift+N`**、会话标题栏的**展开按钮**，或面板的 **`+` → 「按名称检索 Java 类」** 卡片打开面板。**`Ctrl+E`** 会直接打开到「最近的文件」，**`Ctrl+Shift+F`** 打开文本检索，**连按两下 `Shift`** 则打开「随处搜索」（IDEA 的手势）。

> 不用 IDEA 的 `Ctrl+N` 是因为它被 DSH 的「新建会话」占用；浏览器标签页里 `Ctrl+Shift+N` 是隐私窗口，所以在浏览器里请用标题栏按钮或 guide 卡片。选中文字或输入法组合时按的 `Shift` 不会被当作双击手势。

### 类检索

匹配是全项目的，并且忽略分隔符：

| 输入 | 命中 |
|---|---|
| `CommerceOrderService` | 同名类（精确匹配排最前） |
| `shop/order` | `shop/order` 包路径下的所有声明 |
| `Shop-CommerceOrder` | `.../shop/...` 下的 `CommerceOrder` |
| `COS` | 驼峰首字母缩写 |
| `billing.CommerceOrderService` | 全限定名 |

`↑` / `↓` 移动选中，**单击在右侧预览**，**双击 / `Enter` / 右键「在标签页中打开」** 打开文件。顶部胶囊按声明类型过滤；底部分页可选 50 / 100 / 200 / 500 条并翻页。当前类型没有结果但其它类型有时，会提示「其它类型有 N 条」。

面板会记住你的位置：打开一个文件标签页再点回检索面板时，视图、查询词、类型过滤和页码都会恢复，并用已经取回的那一页结果直接铺开，不会再问宿主一次。想强制重查就点顶部标签栏右侧的刷新按钮——它会让缓存失效并重新检索，磁盘上新加的类因此不用改查询词也能出现。

### 随处搜索

**连按两下 `Shift`**（或点顶部分段栏最左侧的放大镜）把三份列表合到一个视图里：声明、文件、最近打开的文件，按这个顺序分组。输入框为空时先给最近列表，所以不输入也能用。`↑` / `↓` 跨分组移动，单击预览，双击打开。它跑的就是单视图同样的两次内存查询，并行发出——不额外扫描、不额外解析。

右键类结果可选**查看实现类**。

### 文件

**文件**视图按文件名或路径搜索项目里的所有文件，预览、开 tab、分页与类检索一致。

工具栏左侧的 **分组：列表 / 目录 / 模块** 按钮在扁平列表和树之间切换，效果对齐 IDEA 的项目视图：

- **目录**：把命中的文件收进它所在的目录。整条链上只有一个子目录时会压缩成一行（`src/main/java/demo`），深层目录一开始就能读；每个目录行显示其下匹配数，点一下展开或收起。
- **模块**：每个构建模块（含 `pom.xml`、`build.gradle`、`build.gradle.kts` 的目录）占一行标题，下面是它自己的树，按模块根目录相对显示（不会再把模块目录重复成第一行）；不属于任何模块的文件不会被丢掉，会单独成组。
- 树模式下工具栏右侧有 **全部展开** 与 **全部收起**。树默认是**收起**的，像刚打开的 IDEA 项目视图：哪怕返回 5000 条路径，也只先画几行，等你要的时候再展开。当 **全部展开** 会展开超过 400 个文件时，会先弹确认并给出真实文件数——一次画出几千行是一次卡顿，不是偏好。

树画的是整个匹配集合而不是一页（最多 5000 条路径）；查询太宽被上限截断时，列表上方的提示会说明少了哪些行，而不是假装视图是完整的。**搜索框为空时画的是整个工程**，和 IDEA 的项目视图一致——列表一直如此，树也照做，最多 5000 条，并在提示里给出工程真实文件数。分组方式和已展开的目录会被记住，回到面板还是你离开时的样子；换一个工程则从收起重来。

### 文本

**文本**视图（或直接按 **`Ctrl+Shift+F`**）搜索文件**内容**，对应 IDEA 的 Find in Path。输入一段提示语、日志文案或代码片段（例如 `订单不存在`、`TODO`），命中的文件按文件分组、每命中一行列一条，带行号和该行内容；双击或 `Enter` 直接打开该文件并跳到那一行。

输入框下面有两个开关：**区分大小写** 和 **正则**。每页最多 300 条匹配、每次扫描有时间上限（默认 8 秒，可传 1–60 秒），所以敲一个键不会排在整仓扫描后面。**大工程一次扫描读不完**，所以列表不会假装已经扫完：输入框下方会显示「已扫描 12000 / 54922 个文件」，并提供**继续扫描剩余文件**按钮，从上次停下的位置（按文件名续扫，所以后台刷新文件列表也不会移动起点）接着扫并把新命中追加进来——「这一页满了」不等于「结果就这些」。一条都没命中但还有文件没读时，空状态会说明这一点，而不是只写「没有匹配的文本」；某个文件的命中数超过单文件 50 条上限时也会注明，不会悄悄截短。如果扫描过程中文件清单发生变化，覆盖条会如实说明并提供**重新扫描**：位置是相对某一份清单量出来的，换了一份就说明不了什么，而插在游标前面的文件按位置永远够不到。如果文件清单本身达到了上限，覆盖条会一直显示「已扫描 N 个文件」而不给总数（因为总数未知），即使这一页看起来已经扫完。

`node_modules`、`target`、`build`、`.git` 等构建输出目录与索引使用同一套跳过规则；超过 1 MiB 的文件只读前 1 MiB；开头字节含 NUL 的文件（jar、class、图片）按二进制跳过。源码后缀（`.java`、`.kt`、`.js`、`.ts`、`.vue`、`.xml`、`.md` 等）排在文档、日志与二进制之前，所以未扫完时预算先花在代码上。两个如实说明的限制：计数说的是**打开过**多少个文件，所以二进制文件、以及按二进制跳过的 UTF-16 文件也计入「已扫描」但其实不可能命中；时间上限是按批检查的，一个特别大的文件可能让本次扫描超出上限一点。

与声明索引不同，这是**扫描而不是索引**：不缓存，改完代码下一次查询就能看到，代价是每次查询都要走一遍工程；类检索与文件检索仍然走内存。

> 浏览器标签页里 `Ctrl+Shift+F` 可能被页面占用而被拒绝绑定；此时用顶部「文本」标签页即可。

### 最近的文件

**最近**视图（或直接按 **`Ctrl+E`**）按打开时间倒序列出从这个面板打开过的文件，每个工作区最多 60 条。列表存在宿主侧（与索引缓存同目录），刷新页面、清浏览器存储都不会丢。输入即可过滤，`↑` / `↓` + `Enter` 打开，右侧预览与其它视图相同。只有经由本面板打开的文件才会被记录。

> 浏览器标签页里 `Ctrl+E` 可能被页面占用而被拒绝绑定；此时用顶部「最近」标签页即可。

### 继承与实现

类结果上的**查看实现类**会先弹出一个小窗口，列出该类型本身和它工作区里的每个实现；可以输入过滤（普通子串，或像 `bdb` 这样的缩写），`↑` / `↓` + `Enter` 或点击选中的那一行，打开的是**所选类型的源码**并停在它的声明行——与 IDEA 的 *Go To Implementation* 落点一致。想看层级就右键那一行、选「查看实现类」，打开的才是**继承层级标签页**。没有实现（或索引还在建）时，仍按原来的方式直接打开层级。标签页里列出**父类型**（它 `extends` / `implements` 了什么）和工作区里**所有直接/间接的子类型与实现**，按层级缩进；单击某个类型会下钻到它自己的层级，双击打开源码。工作区外的类型（类库）会标注「未能在工程里定位」而不是悄悄丢掉；`sealed` 接口的 `permits` 列表不算 `extends`。

层级来自索引本来就会解析的 `extends` / `implements` 子句，因此不需要语言服务端，查询时也没有额外开销。方法级的「查找覆写」没有实现：没有编译器的符号表，跨类型按签名匹配只是近似，给出错误答案比不给更糟。

### 源码标签页

每个打开的文件一个 tab（标题 `File.java:42`）。`Ctrl+F` 打开查找条，`Enter` / `Shift+Enter` 在匹配间跳转，`Esc` 关闭。右键头部可复制类名 / 全限定名 / 路径；右键代码行可复制该行。

阅读区是按「长时间读代码」调的，不是按标签页的样式凑的：专门等宽字体栈（优先 JetBrains Mono）、12.5px / 22px 行距、主题的**主文本色**（浅色主题下就是接近黑，深色主题下是满亮度白）加 600 字重——细体浅灰等宽是让 Java 代码看不清的最快方式。行号槽固定宽度、带一条细分隔线、数字用等宽数位；鼠标所在行会淡淡加深。

滚动条由插件自己画，不再用宿主默认那根：右侧和底部都保留 12px 宽的车道，轨道有底色，滑块是实心圆角、悬停更明显，因此 4000 行文件的右边缘、以及超长行的底边缘都一眼能看到。只支持标准 `scrollbar-width` / `scrollbar-color` 的内核会拿到同色的 `thin` 细条。这套皮肤只作用在插件自己的滚动区域。

### Git

**Git** 视图读取面板根目录所在的仓库（默认是会话工作目录）：

- 分支、上游、领先 / 落后；
- 已暂存 / 未暂存变更，带文件类型色块与状态字母；
- 点一条看差异 —— 增删行用 DSH 警告色加粗，深色主题下也清晰；
- **分组依据 → 列表 / 目录 / 模块**，以及**展开全部 / 折叠全部**。`目录` 把 `src/main/java/com/example/...` 折叠成一行；`模块` 先按 Maven/Gradle 模块分块再折目录；
- 任何改动文件（含未跟踪）都能在源码 tab 打开。

## 索引模型

索引按 IDEA 的模型落地，而不是每次查询现 grep：

1. **启用即后台建索引** —— 无需确认，第一次搜索通常已是暖的；之前索引过的根目录从磁盘恢复（最多三个）。
2. **按文件增量** —— `mtime` 与大小都没变的文件直接复用条目，变化的文件逐个重解析。
3. **持久化** —— `<cache>/<sha1(root)>.json` 存声明，`roots.json` 记住要预热的根目录。
4. **实时更新** —— `fs.watch(root, { recursive: true })` 只重解析变化的那一个文件（400 ms 去抖）；平台不支持递归 watch 时退化为 30 s 轮询。
5. **让出事件循环** —— 每 20 个文件让出一次，重建期间查询返回上一份快照并带 `rebuilding: true`，不阻塞。

实测（5,981 文件 / 6,347 条声明的 Maven 模块）：冷建约 106 s，二次启动约 0.8 s，单文件重解析毫秒级；38,588 文件的项目约 135 s。文件名索引单独缓存（`<sha1(root)>.files.json`，后台刷新），所以在文件视图里打字不会反复遍历大目录。

**查询不再遍历目录树。** 在 40,472 个文件的仓库上，一次检索过去要先列目录并 stat 每个文件，耗时 7.3–8.4 s；现在直接从内存作答（同一语料 552–713 ms），再在后台与文件系统对齐——每个根目录只走一次，由每次按键、"转到文件"与"在工程中查找文本"共享，同一波操作最多走一次。冷工作区立刻回 `building`，而不是把请求挂住；走到文件上限或时间预算的遍历只合并、不删条目，所以被打断的扫描不会丢声明。具体数字与后续阶段见 [docs/PERFORMANCE.md](docs/PERFORMANCE.md)。

## 安全与隐私

- **需要认证** —— 每个请求都走 Host 自己的围栏 `connection.requestRejection`；缺少该服务时**fail closed**（403），未登录会话返回 401，没有可伪造的手写 header 检查。
- **不联网** —— 插件不发起任何网络请求，全部本地。
- **不写你的仓库** —— `git` 以 `execFile('git', argv)` 调用（无 shell），`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`，只用 `rev-parse` / `status` / `log` / `diff` 这些只读子命令。
- **文件读取有围栏** —— 必须是**相对工作区根目录**的路径，规范化后仍需在根目录内（拒绝 `..` 与绝对路径），必须是文本扩展名（`.jar` / `.png` 等在读字节前就以 415 拒绝），且上限 1 MiB / 4000 行。
- **信任模型** —— 面板可以读你在根目录框里填的任何目录，所以它的权限和 DSH 进程的账号一样大。这是刻意的：指到一个大源码树正是它的用途；但它不能写。
- **持久化内容** —— 只有上面的索引缓存与最近文件列表 `recent.json`（Windows 在 `%LOCALAPPDATA%\dsh-idea-plugin\index`，其它平台在 `$XDG_CACHE_HOME` 或 `~/.cache`）。

## 限制

- 类检索目前只索引 **Java** 声明（`.java`）；文件检索覆盖所有文件。TypeScript / Python / C# 的声明索引属于后续工作。
- **文本检索每次查询都读文件**，不走索引：每页最多 300 条匹配、有扫描时间上限，且模式不能跨行。[`docs/TEXT-INDEX.md`](docs/TEXT-INDEX.md) 是「让它又快又准」的倒排索引方案（尚未实现）。
- 继承层级来自声明里的 `extends` / `implements` 子句，所以只知道工作区里有的类型：依赖里的父类型会显示「未能在工程里定位」，方法级的「查找覆写」没有实现（没有编译器符号表，跨类型匹配方法只能是猜测）。
- 超过 1 MiB 或 4000 行的文件在查看器里会被截断。
- 目录遍历在 40 万个文件处停止，面板会给出提示。
- 索引依赖 `fs.watch`：Windows 与 macOS 支持递归，Linux 上 Node 不支持，会退化为轮询。
- 每次 Host 启动只预热一个工作区（最近的会话），不会遍历你打开过的所有工作区。

## 常见问题

| 现象 | 处理 |
|---|---|
| 更新后面板空白 | **菜单 → 刷新页面**。桌面窗口的 `F5` 无效。停用再启用插件只重载宿主半，浏览器半需要刷新页面。 |
| `Ctrl+Shift+N` 打开隐私窗口 | 你在浏览器标签页里；请用标题栏展开按钮或 `+` 里的 guide 卡片。 |
| 显示「不是 Git 仓库」 | 把根目录指到仓库内的目录。 |
| 第一次搜索很慢 | 首次索引要解析所有文件（约 1.4 MB/s），之后启动读缓存不到 1 秒。 |
| 找不到预期的类 | 检查面板根目录：它一次只索引一个工程，指到包含该类的模块。 |
| 想彻底重来 | 停掉 DSH，删除 `%LOCALAPPDATA%\dsh-idea-plugin\index`（或对应缓存路径），重启。 |

## 卸载

设置 → 插件 → `dsh-idea-plugin` → **停止并移除**，然后刷新页面。手工方式：在 profile 里 `pnpm remove dsh-idea-plugin`，删掉 `dsh.profile.bundles` 里的那一行，重启。之后可以删除索引缓存目录。

## 开发

```bash
git clone https://github.com/aMazingSakura0521/dsh-idea-plugin.git
cd dsh-idea-plugin
npm install            # 只有 java-parser
npm test               # 三套离线自测：宿主半、浏览器半、快捷键
npm run lint           # 对每个入口跑 node --check
```

自测不需要运行中的 DSH：宿主半用假的 `req`/`res` 直接驱动，浏览器半用一个极简 React 替身渲染。

- `scripts/verify.mjs` —— 请求围栏、路由、`/scan`、Git 三件套、索引器（匹配、分页、类型、生命周期、文件检索）、继承层级（泛型/限定名/接口多继承/工作区外父类型）、文件读取与环境预检；
- `scripts/verify-client.mjs` —— 注册契约（`inject` 名、tab 类型、keyed slot、locale）、各视图渲染与交互（检索、预览、开 tab、分页、Git 分组、`Ctrl+F`、双击 Shift、继承层级、环境提示条）；
- `scripts/verify-shortcut.mjs` —— 复刻 DSH 的绑定规则，保证 `Ctrl+Shift+N` 不会与内置命令冲突。

目录结构：

```
lib/index.js      Cordis 入口：路由 + 预热 + 生命周期 + 环境预检
lib/api.js        POST 端点、围栏、文件读取
lib/git.js        通过 execFile 的只读 git
lib/indexer.js    Java 解析、持久化、watch、匹配、文件检索
lib/preflight.js  环境检查（返回结构化结果，文案由面板本地化）
client.js         浏览器半：tab 类型、面板、视图、查找条
cordis.patch.yml  插入本插件的 bundle patch
```

索引与匹配器为什么长这样（每种解析器方案的实测吞吐、`scoreMatch` 的排序信号）见 [docs/DESIGN.md](docs/DESIGN.md)。

## 许可

[MIT](LICENSE)。随包分发的第三方软件见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
