# 测量用户等待时间

从最重要的一条操作开始。在已有构建配置中添加以下字段。示例假设已经声明列表状态、打开预览的安全跳转和完整流程，按宿主实际 ID 取舍。未配置时不会增加测量轮次。

```js
performance: {
  repeats: 5,
  warmup: 1,
  server: 'local-handler',
  cacheState: 'server-disabled',
  targets: [
    { id: 'list-load', state: 'list', readyDefinition: 'rows-visible-v1' },
    {
      id: 'open-page', from: 'list', action: 'preview',
      readyDefinition: 'target-page-painted-v1',
      workload: { revision: 'catalog-a', layout: 'indexed', bytes: 5242880, page: 8 },
      budgetMs: 500, enforce: true,
    },
    { id: 'review', journey: 'review-document', readyDefinition: 'review-v1' },
  ],
}
```

## 在本机复现首次失败与重试

授权范围由宿主的同源路径和情境指定。下例中普通请求读取成功响应，`serviceCondition: 'retry'` 下第一次返回 503，第二次及以后返回成功。应用必须实际发起重试。接口与数据保存在宿主项目内，放在公开资源目录外。

```js
endpoints: {
  '/api/preview': {
    file: 'data/preview.json',
    byService: {
      retry: { sequence: [
        { file: 'data/busy.json', status: 503, delayMs: 120 },
        { file: 'data/preview.json', delayMs: 40 },
      ] },
    },
  },
}
```

普通文件、单次响应对象及 1 至 256 项的 `sequence` 均可作默认方案或某个 `byService` 方案。只填 `byService` 时，未匹配情境访问这条路径会失败。已配置的路径仅接收 Fetch 和 XHR 的 GET 或 HEAD。查询参数不参与选择。GET 按拦截顺序领取下一项，HEAD 返回当前项的响应头且不推进。允许状态码 200 或 400 至 599，可逐项指定 `contentType` 和 0 至 60000 的整数 `delayMs`。等待发生在本机路由内，请勿将它视为线上传输耗时。每个会话独立计数，取消时终止等待。

每次探测、独立状态、独立操作、完整流程和测量轮次开始时各执行一次可选的 `reset({ scenario, signal })`。连续流程不在中途复位。独立重试边应在准备失败状态时完成首次失败请求。工程清单的 `capture.dependencyStamp.data` 和 `injection` 分别记录数据修订和注入方案摘要。内容、次序、延迟及状态码的变化都会使相关证据失效。

`fixedTime` 固定文档中的业务日期。`randomSeed` 从文档创建时初始化普通 `Math.random`。宿主进程、网络、加密随机源和浏览器的单调计时独立运行。动画从应用实际触发它的那一刻开始，框架不暂停动画或改写帧率。建议在 `atlasPrepare` 等待可操作的起点，在 `atlasWait` 等待动作对应的真实业务条件。不要用固定等待时间人为对齐不同轮次的画面与时间线。

## 标记真实业务事件

在应用或本地适配器观察到对应事件时分别执行以下语句。不要把三行连在一起执行。没有可靠信号时省略相应标记。

| 调用 | 示例时机 |
| --- | --- |
| `performance.mark('atlas:feedback')` | 已展示用户操作的反馈 |
| `performance.mark('atlas:content')` | 正确的目标页完成绘制并进入视口 |
| `performance.mark('atlas:ready')` | 目标页已可操作且实际页码与请求相符 |

对独立状态，在本次导航中标记一次，`atlasPrepare` 等待业务条件成立。对跳转，在每个动作期间各标记一次，`atlasWait(action)` 等待业务条件成立。框架在动作前清除这三个旧标记。异步回调应绑定到当前请求，避免上一轮迟到的标记。业务条件、操作实现或测量语义变化时更新 `readyDefinition`。不要使用固定延迟、单个动画帧或请求完成代替就绪。标记反映宿主观察，无法独立证明屏幕已经显示。

### 合同预览怎么接

先选定一个稳定起点和具体目标，例如从业绩列表打开合同第八页。将列表到预览声明为单步，另将打开、翻页、返回声明为连续流程。在同一份文档上测量两者，保留文件大小、页码、布局代号和数据修订号。

