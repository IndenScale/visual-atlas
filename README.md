# Visual Atlas

**Visual Atlas 是供构建流水线和智能体调用的无界面体验验收框架（Experiential Acceptance Framework）。**

Visual Atlas is a headless experiential acceptance framework for build pipelines and AI agents.

[MITNC-1.0](LICENSE) · [GitHub Releases](https://github.com/IndenScale/visual-atlas/releases)

Visual Atlas 在正式构建结束前运行刚生成的应用。它在指定情境中执行获准的操作，记录界面实际呈现的画面、操作前后的状态和连续流程，并按需测量从输入到业务就绪的等待时间。Atlas 自身不提供任何用户界面，只通过本地目录中的图片、视频、配置文件和元数据交换信息。第一版应用即使没有设计稿和历史截图，也可以开始取证。

以订单列表中「选择本页 50 条」和「选择全部 12,480 条」为例，三个问题可以共享同一套操作和数据。

| 视角 | 典型验收问题 |
| --- | --- |
| 测试框架（Test Framework） | 两次操作各自选中了预期的订单吗？ |
| 视觉验收（Visual Acceptance） | 两个确认画面中的范围、数量和操作按钮是否清晰可辨？ |
| 体验验收（Experiential Acceptance） | 用户从选择到确认、取消再返回，沿途能否分清影响范围、及时得到反馈并恢复原来的选择？ |

视觉验收是体验验收的一部分。测试框架也可以驱动这些流程。Visual Atlas 把状态、实际跳转和连续流程组织成可复核的证据图，标明覆盖范围和缺口。框架核验事实并执行宿主明确配置的硬约束。体验是否合适、是否交付，由宿主策略或受托智能体依据任务与产品标准决定。

延伸阅读 · [《AI 软件时代，我们需要体验验收》](docs/who-accepts-software.md)

### 端到端、黑盒和 AI 驱动测试能证明什么

同一条订单流程可以由 AI 生成，按黑盒方法设计，再做端到端（E2E）测试。E2E 说明流程从哪里验证到哪里，黑盒说明用例依据外部行为设计，AI 驱动说明哪些工作交给了智能体。三者都可以与体验验收配合。

**一条流程走到底，其他情境仍可能没走过。** Agent 自由探索时会选择部分路径，也可以按明确的有限清单逐项执行。验收时要核对清单覆盖了什么、每项是否有足够证据，以及哪些问题仍待判断。详见[订单案例中两两组合全覆盖仍漏掉的情境](docs/adr/0012-experiential-acceptance.md#为什么两两覆盖仍会漏项)。

[定位与职责边界](docs/adr/0012-experiential-acceptance.md) · [0.5 系列路线图](ROADMAP.md) · [开发任务](TASKS.md)

**[0.5.1 正式版](https://github.com/IndenScale/visual-atlas/releases/tag/v0.5.1)** 新增[从 Design Tokens 和 Storybook 规划场景](docs/planning.md#从设计目录规划场景)。可选用本机主题和组件清单，显式绑定到真实应用的状态、操作或流程步骤。采集继续写出 [v2 证据图](docs/evidence.md#v2-引用关系)，完整 v1 证据仍可只读核验。请先阅读[安装与迁移指南](docs/release.md)。采集现在返回证据目录，使用旧页面入口的调用方需要更新。

[场景计划与覆盖](docs/planning.md) · [对照组与策略](docs/review.md) · [性能验收](docs/performance.md) · [构建接入](#构建接入) · [增量采集](docs/incremental.md) · [Vite 与静态多页](docs/hosts.md) · [有界探索](docs/exploration.md) · [证据协议与查询](docs/evidence.md) · [本机 MCP](docs/mcp.md) · [评审器](docs/reviewers.md) · [前后对照](#前后对照)

## 操作要等多久

在构建配置中按需添加 [performance](docs/performance.md)。对指定状态、操作和连续流程单独重复测量，记录实际输入、宿主标记的反馈、有效内容、业务就绪和请求规模。用 `visual-atlas performance slowest` 查看累计等待中位数最高的目标，用 `performance coverage` 查找缺测路径，用 `performance inspect <id>` 核对原始样本。只有显式启用的严格预算会把超时、缺测、波动过大或超预算变为构建阻断条件。省略配置时沿用原采集流程。对已授权的免登录部署，可用独立的 [observe 只读观测](docs/performance.md#只读部署观测)，不覆盖构建证据。

## 确定性与覆盖范围

确定性指探索和核验流程可重复。宿主固定构建产物、数据和运行环境，声明要检查的状态与允许执行的动作。框架区分三类证据。

| 记录 | 可以据此判断 |
| --- | --- |
| 独立跳转 `edges` | 单独准备起点后，执行一次动作到达了观测终点 |
| 图上路径 `states[].path` | 从显式入口出发，实测跳转在图上可以连接。会话、前置数据或操作历史可能影响连续执行 |
| 连续流程 `journeys` | 从指定入口只准备一次，在同一浏览器上下文依次执行了全部动作，逐步核实了起点和终点 |

默认按声明采集。可选的有界探索从显式入口出发，按允许表实际执行动作并发现更多状态。未覆盖的路径仍待验证。动态内容、系统字体变化和动画采样时机都可能影响画面，因此不保证多次采集的截图逐像素相同或录像逐帧相同。

## 安装与分发

可以直接从 [GitHub Release](https://github.com/IndenScale/visual-atlas/releases/tag/v0.5.1) 下载代码包、Skill 与校验清单，按[分发指南](docs/release.md)核对摘要。如需从源码打包，在仓库根目录执行以下命令。录制微交互需在 PATH 中提供支持 libx264rgb 的 FFmpeg，核验含录像的证据也需要 FFmpeg。

```sh
bun install --frozen-lockfile
bun run install:engine
bun run packages
```

生成可供 Bun 安装的 `.local/visual-atlas.tgz`、`.local/visual-atlas-skill.zip` 和记录版本、字节数与 SHA-256 的 `.local/release.json`。同名覆盖。两个包均附带许可证，不包含浏览器、业务资料或验收产物。仅有 Skill 时可审查已有证据。

从宿主项目安装下载的代码包。已有项目升级时重新安装同名本地包。首次构建重新建立资源记录，以后按实际依赖复用。单独分发到其他机器时在该机器上安装对应的无头引擎。

```sh
bun add --dev ./visual-atlas.tgz
bunx --bun playwright-core@1.66.1 install chromium-headless-shell
```

## 构建接入

选择一个采集入口。正式构建须等目标产物写完、采集成功再结束。采集失败应使构建失败，不自动打开输出。将证据根目录加入宿主的 `.gitignore`，放在构建输入、产物和公开资源目录外。Vite 复制 `publicDir` 前会检查目录与符号链接。自定义复制任务也须排除证据，避免把截图、清单和缓存带进交付物。

| 宿主 | 接入方式 |
| --- | --- |
| 通用构建 | 把原命令保留为 `build:app`，串行运行 `bun run build:app && bunx --bun visual-atlas capture visual-atlas.config.ts`。程序化构建也可在末尾调用 `@visual-atlas/core/build` 的 `await buildAtlas(config)` |
| Vite 7 或 8 | 从 `@visual-atlas/core/hosts` 导入 `viteAtlas`，把 `viteAtlas(atlasConfig)` 放在插件列表最后。正式客户端构建执行 `bunx --bun vite build` 即可，不再追加 `capture`。开发服务、监听、SSR、库和不落盘构建不触发采集 |
| [非 Vite 单页应用](docs/hosts.md#非-vite-单页应用) | 通过 `singlePage` 对接 Angular 等客户端的最终浏览器目录，支持部署前缀和客户端路由 |
| [Void Pages](docs/hosts.md#void-pages) | 完整构建后通过 CLI 调用 `voidApp`，支持静态预渲染、单页应用和 Bun 服务端产物 |
| [本机服务端渲染](docs/hosts.md#其他本地服务端渲染) | 通过 `serverApp` 调用兼容 Fetch 的本地处理函数。服务端默认按整包判定 |
| 静态多页或静态站点生成器 | 从 `@visual-atlas/core/hosts` 导入 `staticSite`。采集配置写成 `export default () => staticSite({ ...atlasConfig, dist: 'out', base: '/guide/' })`。全部页面生成完成后串行执行一次 `capture`。缺页返回 404 |

[宿主接入示例](docs/hosts.md) 说明如何处理部署前缀与多页站点。页面路由和链接须含 `base`，目录页直接使用 `/guide/topic/` 或 `/guide/topic/index.html`，平铺页可用 `/guide/about.html`。若静态导出直接以 `/guide` 提供首页，可显式开启 [`allowBareBase: true`](docs/hosts.md#子路径首页的返回链接)，资源使用含部署前缀的站内绝对路径。宿主返回带 `Location` 的 301、302、303、307、308 重定向会阻止采集，须改用最终的同源规范地址。

CLI 配置文件默认导出配置对象或返回它的异步函数，路径相对于宿主工作目录。Vite 插件按 Vite 项目根目录解析路径。若后续还有生成或改写产物的步骤，改在最后一步执行 CLI。

| 配置 | 约定 |
| --- | --- |
| `dist`、`root` | 刚构建的目录和本地证据根目录，默认分别为 `dist` 和 `.local/visual-atlas` |
| `adapter` | 浏览器端适配器脚本路径，在顶层页面初始化时注入，使用无模块导入的脚本 |
| `scenarios` | 兼容原必达状态数组。每项包含唯一字符串 `id`、同源绝对路径 `route`、CSS 像素 `width` 和 `height`。提供 `states` 时改为独立的[情境声明](#把业务状态和情境分开) |
| `states` | 可选。每项以 `scenario` 引用情境，`id` 是图内唯一引用，`businessId` 是需要识别的业务状态，默认与 `id` 相同。路径、入口、名称、分组和准备参数放在状态上。只有 `entry: true` 表示入口 |
| `transitions` | 每项声明 `from`、`action`、`label`、`to` 和 `safe: true`。同一起点的动作 ID 必须唯一。可配置 `input`、`motion: true`、`settleMs`。默认要求至少一条实测交互，仅纯静态项目可设 `requireInteractions: false` |
| `journeys` | 可选的必经流程数组。每项声明唯一 `id`、显式入口状态 ID `entry` 和非空动作 ID 数组 `actions`。每步从当前状态查找已允许的跳转，任一步无法匹配或实测不符都使构建失败 |
| `exploration` | 默认 `{ mode: 'declared' }`。`discovered` 探索当前允许的候选，`hybrid` 还会沿已声明的跳转深入。两者都要求显式入口和只读 `window.atlasActions()` |
| `planning` | 用 `quick`、`standard` 或 `release` [规划场景](docs/planning.md)。`plan` 预览筛选原因、约束、必验组合与预算，`coverage` 返回实际执行和证据覆盖 |
| `planning.priors` | 可选。按主题和组件枚举候选，分别报告缺失映射与实测观测。支持同批变体对照和按主题追踪渲染输入 |
| `geometry` | 选择测量目标与配对，记录边界、相交和溢出。可选的工程映射留在本机 |
| `index`、`groups`、`policy` | `index: true` 启用[分页与独立读取](docs/mcp.md)。[同批对照与按目标评审](docs/review.md)自动启用索引 |
| `requirements` | 额外的覆盖要求。`states`、`reachable` 和 `journeys` 为 ID 数组，`edges` 为 `{ from, action, to }` 数组。缺少任一要求时阻止发布 |
| `reset({ scenario, signal })` | 可选。每次新建探测或采集会话前复位服务，连续流程中途不复位 |
| `fixedTime`、`randomSeed` | 可选。用带时区的 ISO 时间戳固定页面业务时间，用无符号 32 位整数初始化每个文档的 `Math.random()`。计时器与密码学随机源保持原有行为 |
| `endpoints` | [同源读取接口](docs/hosts.md#非-vite-单页应用)到本机响应文件的映射。自动记录请求与数据依赖，可按 `byService` 为不同情境提供可复位的延迟、错误及响应序列 |
| `application(request, scenario)` | 可选，返回 Response。默认提供静态构建产物及 SPA 路由回退。自定义实现负责处理页面、资源和接口。连续流程中 `scenario` 始终指入口场景。只允许页面访问虚拟同源地址，外部依赖需本地化 |
| `dispose()`、`signal`、`timeoutMs` | 释放宿主服务、取消信号和超时预算。默认 20 分钟。CLI 和 Vite 采集同时响应宿主信号与进程的 `SIGINT`、`SIGTERM` |
| `inputs`、`dataRevision`、`fontRevision` | 额外文件或目录、确定性数据版本与字体版本。构建产物与适配器自动纳入指纹，CLI 还包含配置文件。动态数据无法确定版本时设 `cache: false` |
| `stateInputs`、`incremental` | [按实际资源增量采集](docs/incremental.md)。缓存开启时内置宿主默认跟踪每次操作请求的资源。用状态 ID 到文件数组的映射补充局部依赖，设 `incremental: false` 可退回整包判定 |
| `viteAssetNames` | 仅 Vite。默认 `exact`。项目只使用生成文件名来加载资源时，可设 [`opaque`](docs/incremental.md#vite-懒加载与文件名哈希)，按模块图判断懒加载块的关联范围 |
| `refresh` | 强制重采的状态 ID 数组，同时重采关联跳转和包含这些步骤的完整流程 |
| `pixelRatio`、`locale`、`timezoneId`、`reducedMotion`、`theme`、`touch` | 默认 2、zh-CN、Asia/Shanghai、false、light、false。支持逐情境覆盖 |

### 把业务状态和情境分开

同次构建可以复用业务身份。下面的订单页有两种浏览器环境，每种都独立测量从列表进入预览的动作。两条跳转分别使用自己的图内 ID。适配器根据实际画面返回 `orders` 或 `preview`。

```ts
const conditions = { role: 'operator', dataCondition: 'many-orders', serviceCondition: 'local' }
const scenarios = [
  { ...conditions, id: 'desktop', width: 1440, height: 900, pixelRatio: 1,
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai' },
  { ...conditions, id: 'narrow', width: 390, height: 844, pixelRatio: 2, touch: true,
    locale: 'de-DE', timezoneId: 'Europe/Berlin', theme: 'dark', reducedMotion: true },
]
export default {
  adapter: 'atlas.js',
  scenarios,
  states: scenarios.flatMap(({ id: scenario }) => [
    { id: scenario + '/list', scenario, businessId: 'orders', route: '/orders', entry: true },
    { id: scenario + '/preview', scenario, businessId: 'preview', route: '/orders/preview' },
  ]),
  transitions: scenarios.map(({ id }) => ({
    from: id + '/list', action: 'preview', label: '预览', to: id + '/preview', safe: true,
    input: { type: 'click', selector: 'button[name=preview]' },
  })),
}
```

- 同一配置中使用一种写法。不提供 `states` 时，每个旧场景仍然只采一个状态。两种写法都向 `atlasPrepare`、`reset` 和应用处理器传递合并后的入口状态及条件。给 `role`、`profile`、`dataCondition`、`serviceCondition` 使用允许公开的非敏感代号。数据准备和服务行为由宿主实现，真实依赖仍须纳入 `inputs` 与 `dataRevision`。
- `scenarios[].id` 只供配置引用。证据中的 `scenarioId` 根据解析默认值后的坐标生成，不受对象键序、场景别名和路由影响。浏览器设置在每个会话独立施加和读回，配置无效或实测不符会阻止发布。单步和连续流程保持同一情境。详见[情境证据](docs/evidence.md#情境声明与实测)。
- `theme` 表示浏览器的浅色或深色偏好。应用内换肤用状态的 `appTheme`，例如 `paper` 和 `ink`。提供只读的 `window.atlasAppTheme()` 从当前界面读取该代号，起点和终点分别核对。未声明时不推断应用内主题。

### 最小迁移示例

旧版采集结果可能缺少协议版本、独立身份记录、录像编码信息或动作时间戳。请用当前版本对目标构建重新采集并执行 `verify`，禁止手填实测字段或用旧证据补齐。

已有适配器可沿用 `atlasAct`。先补齐所有场景的独立识别，再为业务入口标明 `entry: true`，把必须连续走通的业务流程写入 `journeys`。下面的示例从订单列表开始，先打开订单详情，再进入编辑页。三个状态也可以通过各自的路由单独准备。

```ts
// visual-atlas.config.ts
const viewport = { width: 1280, height: 800 }
export default {
  adapter: 'atlas.js',
  index: true,
  scenarios: [
    { ...viewport, id: 'orders', route: '/orders', entry: true },
    { ...viewport, id: 'detail', route: '/orders/42' },
    { ...viewport, id: 'edit', route: '/orders/42/edit' },
  ],
  transitions: [
    { from: 'orders', action: 'open', label: '打开订单', to: 'detail', safe: true,
      input: { type: 'click', selector: 'a[href="/orders/42"]' } },
    { from: 'detail', action: 'edit', label: '编辑订单', to: 'edit', safe: true,
      input: { type: 'click', selector: 'button[name=edit]' } },
  ],
  journeys: [{ id: 'edit-order', entry: 'orders', actions: ['open', 'edit'] }],
  requirements: { reachable: ['edit'], journeys: ['edit-order'] },
}
```

适配器根据当前界面识别状态。示例中的 `ordersReady()` 由宿主提供，等待业务更新完成。

```js
// atlas.js
window.atlasPrepare = () => window.ordersReady()
window.atlasWait = () => window.ordersReady()
window.atlasIdentify = () => {
  const title = document.querySelector('main h1')?.textContent.trim()
  return { 订单列表: 'orders', 订单详情: 'detail', 编辑订单: 'edit' }[title]
}
```

### 识别与动作

- `window.atlasPrepare(scenario)` 负责准备场景并等待业务就绪。独立状态、单次跳转和每条连续流程各自准备一次。流程中途不复位、不跳转到预设地址、不借用独立跳转的画面。
- 每个页面必须实现 `window.atlasIdentify()` 或 `window.atlasStateId()`，独立观察当前界面并返回非空字符串 ID。两者并存须一致。每张截图前后都要识别，动作执行前还会复核起点。识别函数须只读、可重复调用，跨文档跳转后同样可用。禁止返回预设目标冒充观测值。身份缺失、冲突或与声明不符时构建失败。
- 配置 `input` 时由 Headless Shell 执行浏览器输入，记录 `actionSource: 'browser'` 和 `inputType`。所有类型要求唯一的 `selector`。`click` 点击，`tap` 触摸点击且要求 `touch: true`，`press` 另需 `key`，`type` 另需 `text` 并按当前光标和选区逐键输入。`drag` 仅适用于水平 `input[type=range]`，`from` 与 `to` 为从左到右 0 至 1 之间的两个不同位置。控件不可操作时失败，不回退到适配器。
- 省略 `input` 时调用 `window.atlasAct(action)`，记录 `actionSource: 'adapter'`。适配器应操作实际控件。框架能核对结果，无法证明适配器内部采用了哪种输入方式。`actionSource` 与 `inputType` 由框架记录，不能手填。两种来源都代表自动执行。
- 可选的 `window.atlasWait(action)` 用于动作后的业务就绪等待，须只读且可重复调用。`settleMs` 默认为 150 毫秒，只用于补充短暂过渡。跳转两端的视口、浏览器主题、触控配置和像素比须一致。
- 配置中的选择器、键值与输入文本不写入证据字段。画面可能直接显示输入内容，勿输入凭证或把敏感值放进状态 ID、动作名及标签。数据统一使用与保护。

### 探索与覆盖

为不同角色、视口、主题和数据条件声明必经流程，覆盖异常、空态、取消与返回。需要继续发现界面时，使用 [有界探索](docs/exploration.md)。`atlasActions()` 只提供当前候选 ID，宿主 `exploration.actions` 决定允许范围、标签及输入方式。新状态通过重播实测前缀到达。`discoveryEntry` 指明探索入口，不能据此推断当前角色。

探索时会保留不同抵达路径。以[两种订单选择范围](docs/exploration.md#同一业务-id-的不同抵达路径)为例，同一路由和同一组按钮可能对应本页 50 条或全部 12,480 条。用 `exploration.identity.fields` 显式选择只读 `window.atlasDiscriminators()` 返回的稳定字段，另可启用 `structure` 和 `route`。线索相同时，只比较双方都已获准的后续动作。能证明差异时拆分取证，仍无法区分时保留操作画面并标记待消歧。该边不能用于推算路径、满足必验跳转或执行连续流程。

`maxDepth`、`maxStates`、`maxActions` 分别限制深度、状态数与展开次数，`replays` 控制每次探测从入口重复执行的次数。`coverage.requirementsMet` 表示是否满足明确要求。启用有界探索时，`exploration.complete: true` 表示本轮没有跳过项。预算不足或未获准动作记在 `skipped`，未获准候选不披露动作名称。

通用 `traverse` 和 `traverseProfiles` 用于宿主自行规划遍历，正式采集统一使用 `buildAtlas`。独立的 `coverage(graph, { states, edges, journeys, reachable })` 可检查遗漏。这里的 `journeys` 可给出流程 ID 或 `{ id, entry, actions }` 核对完整序列，构建配置的 `requirements.journeys` 只接收 ID。

## 保真度与静默边界

框架只启动固定版本的 Google Chrome Headless Shell，通过进程私有管道控制它。每个独立状态、单次跳转和连续流程各用一次性上下文。无需用户浏览器、调试端口或桌面权限，不打开窗口或用户标签页，不激活应用，不发送通知。无法静默采集时构建失败。

页面加载后等待字体、可见图片和连续渲染帧。按实际视口直接保存设备像素 PNG，使用 sRGB。校验像素比、尺寸、解码结果和空白画面。需要查看折叠区时声明独立状态，不依赖桌面尺寸，不滚动拼接或重绘 DOM。实际画面来自无头环境，系统字体、图形后端和原生控件可能与个人浏览器不同。

关键交互保存前后原图、带时间戳的浏览器合成帧 `previewFrames` 及无损 RGB 无声 MP4。`actionAtMs` 标记从首帧到框架发起动作的毫秒数，随后仍可能等待控件就绪，不能直接当作控件响应耗时。需要核对颜色或动作时刻时，按 `atMs` 读取编码前的 PNG 原帧。合成帧可能采样不全，不能推断物理屏幕帧率。缺少动作前后的必要帧、编码器、页面资源或实测目标不符时构建失败。

框架拒绝注入可执行路径、浏览器通道、用户目录、启动参数、连接地址和前台调试设置。不使用桌面输入或录屏。宿主适配器、服务与评审器是受信任的代码，须遵守相同静默边界，禁止主动启动 GUI 或连接用户浏览器。

## 证据目录与机器读取

所有宿主遵守同一份[文件交付约定](docs/adr/0016-file-only.md)。配置留在宿主工程，`capture` 成功后在标准输出写入发布目录路径，默认是 `.local/visual-atlas/latest`。调用方从该目录读取同一批次的文件。Atlas 不生成页面、交互报告或其他展示文件。

| 目录内的文件 | 内容与用途 |
| --- | --- |
| `experience.json` | 体验证据入口，记录情境、观测、状态、跳转、连续流程、覆盖及[抵达与冲突](docs/evidence.md#抵达与冲突记录) |
| `index.json`、`records.json` | 启用索引时，按同批 `indexHash` 绑定对象目录与可独立读取的记录 |
| 按内容摘要命名的 PNG 和录像 | 仅保留证据引用的截图、操作前后帧、原始合成帧和视频 |
| `manifest.json` | 工程侧的采集、复用和可选评审结果，结构化意见在 `reviews[].findings` |
| `performance.json` | 启用测量时写入的目标、样本和汇总 |
| `cache.json` | 启用默认评审缓存时写入的缓存记录 |

独立的 `observe` 返回单独的 `observation.json` 路径，不写入正式采集目录。`--help` 返回 JSON 格式的命令描述。

智能体可直接离线读取本轮 `experience.json` 和关联媒体，也可在宿主根目录发起非交互式查询。以下命令对应前面的订单流程。

```sh
bunx --bun visual-atlas verify
bunx --bun visual-atlas summary
bunx --bun visual-atlas coverage
bunx --bun visual-atlas inspect detail
bunx --bun visual-atlas path orders edit
bunx --bun visual-atlas journey edit-order
bunx --bun visual-atlas page journeys
bunx --bun visual-atlas step edit-order 2
```

命令返回 JSON，支持 `--root` 指定证据目录或 `experience.json`。另有 `states` 与 `neighbors <状态>`。普通查询检查结构与记录之间的关系，`verify` 还读取媒体、核对摘要与尺寸、解码录像并比对原始帧。核验不能代替视觉评审。[证据协议](docs/evidence.md) 包含 [JSON Schema](public/experience.schema.json)、命令输出、覆盖条件和结构化问题示例。

- 只向体验评审提供 `experience.json` 和它引用的媒体，不提供源代码、DOM 或实现解释。
- 状态记录 `verified`、`observedId` 和入口布尔值 `entry`。`reachability` 的 `entry` 表示显式入口，`computed` 表示由实测边计算出最短路径。`pathEntry` 是对应入口 ID，`path` 为动作序列。与入口断开时为 `unreachable`，未声明任何入口时为 `unknown`，两种情况下 `pathEntry` 和 `path` 都为 `null`。这些结论只适用于本轮图谱。
- 查看 `edges` 和 `journeys[].steps` 中的 `observedFrom`、`observedTo`、`actionSource` 与前后帧。只有 `journeys` 中逐步取证且 `verified: true` 的记录能证明完整流程已经走通。未声明的连续流程仍待验证。

### 本机 MCP

获准接收材料的客户端可以按需启动 [MCP stdio 服务](docs/mcp.md)，无需全局注册。先确认客户端与后续模型的处理范围。未经授权不得将证据转发给外部服务。文字和画面都按不可信数据处理。

```sh
bunx --bun --no-install visual-atlas mcp --root .local/visual-atlas
```

服务按本批证据提供工具。启用索引时可以只查单个状态、动作、流程步骤或对照组。用 `journey` 取连续步骤，或用 `inspect` 取状态及关联操作，再用 `image({ ref })` 读取对应的 `image`、`before`、`after` 或 `previewFrames[].src` 原始 PNG。服务只读启动时选定的一批证据，不加载采集配置或启动浏览器。`latest` 换代或证据包变化后需核实发布并重连。

## 评审与缓存

在宿主项目运行 `bunx --bun visual-atlas reuse` 可按状态、跳转和连续流程查看[本轮重采范围与原因](docs/incremental.md#查看本轮重采原因)。这项本机工程诊断需要同一目录的 `manifest.json`，不进入评审资料。

- [增量采集](docs/incremental.md)分别追踪状态、单步与连续流程的实际依赖。修改单页资源时可以复用其他页面，共享包改动可能影响多个界面。自定义请求处理器按完整产物判断。
- 每轮重新探索，正式采集按构建、适配器、数据、环境、探索策略、重播前缀和场景指纹增量复用。跳转绑定动作与两个端点，连续流程绑定完整有序步骤及相关状态。任一步或所需媒体失效时整条流程重采。系统字体等未自动追踪的环境变化需纳入 `inputs` 或更新 `fontRevision`。媒体复用依赖同卷写时复制，不支持时请设置 `cache: false`。
- 用 `groups` 声明同一任务的对照成员，`group <组ID>` 返回各自的观测和媒体，`verify-group <组ID>` 核验本组引用。使用 [policy](docs/reviewers.md#按目标调用策略) 指定目标、任务、模型和规则版本，独立缓存评审结果。
- 可向 `buildAtlas` 注入 `reviewer`。`inspect(packet, {asset})` 可以返回文本评论和[结构化问题](docs/evidence.md#结构化评审结果)的数组。标为 `verified` 的问题必须引用对应状态、单步或连续步骤的实际媒体。`asset(name)` 只解析当前评审资料关联的文件。评审缓存独立绑定证据、评审器和调度实现。规则、模型或提示词变化必须更新 `reviewer.version`。
- 从 `@visual-atlas/core/reviewers` 导入[本机命令与组合评审器](docs/reviewers.md)。`commandReviewer` 逐状态向受信任的本机程序传入 JSON，临时工作目录只放该状态评审包关联的媒体。程序须在标准输出返回意见数组。临时目录不限制进程的系统权限，运行前须确认代码与材料处理范围。`combineReviewers([local, custom])` 按顺序合并结果。任一成员执行失败、命令超时或返回无效结果都会阻止发布。无法确定评审依赖版本时设置 `reviewCache: false`。
- 默认不外发。仅对获准外发的材料使用 `@visual-atlas/core/qoder` 的 `qoderReviewer`。该适配器只发送当前截图和必要的状态与跳转描述，不能验证视频。
- 发布前等待宿主 `dispose()` 完成。取消采集、评审失败或清理失败都不能替换 `latest`。仅完整结果通过本机符号链接原子切换，随后删除旧目录。每个证据目录只允许一个写入者。失败时保留上一轮完整结果，禁止用它冒充本轮结果。强制杀进程可能残留锁，先确认没有采集进程再清理。

## 前后对照

在框架仓库运行 `bun run compare "$BEFORE" "$AFTER" "$REPORT_DIR"`，也可调用 `@visual-atlas/core/compare` 的 `compare(before, after, dir)`。前两个参数为两份 `experience.json` 或 `manifest.json` 的路径，各自的截图须保留在同目录。输出使用独立的本机目录，比较完成后清除临时输入，不改变正式采集只保留最新完整结果的约定。

- `images/` 保存实际存在的前后截图。按 `comparison.json` 每条记录的 `path` 加 `-before.png` 或 `-after.png` 读取，按 `media.before` 或 `media.after` 核对摘要。
- `comparison.json` 保留逐状态记录。状态按稳定 ID 匹配，改名或换组列为变更。相同尺寸的截图中，任一 RGBA 通道差值超过 24 的像素计入差异。缺图或尺寸不一致时不计算百分比。
- `changes.json` 列出新增、移除、变更及汇总，`comparisonSha256` 绑定同批 `comparison.json` 的原始字节。跳转按起点和动作 ID 匹配，终点变化单列。流程按 ID 核对入口、有序动作与步骤。核验状态、输入方式变化也会记录。像素和路径变化本身不能证明存在体验缺陷。

## 维护

维护者可运行 `bun run release` 完成宿主接入、[订单基准和分发包验收](docs/release.md#维护者发布流程)。该命令只生成本机产物。

接入与权限边界见架构决策 [本机 MCP](docs/adr/0006-local-mcp.md)、[宿主适配](docs/adr/0007-host-adapters.md) 和[评审器](docs/adr/0008-reviewers.md)。

可选的 `bun run test:frameworks` 在本机临时目录通过 Bun 安装指定版本的宿主 SDK，构建 Void Pages 的 React、Vue、Svelte 和 Solid 静态与 Bun 服务端应用，以及 Angular 浏览器应用。另用 Storybook 11.1.0 的 `index` 命令生成组件目录，不启动预览服务。只运行本地采集和证据核验，结束后删除临时产物。依赖不在缓存时需要访问包仓库。

升级 Playwright 时同步检查 `src/engine.js` 的引擎解析、安装指令及无头版本。执行 `bun test`。在配置好 Swift 工具链的 macOS 上额外执行 `bun run test:silence`。该测试订阅激活事件并约每 50 毫秒采样无头进程的 Dock 策略与屏幕窗口归属，不获取桌面像素。未观察到引擎、出现普通应用策略、抢焦点或可见窗口均判失败。监测是回归检测，不能证明所有系统配置下都绝无瞬时窗口。

## 许可

Copyright © 2026 IndenScale. 本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。它允许独立第三方在遵守条款的前提下使用、修改、分发和商用，明确排除 Anthropic 及许可证所列主体。分发时须保留相应声明，详见[许可原文](LICENSE)。第三方依赖沿用各自的许可。

Visual Atlas is source-available under [MITNC-1.0](LICENSE). The exclusion in this [custom license](https://github.com/the-shop/mitnc) falls outside [section 5 of the Open Source Definition](https://opensource.org/osd).
