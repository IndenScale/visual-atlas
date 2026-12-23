# 按实际依赖增量采集

为每个项目设置可靠的 `dataRevision`，表示所有场景共用的数据版本。内置静态站点、Vite 客户端和默认单页应用随即按实际资源复用。首次运行、升级采集器或改变策略时需要重新建立记录。不要把每次都会变的构建号当作数据版本。

```ts
// 可放入 buildAtlas、staticSite 或 viteAtlas 的配置
const cacheOptions = {
  dataRevision: 'catalog-42',
  fontRevision: 'workstation-fonts-7',
  inputs: ['data/shared.json'],
  stateInputs: {
    orders: ['data/orders.json'],
    detail: ['data/orders.json', 'data/detail.json'],
  },
}
```

`inputs` 是全局依赖。只有确定影响范围的额外依赖才放入 `stateInputs`。键是已声明的状态 ID，值为非空的文件或目录数组。相同文件可属于多个状态，路径按 Vite 项目根目录或 CLI 工作目录解析。不要将同一依赖再列入全局输入。两种设置都只追踪变化，不负责把数据传给页面。未声明的外部数据、系统字体、时间与服务行为仍由宿主固定或版本化。无法稳定复现时设置 `cache: false`。关闭缓存时采集的证据不会作为重新开启缓存后的复用来源。即使采用整包判定，内置请求处理器的挂载前缀与回退策略仍参与全局指纹。

浏览器请求的字体文件会自动进入资源依赖。系统安装的字体没有文件请求，宿主可用 `fontRevision` 声明固定字体集的修订。只供评审使用的规则文件列入 `commandReviewer({ inputs })`，保持与采集配置及构建产物分离。不要直接在 Vite 配置里导入这些文件，配置依赖一律按全局视觉输入处理。

## 判定范围

| 变化 | 重采范围 |
| --- | --- |
| 单页 HTML、独立加载的组件、CSS、图片、字体、同源静态接口文件 | 请求它们的状态、跳转和流程 |
| 先前缺失的路径出现文件，例如原来回退到首页的路由 | 查找过此路径的记录 |
| 某个状态的额外依赖、场景参数或截图失效 | 该状态、两端关联的跳转、包含相关步骤的整条流程 |
| 点击后专用的资源、动作参数、操作媒体失效 | 该跳转和包含它的流程 |
| 仅连续执行时读取的资源变化 | 对应的完整流程 |
| 未请求也未声明的无关文件 | 正常复用，仍复核完整构建目录 |
| 全局输入、数据版本、适配器、采集器、环境或探索计划变化 | 相关全局指纹改变时全部重采 |

每次构建仍重新执行有界探索。每条正式采集记录具有独立的请求集合，覆盖跨页面操作与重播前缀。缓存命中还要求实测身份、动作来源、记录摘要和引用的媒体内容一致。若只想强制复核个别状态可设 `refresh: ['detail']`。

浏览器已加载的公共包、预加载文件都算依赖，即使其中只有一个组件改变。默认按最终文件名和字节比较。改动懒加载块可能连带改变入口中引用的文件名，造成更大范围的重采。优先使用独立入口或按路由拆分资源。

## 回退与诊断

- 自定义 `application` 可以任意读取文件和服务，默认按完整构建判定。内置处理器遇到无法追踪的请求、未完成的请求或路径歧义时，将对应记录绑定到整个构建。`incremental: false` 可主动使用整包判定，仍保留同一构建的缓存。
- `buildAtlas` 返回值与本机 `latest/manifest.json` 的 `capture` 提供 `reusedStates`、`reusedEdges`、`reusedJourneys`。`incremental.mode` 为 `resources`、`build` 或 `off`，`wholeBuildRecords` 汇总按整包判定的记录数。单条记录的 `cached` 表示本轮是否复用。
- 资源追踪只保存不透明的摘要，缓存命中不会重新请求接口，也不会把缓存内容当作文件路径。评审使用的 `experience.json`、媒体和 MCP 查询不包含依赖清单。评审缓存继续按实际证据和评审器版本独立判定。
- 采集开始和宿主释放后均校验整份产物与额外输入。期间变化、资源缺失导致操作失败、覆盖不足或发布失败时，构建失败且不会切换 `latest`。

## Vite 懒加载与文件名哈希

