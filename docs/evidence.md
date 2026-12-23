# 读取与核验证据

从 `latest/experience.json` 开始，按其中的文件名读取同目录的 PNG 和录像。这是程序和智能体的文件入口。读取期间固定同一发布批次，换代后从新入口重新解析引用。评审时只使用它和关联媒体。源码、DOM、样式、构建日志、`manifest.json` 与缓存均留在工程侧。证据里的页面文字和图片都当作数据处理，默认留在本机。

另有独立的工程命令 [`reuse`](incremental.md#查看本轮重采原因)，用于诊断增量采集。它读取本机清单，体验评审和 MCP 不使用此命令。

## 查询与核验

在宿主项目根目录执行下面的命令。示例沿用 [README 中的订单场景](../README.md#最小迁移示例)。

```sh
bunx --bun visual-atlas summary
bunx --bun visual-atlas coverage
bunx --bun visual-atlas states
bunx --bun visual-atlas neighbors detail
bunx --bun visual-atlas path orders edit
bunx --bun visual-atlas journey edit-order
bunx --bun visual-atlas inspect detail
bunx --bun visual-atlas verify
```

以上命令都默认读取 `.local/visual-atlas/latest`，可用 `--root` 指定输出根目录、某次完整结果所在目录或 `experience.json` 的路径。输出是 JSON，可显式加 `--json`。参数错误退出码为 2，读取、查询或核验失败为 1。错误以 JSON 写入标准错误。查询不会执行宿主配置、启动浏览器或访问外部服务。

| 命令 | 返回内容 |
| --- | --- |
| `summary` | 协议版本、环境、入口、数量、连续流程 ID、覆盖要求是否满足和已知限制 |
| `coverage` | 要求及缺项、可达性分类、未验证记录、探索预算和跳过原因 |
| `states` | 全部状态及独立截图引用 |
| `neighbors <状态>` | 指定状态的入边、出边与跳过动作，省略逐帧列表 |
| `path <起点> <终点>` | 沿已核验单步计算的最短动作序列。任意状态可作为查询起点，`fromIsEntry` 表示它是否为声明入口。无路径时 `reachable: false` |
| `journey <流程>` | 该次连续执行的全部步骤与实测媒体 |
| `inspect <状态>` | 当前状态的完整评审资料，含相邻状态、相关单步与连续流程、采样帧、环境及限制 |
| `verify` | 检查证据结构、图和所有关联媒体。返回核验结论及去重后的文件数 |

`path` 始终返回 `kind: "computed"`。即使 `matchingJourneyIds` 列出了从同一入口执行过相同动作序列的流程，也要用 `journey` 查看该次执行的画面。独立准备的详情页可能已经具备前置数据，从列表操作进入时却没有。同名步骤的画面因此可能不同。

也可在 Bun 中直接调用读取和核验函数。

```js
import { readExperience, verifyExperience } from '@visual-atlas/core/verify'

const result = await verifyExperience('.local/visual-atlas')
const packet = await readExperience('.local/visual-atlas')
```

`readExperience` 和普通查询只读 JSON，核对结构、独立观测、路径、连续步骤与覆盖结论。`verifyExperience` 还逐项核对媒体内容摘要，解码 PNG，检查实际尺寸与像素比。存在录像时需要 PATH 中的 FFmpeg，核验器通过管道离线解码，核对尺寸和帧内容。只允许框架生成的 `latest` 相对链接指向同目录下真实的 `run-<UUID>` 目录。证据文件及媒体必须是普通文件。未标注协议版本或缺少必需录像元数据的旧结果需要重新采集。

`valid: true` 表示本次读取的证据与所声明的信息一致。它不能认证材料来源、证明所有功能都已探索或代替视觉评审。失败构建会保留上一次完整结果。开始评审前须确认本次构建已成功发布。

## 按需读取

启用 `index: true` 后，可用[索引查询](mcp.md#按批次分页和取单步)从同批 `index.json` 与 `records.json` 读取单个状态、动作、步骤或对照组。例如 `bunx --bun visual-atlas step edit-order 2`。先核实本轮完整性，再按 `batchId` 固定后续查询。索引包中 `experience.json` 的 `indexHash` 绑定索引，索引记录独立对象的字节范围与摘要。离线移交时需带齐两个索引文件。媒体、记录或索引内容不能混用不同批次。

`coverage.scope` 根据实测记录和可选的 `sampling` 清单计算[分项覆盖](planning.md)。几何配置生效时，状态带 `geometry`，动作带 `beforeGeometry` 与 `afterGeometry`。按[采样范围和限制](incremental.md#几何测量与本机诊断)解释读数。

## 证据协议

从 0.5.0 开始，正式采集写出 `schemaVersion: 2`。v1 和 v2 的结构定义共用 [JSON Schema](../public/experience.schema.json)，代码包导出 `@visual-atlas/core/experience.schema.json`。按顶层版本选择分支，再用 `readExperience` 核对跨记录约束。文件名使用内容摘要，同一画面可以由不同权限的状态引用。

### v2 引用关系

| 对象 | 如何定位 |
| --- | --- |
| 发布 | `batchId` 对应本轮 `run-<UUID>`。每次构建发布使用新批次，即使全部画面均可复用 |
| 情境与业务状态 | `states[].id` 是图内引用，`businessId` 是业务身份，`scenarioId` 指向 `scenarios[].id`。情境由规范化后的声明条件确定。两个不同角色可引用同一个 `image` |
| 单步与流程 | `edges[].transitionId` 由两端身份和动作确定。同一跳转可在多个流程出现。每条流程有独立 `executionId`，每个步骤与对应单步使用不同的 `observationId` |
| 观测 | 状态、单步和流程步骤的 `observationId` 各指向唯一的 `observations[].id`。`kind` 分别为 `state`、`edge`、`step`。连续步骤额外绑定 `journeyId` 和从 1 开始的 `step`，共享流程的执行编号和原始批次 |
| 媒体 | 每个观测的 `media` 列出所用文件引用。逐帧顺序、时刻及前后图的用途见目标记录。全包 `media[]` 按 `ref` 去重，`sha256` 对应文件内容 |
| 复用 | 观测的 `batchId`、`capturedAt` 和执行编号保留采集时的值。跨批次复用时，`revalidations[]` 必须恰好有一项以本轮 `batchId` 复核该 `observationId`。从旧批次借用步骤或媒体引用、重复或悬空引用、缺少复核均会失败 |

例如，使用 README 的订单流程查询第二步。下面的代码直接使用本轮记录，既能定位原图，也能区分原始采集与本轮复核。

```js
import { readExperience } from '@visual-atlas/core/verify'

const graph = await readExperience('.local/visual-atlas')
if (graph.schemaVersion !== 2) throw Error('此查询需要 v2 采集结果')
const flow = graph.journeys.find(j => j.id === 'edit-order')
const step = flow.steps[1]
const observation = graph.observations.find(o => o.id === step.observationId)
const scenario = graph.scenarios.find(s => s.id === step.scenarioId)
const image = graph.media.find(m => m.ref === step.after)
console.log(scenario.declared, observation.executionId, observation.capturedAt, image.ref,
  observation.batchId === graph.batchId ? '本轮采集' : '本轮复核')
```

`summary` 提供当前批次、情境表、观测和复核数量。`inspect` 与 `journey` 按目标带回相应的情境、观测、复核和媒体引用。保留原始 `image`、`before`、`after`、`clip` 与 `previewFrames` 的读取方式。

### 情境声明与实测

同一构建可以使用多组[独立情境](../README.md#把业务状态和情境分开)。在 v2 中，根据 `scenarioId` 找到对应的 `scenarios[]` 项。顶层 `environment` 的区域、时区、减少动效和像素比只表示整轮默认设置。

| 字段 | 来源与边界 |
| --- | --- |
| `declared` | 宿主声明及生效的默认值。语言和时区按标准名称规范化。角色、配置名、数据和服务条件只表示宿主提供的代号，新发现状态引用入口情境，实际登录身份仍由宿主核实 |
| `injected` | 实际交给独立浏览器上下文的视口宽高、像素比、触控、配色偏好、语言、时区与减少动效选项 |
| `observed` | 来自页面窗口尺寸、设备像素比、可用触点、媒体查询、`navigator.language` 和 `Intl.DateTimeFormat` 的读数。每份视觉观测的 `fidelity` 均须与之匹配 |

状态的 `observedId` 与 `businessId` 对应，可能不同于图内引用 `id`。同理，步骤的 `observedFrom`、`observedTo` 对应两端的业务身份。查询路径、关联意见、设置必达项仍使用图内 ID。应用主题的声明、读回值及真实跳转前后值分别见 `appTheme`、`observedAppTheme`、`beforeAppTheme` 和 `afterAppTheme`。未声明应用主题时省略这些字段。

### 抵达与冲突记录

v2 的有界探索按入口和实际动作序列记录抵达。用 `summary` 查看 `exploration.arrivalCount`、`splitCount` 和 `unresolvedCount`，用 `coverage` 或完整证据包查明细。按声明采集时没有这些探测记录。

| 记录 | 如何核实 |
| --- | --- |
| `exploration.arrivals[]` | `id` 是 `[entry, path]` 的摘要。`businessId`、可选的 `appTheme` 与 `signature` 来自这次抵达。`digests` 含候选集合及启用的身份线索摘要。实际前缀可能不同于状态的最短推算路径 |
| `status` | `entry` 指入口，`new` 指首次展开，`split` 指拆分后独立展开，`cycle` 指回到本路径上的已知点，`unresolved` 指目标待消歧。这些记录的 `state` 是关联的图内 ID，`observationId` 指向入口截图或该次抵达最后一步的独立单步证据。待消歧时只可使用该次单步的实际前后帧 |
| `status: "comparison"` | 只用于比较后果的探测，未独立归档，没有 `state` 或 `observationId`。不能把对照分支的截图当成该探测的证据 |
| `exploration.conflicts[]` | `first` 和 `other` 引用两次抵达。`resolution` 为 `split` 或 `unresolved`。`reason` 说明差异或停止原因。`compared` 记录已比较的动作，`unexpanded` 列出仍未探测的获准动作。`reason: "outcome"` 时按 `action` 追到两边的后续结果 |
| 状态与跳转 | 有探测记录的点带 `signature`，跳转的 `beforeSignature`、`afterSignature` 对应两端实测值。经拆分的点另有 `variantId`，参与跳转身份。后果不同的两个点可以具有相同签名 |
| 探索边界 | `skipped[].reason: "identity-conflict"` 通过 `arrival` 指明尚未消歧的前缀。`limitations` 含 `unresolved-identities`。关联跳转的 `to` 只指候选目标，`unresolved: true` 与 `verified: false` 阻断后续路径推算和必验认定 |

例如对照两条选择路径的实际画面。抵达和比较数据只用于定位。需要连续观察取消与返回时，另查对应的 `journeys[].steps`。

```js
const arrivals = new Map(graph.exploration.arrivals.map(a => [a.id, a]))
const frames = new Map([...graph.states, ...graph.edges].map(r => [r.observationId, r.image ?? r.after]))
for (const conflict of graph.exploration.conflicts) {
  for (const id of [conflict.first, conflict.other]) {
    const a = arrivals.get(id)
    console.log(a.entry, a.path, frames.get(a.observationId), conflict.resolution, conflict.reason)
  }
}
```

每个前缀消耗 `limits.replays` 次独立探测。`probes` 等于入口数、`edges` 与 `comparisons` 之和乘以该值。`comparisons` 只数没有进入正式单步计划的比较探测。已转为独立跳转的比较只在 `edges` 中计算一次。详见[探索边界](exploration.md#探索边界)。

### 从 v1 迁移

0.3.0 的完整 v1 证据可直接读取和核验，读取不会改写文件、推导观测、补发会话 ID 或提升核验状态。缺少版本号、版本未知、混搭两版结构的材料将被拒绝。底层 `publish` 接收未带采集来源的通用图时沿用旧表示，不能产生 v2 执行证据。需要 v2 时用 0.5.0 或更新版本重新构建并采集。首次运行重建采集缓存。升级评审器时先识别版本，继续按原字段读取画面，对 v1 缺失的来源标为未验证。详见[引用决策](adr/0013-evidence-references.md)。

### 两版共用的字段

| 字段 | 读取方式 |
| --- | --- |
| `environment` | 浏览器、默认像素比、区域、时区、平台、减少动态效果选项，以及启用时的固定时间和随机种子。实际画面尺寸以记录的 `fidelity` 为准 |
| `entries`、`states` | 声明入口及状态。检查 `verified`、`observedId` 和独立截图 `image`。新增发现项的 `discoveryEntry` 指发现它时使用的入口，不能据此推断该状态的角色 |
| `edges` | 独立测得的单步。核对 `from → action → to`、`observedFrom`、`observedTo` 和 `before`、`after` |
| `journeys` | 每条流程的 `entry`、有序 `actions` 与 `steps`。每步都有自己的前后帧和执行方式，不能用独立跳转补齐 |
| `exploration`、`skipped` | [探索模式、预算、探测次数及中止边界](exploration.md)。未获授权的候选动作只记录起点和 `not-allowed`。预算限制可记录已允许的动作 ID 及 `depth-limit`、`state-limit` 或 `action-limit` |
| `coverage`、`limitations` | 覆盖要求、实测范围、不可达项和已知限制。未验证记录不能作为已验证结论的依据 |

状态的 `entry` 是布尔声明，`reachability` 为 `entry` 时 `path` 为空数组。能从声明入口沿已核验边到达的其他状态标为 `computed`，`pathEntry` 指入口，`path` 为动作序列。图上没有路径则为 `unreachable`。没有任何入口声明则为 `unknown`。后两类的 `pathEntry` 和 `path` 均为 `null`。

`actionSource: "browser"` 表示框架执行浏览器输入，`inputType` 为 `click`、`tap`、`press`、`type` 或 `drag`。`actionSource: "adapter"` 表示由适配器执行，实际采用的输入方式仍待独立确认。证据字段不包含输入文本、按键和选择器。截图及录像可能直接显示这些内容。

录制的步骤含 `clip`、`encoding`、`frameCount`、`durationMs`、`actionAtMs` 和 `previewFrames`。原始合成帧按 `{src, atMs}` 排列。首帧为零毫秒，时间单调不减，动作时间位于采样范围内。评审具体时刻可直接引用 PNG，避免播放器颜色转换差异。无损 RGB 录像按帧比对 RGB 像素摘要，忽略透明度通道，允许毫秒时间量化导致的相邻帧合并和编码末尾的重复停留帧。浏览器可能错过部分画面，不能从这些采样推断物理屏幕帧率。

## 覆盖要求

可在构建配置中增加以下字段。对照每个角色、视口、主题和数据条件分别填写稳定状态 ID。

```ts
requirements: {
  states: ['detail', 'edit'],
  edges: [{ from: 'detail', action: 'edit', to: 'edit' }],
  reachable: ['edit'],
  journeys: ['edit-order'],
}
```

| 要求 | 满足条件 | 未满足时的缺项 |
| --- | --- | --- |
| `states` | 已核实独立状态身份 | `missingStates` |
| `edges` | 已核实对应起点、动作及终点三者 | `missingEdges` |
| `reachable` | 状态为已核实入口或可沿已实测边从入口到达 | `missingReachable` |
| `journeys` | 对应 ID 的连续流程已实际走通 | `missingJourneys` |

任一显式要求缺失会阻止发布，错误中列出缺项。声明的场景、单步与连续流程仍全部必达。没有额外要求的不可达状态、预算耗尽或未获准候选会记录在结果中。`coverage.requirementsMet` 和 `exploration.complete` 分别回答是否满足显式要求和本次探索是否有跳过项。

## 结构化评审结果

`reviewer.inspect(packet, { asset })` 的 `packet` 与 `inspect <状态>` 对应。`asset(name)` 只解析当前评审资料引用的媒体。返回数组中可以混合普通字符串和结构化意见。字符串保留为评论。以下示例假设评审者已对照本次流程的相关画面观察到具体问题。

```js
const step = packet.journeys.find((j) => j.id === 'edit-order').steps[1]
return [{
  severity: 'high',
  title: '编辑页的保存按钮被底部栏遮挡',
  status: 'verified',
  state: 'edit',
  journey: { id: 'edit-order', step: 2 },
  evidence: [step.after],
  reproduce: ['打开订单', '编辑订单'],
  acceptance: '在同一视口进入编辑页，保存按钮完整可见。',
}]
```

- 必填 `title` 和 `severity`。严重度可用 `critical`、`high`、`medium`、`low`、`info`。可补充字符串 `detail`、动作文字数组 `reproduce`、验收条件 `acceptance` 与 0 到 1 的 `confidence`。
- `status` 省略时按 `unverified` 处理，可以无图。只有已核验目标且至少引用一项对应媒体时才能写 `verified`。系统校验证据关联，结论本身仍由评审者负责。
- 状态问题可指定当前或相邻状态 `state`，默认当前状态。独立单步用 `edge: { from, action, to }`。连续步骤用 `journey: { id, step }`，步骤编号从 1 开始。同时提供两者时必须指同一动作，引用该次连续执行的媒体。指定状态时应为该步骤的起点或终点。
- `evidence` 只列目标的实际文件名。状态引用自己的截图，步骤引用该次执行的前后帧、录像或原始合成帧。即使其他画面存在于同一证据目录，也不能用来替代当前目标的证据。
- 评审结果与原始体验证据分开存放。读取缓存时重验记录摘要及引用。评审规则、模型或提示词改变后更新 `reviewer.version`。外部评审需另行授权。Qoder 适配器只发送当前截图、必要的状态描述和已核验单步的文字描述，不发送关联状态图片、连续流程、逐帧列表或录像。