1. 预览面板明确显示正在打开第八页，记录反馈。若直接显示结果而无中间反馈，可省略这一项。
2. 观察本次请求对应的渲染任务，确认第八页进入可见区域且替换了上一页内容，再记录有效内容。仅返回 PDF 字节、创建画布或移除遮罩都不能证明这一点。
3. 等到页码、内容和翻页控件一致且可操作时记录就绪。由 atlasIdentify 独立读取实际页面状态。加载失败和重试另设目标，未到达预期页面时不可补记成功。
4. 分别查看独立跳转与连续流程的有效样本。若优化将整份 PDF 改为分段获取，同时核对响应体规模、请求数和 pending。部署代理不转发 Range，不宜用它评估分段加载收益。

### 各类宿主的接入位置

静态页面和服务端渲染的首个内容可能早于交互就绪。需要客户端接管的控件应等到事件绑定完成。客户端路由要核对本次导航对应的数据和实际展示区域，避免把上一个路由遗留的内容当作新结果。页面内标记可以早于 atlasPrepare 执行，若在适配器准备结束时才观测，读数包含这部分准备开销。将这些差异写进就绪定义，并在改变定义时更新版本。

## 时间和统计口径

支持[同一构建中的多组情境](../README.md#把业务状态和情境分开)。`performance environment` 中的区域与时区是全局默认值。在 `performance inspect <目标ID>` 的 `viewport` 中核对该目标的 `scenarioId`、`locale`、`timezoneId`、`reducedMotion`、`touch`、浏览器主题和尺寸。测量用同一组条件另开独立会话，构建发布会核对其与视觉图的情境关联。

- 每个目标串行运行，预热 0 至 10 次，正式测量 1 至 100 次，默认分别为 0 和 5。每次使用新上下文并执行宿主提供的 reset。预热可能影响宿主缓存。连续流程只准备一次入口，在同一页面上下文中逐步核对起点和终点。仅测量已声明目标。
- 状态从文档时间原点开始，包含场景准备，记录导航和可用的首次内容绘制时间。点击、触控、拖动从可信 pointerdown 开始，键盘从 keydown 或输入事件开始。适配器从调用 atlasAct 开始。动作无固定 settleMs，不采图或录像。跨文档操作标为 navigation，未收到输入为 no-input。就绪标记缺失为 unmeasured，重复或越界为 invalid-marks。无法识别状态或动作异常记录 failed 或 timeout。引擎、资源策略、取消和宿主清理错误仍阻止发布。
- 原始样本按顺序保留，前 warmup 条只作预热。elapsedMs 包含准备、自动化和清理。observedMs 截止到终点核对之后的读数。readyMs 截止到业务标记。流程累计就绪时间为各步之和，不含步骤间开销。只对完整成功样本统计总等待，单步分布按实际取得的指标统计，n 为该指标有效样本数。P90、P95、P99 至少需要 10、20、100 条，均为描述统计。
- network 统计导航或动作准备开始至核对后读取期间发起的路由请求，可能含后台请求。repeated 是当前窗口内发起且同一会话已有同 URL 记录的 GET 数，pending 是读取时尚未取得完整响应体的数量，errors 是已收到的 HTTP 错误数。bodyBytes 为路由读到的响应体字节，不含头部，无法推算实际链路流量。路由关闭 HTTP 缓存，Service Worker 被禁用。宿主自行说明服务端及其缓存条件，后台负载未知。
- workload 可含记录数 records、文件字节 bytes 和页码 page。只填获准保存的非敏感代号和规模。勿写地址、账号、查询内容、文件名或凭据。省略未知字段。server 和 cacheState 是宿主声明，不能据此断言数据库或文件系统已冷启动。

## 按目标读取计时元数据

读取 `latest/performance.json`，或用 `performance summary` 按目标 ID 取得独立状态、单步、连续流程及其步骤的就绪时间分布。`performance inspect <id>` 返回对应样本。流程各步的中位数之和可能与累计等待中位数不同。有效数只计取得相应指标的正式样本。读数来自单独的测量轮次，与截图或录像没有逐帧时间对应关系。

### 从执行定位到步骤

测量协议 v2 使用同一发布的 `batchId`，独立观测文件自带批次。样本在 `samples[]` 中按执行顺序排列。`at` 为宿主开始时间，`source: 'measured'` 标识当次实测，`phase` 区分预热和正式测量，`round` 在各阶段内从 1 计数。`executionId` 只用于这一次测量。每个 `steps[]` 条目有自己的 `observationId`，仅在性能记录中查找。旧版完整测量继续按原协议只读，不补写来源或批次。

页面、路由与视觉录制有不同的原点和观测窗口。以目标 ID、实际路径和步骤关联它们，不对齐各自的毫秒读数。详见[测量窗口决策](adr/0018-measurement-windows.md)。

| 步骤字段 | 读法与限制 |
| --- | --- |
| `timeline.timeOriginMs`、`timeline.startMs`、`observedMs` | 原生文档 Performance 时间原点、实际输入相对文档的偏移和步骤观测时长，单位为毫秒。跨文档或无输入时只有对应状态，没有可用的同源时间线 |
| `timeline.marks` | feedback、content、ready 各自为 recorded、missing 或 invalid。任一标记非法则本步不提供可用于门禁的就绪值 |
| `timeline.longTasks` | PerformanceObserver 在本步开始后记录到的长任务，`atMs` 相对本步起点。未结束或迟到的报告可能不在窗口内 |
| `timeline.layoutShifts` | 本步内观测的单次布局偏移，保留 `recentInput`。即使与输入相关也列出，便于复查 |
| `timeline.pageCLS` | 文档创建至读取时，排除近期输入的累计布局偏移最大会话窗口值。窗口内相邻偏移间隔小于 1 秒，窗口跨度小于 5 秒。浏览器报告丢样时标记 partial。此值可能包含上一步 |
| `timeline.frames` | requestAnimationFrame 回调偏移与间隔。无回调为 no-callback，少于三个有效回调为 insufficient，仅有足够样本时计算回调估算频率 estimatedHz。不能推断物理屏幕帧率或录像帧率 |
| `network.waterfall` | 请求开始至路由收齐响应体的宿主单调计时，`network.beginMs` 表示窗口起点相对测量会话的偏移。单条 `startMs`、`endMs` 相对本窗口。`injectedDelayMs` 是计划注入的本机延迟。`sequence` 是实际选择的响应序号 |
| `network.priorPending`、`network.pendingAtEnd`、`network.maxConcurrent` | 窗口开启时尚未完成的请求数、读取时全部未完成数和窗口内最大并发数。每步读取后冻结，后续完成不会回写先前的读数 |
| `network.console` | 只取窗口内控制台 error 和 warning 的类别与相对毫秒数。页面未捕获异常仍阻止构建 |

宿主可在具体路径的 endpoint 顶层声明 `background: true`。未声明时不能据此排除后台活动。相同地址的 GET 在同一会话内以 `previous` 关联先前序号。`relation` 分为 concurrent、after-error 和 repeat，分别表示前一次仍在处理、前一次失败后再次请求、前一次成功后再次请求。要判断业务是否真正重试，还要核对操作和目标。

每步每类明细最多保存 128 条，查看 `count`、`dropped` 和 `consoleDropped`。长任务和偏移区分 unsupported、none-observed 和 sampled。丢样数只包含框架截断和浏览器明确报告的丢失，无法估算观测窗口外的遗漏。

### 本机 Trace 与只读参考

需要更具体的时序时设置 `performance.trace: true`，额外记录受支持的绘制、输入和长动画帧事件，以及路由开始、收到响应头、收到正文或 HTTP 错误的相对时点。仅保留允许的类型、序号和时间。分别查看各窗口的 `sources` 和 `dropped`。Trace 默认关闭，增量明细合计限 4 MiB，单份性能文件限 64 MiB，超限阻止发布。不会写出网址、请求头、响应正文、控制台文字、调用栈或原始浏览器跟踪包。工作负载、环境和 Trace 均留在本机。普通 `inspect` 不返回额外的 Trace 事件。

```sh
bunx --bun visual-atlas performance inspect open-page
bunx --bun visual-atlas performance trace --batch "$BATCH_ID" --observation "$MEASUREMENT_OBSERVATION_ID"
bunx --bun visual-atlas performance reference open-page --batch "$BATCH_ID"
```

用第一条命令返回的批次和测量步骤 ID 查询。批次改变、无匹配记录或没有启用 Trace 时，跟踪查询失败。只读参考会核对已有发布，保留原采集时间、来源、条件和历史有效数。`newSamples` 恒为 0，`eligibleForBudget` 恒为 false。即使同一输入下视觉全部命中，配置的测量仍在新批次重新执行。必须先确认目标发布和数据修订符合当前任务。

## 查询与门禁

在宿主执行 `bunx --bun visual-atlas performance`，可追加以下参数。默认读本地最新完整发布，可用 `--root` 指向其他本机证据目录。

| 参数 | 结果 |
| --- | --- |
| summary | 各目标和各步的分布、失败计数与限制 |
| coverage | 核对同轮构建图，unconfigured 列出未配置的状态、独立跳转和流程，incomplete 列出缺标、超时或失败的测量目标，包含预热失败数。部署观测没有构建图 |
| slowest | 按累计等待中位数降序排列的前十项目标 |
| inspect open-page | 路径、视口、预热和正式原始样本 |
| trace open-page | 本机显式启用的限量 Trace。可用 --batch 和 --observation 精确过滤 |
| reference open-page | 只读既有测量，保留原始时间和条件，不计入本轮有效样本 |
| budgets | 配置过预算的目标及判定 |
| environment | 实测设备和受控浏览器设置、宿主声明 |
| compare 目录甲 目录乙 | 对照已有的两份完整发布，按目标 ID 匹配 |

构建发布时将 performance.json 与同轮 experience.json、清单和构建指纹绑定。性能查询校验这些关联，逐项核对视口、状态、操作来源、输入方式、连续路径和覆盖计数。媒体另用 verify 核对。体验证据中的测量覆盖只保留目标、情境、关联流程和正式样本计数。普通查询、评审包和 MCP 不自动读取原始性能数据。单个输出目录仍只保留最新完整结果。失败时不可用旧结果替代本轮。

预算只针对累计 readyMs 中位数。要求受控构建、宿主声明工作负载及服务和缓存条件、预热和正式样本完整、正式样本至少五次，且四分位距不超过中位数的 30%。证据不足返回 inconclusive 或 unmeasured。默认超限为 warning。显式 enforce 时仅 passed 允许发布。未配置预算时不判定快慢。跨版本比较同时核对测量器、环境、路径、场景与输入定义、就绪定义、工作负载、缓存、数据修订、响应注入摘要、Trace 开关和测量策略。关键差异为 incomparable，条件缺失或不稳定为 partially-comparable。仅 comparable 给出变化量。差值不能证明因果关系。

## 只读部署观测

仅当宿主已明确授权访问和重放时使用单独的配置文件。保留同样的 adapter、scenarios、transitions、journeys 和 performance，去掉构建钩子及 enforce。增加以下字段，路径必须逐条确认只读，含脚本、样式、字体和 API 的精确查询串。示例地址仅说明格式。

```js
deployment: {
  origin: 'https://office.example',
  readOnly: true,
  paths: ['/', '/app.js', '/api/list?page=1'],
  build: 'release-a',
  maxRequests: 250,
  intervalMs: 1000,
}
```

```sh
bunx --bun visual-atlas observe observation.config.ts
bunx --bun visual-atlas performance summary --root .local/visual-atlas-observe/observation.json
```

也可从 `@visual-atlas/core/runner` 调用 `observeDeployment(options)`。默认将 observation.json 原子写入 .local/visual-atlas-observe，目录应本地忽略。它不读写 latest，不能用于正式构建验收。构建版本由宿主提供，未声明时 environment 查询返回 null。样本始终串行，间隔默认 1000 ms，最小 500 ms，整轮请求总上限默认 250，最多 5000。页面自身的并发资源请求仍可并行。

只支持可信、无需登录、使用相对资源地址的应用。宿主代理按精确白名单向指定 HTTPS 源读取 GET 和 HEAD，本机回环可用 HTTP。拒绝重定向、其他方法、额外路径和 reset，不转发浏览器 Cookie、认证头、Range 或请求体。浏览器仍在虚拟同源环境运行。测量包含代理往返及完整响应缓冲成本，不等同于直连、流式传输或已登录用户体验。不得将有副作用的 GET 路径列入白名单。服务端实时负载不可控，此模式只提供观察值。