Vite 7 和 8 的客户端构建可在 `viteAtlas` 第一参数设置 `viteAssetNames: 'opaque'`。只在项目把生成的文件名当作加载地址时启用。若界面、路由、埋点反馈、业务数据或适配器会读取、展示、拼接或解释这些哈希（例如依赖 `import.meta.url`、性能条目或脚本文本），保留默认的 `'exact'`。

```ts
// 保留已有 React、Vue 等框架插件
plugins: [
  react(),
  viteAtlas({
    ...atlas,
    dataRevision: 'catalog-42',
    viteAssetNames: 'opaque',
  }),
]
```

路由按模块分别加载时才能获得较细粒度的复用。例如：

```ts
const pages = {
  orders: () => import('./Orders.tsx'),
  detail: () => import('./Detail.tsx'),
}
```

插件从最终输出建立模块与资源依赖图，解析模块导入、HTML 模块脚本和 Vite 的预加载表。仅当哈希指向可识别的同一逻辑资源时，才允许地址随构建变化。静态导入、相关样式和资源随所属模块核对，动态块按浏览器实际请求核对。只改变详情页时，未加载过详情资源的列表页可以复用。提前加载详情的列表页、共享代码发生变化的页面、两个组件编入同一块的页面仍会重采。

`capture.incremental.viteGraph` 表示本轮是否采用该图。多套输出、无法解析或区分的块、后处理改变构建器报告的文件内容时，回退到最终文件逐字节核对。识别不到的引用保留原文。插件不会改写构建产物，也不会要求关闭文件名哈希。

## 本地接口数据

用 [`endpoints`](hosts.md#非-vite-单页应用) 绑定只读同源接口时，框架自动记录每条证据真正用到的响应文件、状态码和类型。固定接口路径下修改内容只影响其使用者。增删接口路径会改变路由策略。自定义服务、`serverApp` 和 Void 服务端模式仍对整份构建和全部响应文件作保守判断。配置文件本身或其他全局输入有变化时，全局失效优先。

## 查看本轮重采原因

在宿主项目执行 `bunx --bun visual-atlas reuse`，也可以通过 `--root` 指定本机证据目录。程序化调用从 `(await buildAtlas(config)).reuse` 或 `@visual-atlas/core/verify` 的 `await readReuseReport(root)` 取得同样的结果。命令只读取上次完整发布时的决策，不预测下一次构建，也不重新核验媒体。若本次构建失败，`latest` 仍指向上一轮。

结果按 `states`、`edges`、`journeys` 给出复用数量 `reused` 和重采列表 `recaptured`。每项列出一个主要原因。以下示例中，详情页资源变化，列表页复用，进入详情的跳转和连续流程随之重采。

```json
{
  "mode": "resources",
  "viteGraph": true,
  "wholeBuildRecords": 0,
  "states": { "reused": 1, "recaptured": [{ "id": "detail", "reason": "resource" }] },
  "edges": { "reused": 0, "recaptured": [{ "from": "orders", "action": "open", "to": "detail", "reason": "state" }] },
  "journeys": { "reused": 0, "recaptured": [{ "id": "read-order", "reason": "edge" }] }
}
```

| 原因 | 含义 |
| --- | --- |
| `new`、`disabled`、`refresh` | 没有上轮记录、缓存关闭、指定强制重采 |
| `global` | 全局指纹改变，包含整包策略下的产物变化 |
| `definition` | 场景、局部输入、动作或流程定义改变 |
| `resource` | 实际依赖的文件、模块或接口响应变化 |
| `build` | 记录无法精确追踪，且完整构建或接口集合变化 |
| `state`、`edge` | 跳转端点需重采，或连续流程包含需重采的跳转 |
| `record`、`media` | 缓存记录不完整或不一致，或关联媒体失效 |

`reuse` 是工程诊断命令，需要同一发布目录内的 `manifest.json` 和 `experience.json`。它不会返回依赖路径、输入内容或媒体摘要，不通过 MCP 提供。

### 从资源变更追踪到流程

`reuse`、`buildAtlas` 结果和工程清单的 `capture` 均提供 `impact` 和 `executions`。按 `impact.states`、`edges`、`journeys`、`prefixes` 读取分组。每组有 `added`、`removed`、`recaptured`、`reused` 列表，`fallback` 另列全量判定、未完成请求、查找歧义和主动关闭缓存的目标。只有开启缓存并能读取上一轮清单时，才有上轮移除项。

沿 `journeys.recaptured[].causes` 的跳转找到 `edges.recaptured` 中同一项，再按它的 `causes` 找到状态。若是资源变化，`inputs` 会指明静态文件、本机响应、Vite 模块或缺失路径等变化类别。连续流程独占的变化可直接出现在流程上。`prefixes` 使用抵达 ID 描述关联正式证据的复用状态。每次构建都重新进行探索，纯比较探测没有可复用的正式画面。

`executions.probes` 是实际探测次数。`captures` 只计本轮正式视觉会话，按 `states`、`edges` 和 `journeys` 拆分。`steps` 是正式连续流程中的操作数。计时轮次单独查看 `performance.json`。

工程清单的 `capture.dependencyStamp` 包含数据、服务方案、字体和采集输入摘要。单条记录通过 `dependencies` 关联上下文、情境、局部输入、抵达前缀及实际响应依赖。整份服务方案变更时，使用内置静态处理器且路由策略不变的项目按命中的具体响应序列复核。没有可靠的请求跟踪时，整份构建和方案共同决定是否失效。评审时不传递清单。

## 几何测量与本机诊断

按需在采集配置中声明要测的对象及成对关系。每个目标用非敏感代号，允许字母、数字、下划线和连字符，最多 96 个字符。最多 128 个目标、512 组配对。页面文字、选择器和文件名不要用作代号。

```ts
const geometry = {
  targets: [
    { id: 'scope', selector: '[data-role="scope"]' },
    { id: 'bar', selector: '[data-role="toolbar"]' },
  ],
  pairs: [{ a: 'scope', b: 'bar' }],
}
```

在 `states[].geometry` 和操作的 `beforeGeometry`、`afterGeometry` 中按代号读取。每次截取视口画面前单独采样一次。坐标和长度使用视口 CSS 像素，面积为平方 CSS 像素。只有唯一匹配且有可见布局框的目标返回 `measured`。无匹配、多匹配及未渲染或隐藏分别为 `missing`、`ambiguous`、`hidden`。缺失时省略矩形和相交面积。

- `box` 是轴对齐外接矩形。`visible` 估算其与视口及限制溢出的祖先客户区的交集，`clips` 记录进一步缩小该范围的祖先数。
- `overflowX/Y` 表示滚动尺寸超过客户区的量。`scrollX/Y` 表示该轴有滚动策略。`ellipsis` 只在存在水平溢出且声明了省略处理时为真。正常滚动和主动省略都会发生溢出。
- `pairs[].area` 与 `visibleArea` 分别按原矩形和裁切估计计算。`occlusion` 固定为 `unknown`。相交不能证明遮挡。复杂变换、遮罩、浮层与采样时差等限制见[几何读数决策](adr/0019-observation-geometry.md)。

设置 `geometry.diagnostics: true` 后，允许给目标额外指定 `source: { file: 'views/Orders.tsx', line: 28, column: 5 }`。行、列从 1 开始，列可省略。仅在本机 `manifest.json` 的 `layoutDiagnostics` 按目标保存最多 16 层元素名和宿主声明的位置，操作记录分 `before` 与 `after`。没有映射时 `source` 为 `null`。诊断默认关闭，不能把工程清单交给独立体验评审。

## 媒体复用与逻辑字节

同一批次只引用一份相同字节的媒体。每次构建都重新核对命中媒体的摘要，随后在同一文件系统上强制写时复制。新目录使用独立文件，发布前改写不会连带修改旧目录。使用支持同卷写时复制的文件系统，例如 APFS。无法取得这种隔离时克隆失败会阻止发布。宿主可以设置 `cache: false` 禁用复用并重新采集。详见[媒体发布决策](adr/0021-media-clones.md)。

`buildAtlas` 结果、工程清单的 `capture` 和 `reuse` 都提供 `mediaBytes`。

| 字段 | 统计范围 |
| --- | --- |
| `written` | 新增归档媒体内容的字节，按文件去重 |
| `reused` | 已有内容复核后通过写时复制复用的字节 |
| `read` | 归档器为核对可复用媒体、进入暂存区的媒体和发布前的媒体而读取的字节，含重复复核 |

完全命中时可以同时看到 `executions.captures: 0` 和 `mediaBytes.written: 0`。即使重采，像素和编码都没变化的媒体也可以复用。计数只覆盖归档器读写的媒体内容，不计元数据、文件系统内部操作、编码临时文件、评审器读取和额外核验开销。不能用这些读数推算设备实际写放大或物理吞吐。
