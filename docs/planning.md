# 场景计划与覆盖

`bunx --bun visual-atlas plan visual-atlas.config.ts` 读取受信任的本机配置，返回 JSON。它会执行配置模块和配置工厂，结束时释放资源。规划器不会启动浏览器、执行页面操作、运行复位或采集。`@visual-atlas/core/build` 导出同步函数 `planAtlas(config)` 和 `presetConditions(preset, conditions)`。仅当配置了 `planning.priors` 时，规划函数还会读取指定的本机[设计目录](#从设计目录规划场景)。

## 选取连续流程

在已声明场景、跳转和连续流程的配置上增加 `planning`。下面的例子假定宿主按组合 ID 声明了八条流程。每条都必须有入口且只包含获准动作。

```js
const cases = ['page', 'all'].flatMap(scope =>
  ['desktop', 'narrow'].flatMap(viewport =>
    ['normal', 'retry'].map(service => {
      const id = [scope, viewport, service].join('-')
      return { id, dimensions: { scope, viewport, service }, journeys: [id] }
    })))
const planning = { preset: 'release', cases, strategy: 'pairwise' }
```

- `cases` 是宿主独立列举的组合全集。每行的非敏感 `dimensions` 使用相同的维度名集合，值为非空代号。同一组合的重复执行放入同一行的 `journeys`，每个流程最多绑定一行。没有映射的行列为待配置。无效组合用 `unsupported` 写明非敏感的排除理由。也可用组合约束，例如 `exclude: [{ when: { viewport: "narrow", service: "retry" }, reason: "unsupported-service" }]`，各字段同时匹配时排除该组合，必验项被排除则阻止构建。完整清单由宿主负责，系统无法判断未列出的组合。
- `strategy` 可用 `all`、`pairwise` 或 `explicit`。默认全部，提供 `select` 时默认显式选择。两两策略从已选集合出发，每次选取新增维度对最多的行，同分按声明顺序。单维度用 `all`。想保留原四项并追加一项时，传入 `select: 原四个组合ID的数组` 和 `required: ['all-narrow-retry']`。
- `maxCases` 限制组合数。宿主 `required`、已有的 `requirements.journeys` 及性能测量指定的流程优先。必需组合无映射、不支持或超预算会出现在 `blocked`，正式构建失败。行内 `motionSteps: [2]` 要求每条流程的第 2 步有原始录像和关键帧。`measurements: ['ready']` 要求本行关联的流程测量达到配置的有效样本数。
- 采样只改变绑定到组合的连续流程。独立状态、单步、未绑定流程和探索保持原约定。每轮用正式构建的 `capture` 或 Vite 插件执行同一份配置。保留 `reset`、数据准备与动作允许表。计划中的 `estimate` 是不考虑命中缓存和动态探索的声明量。配置文件内容变化会使相应全局输入失效。

## 三种预设

`quick` 从桌面默认条件起步，允许输入上一轮的 `planning.impact` 将新增和重采流程排在可选项前。未设预算时保留全部范围。`standard` 建议桌面和窄屏、浅深主题及正常与空态。`release` 追加分屏、长文案语言、减少动效、密集数据、慢响应与重试。用 `planning.conditions` 覆盖维度数组，例如 `{ viewport: [{width: 1024, height: 768}], locale: ['fr-FR'] }`。生成的 `conditions` 和 `missing` 用于填补宿主配置，不能代替真实数据和授权。未声明 `planning` 时不会扩展原采集范围。

## 读取结果

`bunx --bun visual-atlas coverage` 的 `scope` 按组合显示选取原因、执行次数、缺失证据和重复采集情况。`executions` 包括有复核依据的原始执行，`freshExecutions` 仅统计本轮新执行的映射流程。`plan`、`pairwise`、`combinations`、`required` 分别按选中组合、有效维度对、有效组合和必验组合计数。分母未知或为零时 `rate` 为 null。

`byScenario` 按实测情境列出状态、可达点、跳转、流程、关键动效和配置的测量，缺项见各自的 `missing`。用 `requirements` 核对显式要求，`conflicts` 检查未消歧分支，`skipped` 说明预算耗尽或操作未获准。`limitations` 中的 `no-declared-entry` 表示没有声明入口。测量未配置的图目标另见 `performance coverage`。未达到显式要求会阻止发布。覆盖数字不判断体验质量。

## 从设计目录规划场景

在已有构建配置里按需添加 `planning.priors`。只使用其中一种目录也可以。运行 `bunx --bun --no-install visual-atlas plan visual-atlas.config.ts` 查看本机候选，再把它们显式绑定到宿主目标。没有任何绑定时只列出候选，不扩大采集范围。没有目录时可以省略整个字段。宿主无需安装 Storybook。

### 读取主题与组件

| 输入 | 文件内容 | 筛选 |
| --- | --- | --- |
| `tokens` | 主题列表，或带 `themes`、`$themes` 的对象。列表项可用字符串或含 `id`、`name` 的对象。没有 ID 时用名称。兼容 Tokens Studio 的独立 `$themes.json` | 用 `themes` 按 ID 选择。用 `aliases` 将目录 ID 对应到宿主的 `appTheme`，未声明应用内主题时对应浏览器 `theme` |
| `tokens` | [DTCG Resolver](https://www.designtokens.org/tr/2025.10/resolver/) 中 `modifiers` 下某一维度的 `contexts` 键 | 用 `modifier` 指定维度，默认 `theme`。只枚举条件，不解引用或计算令牌值 |
| `storybook` | [Storybook 故事索引](https://github.com/storybookjs/storybook/blob/next/code/core/src/types/modules/indexer.ts)的 v4、v5 `entries` 或 v3 `stories`。用故事 ID 绑定，按完整组件标题对照 | 用 `titles` 按完整标题选择。跳过文档页。名称与 `state:loading`、`interaction:hover` 等标签只提示候选状态。不会执行组件、`play` 或源码导入 |

每个来源需指定 `file` 及宿主维护的 `version`。相对路径按 CLI 工作目录或 Vite 根目录解析。每份 JSON 须为本机普通文件，最大 16 MiB，不接受文件符号链接。引用地址不会触发额外文件或网络读取。只填写适合在宿主本机工程报告中保存的名称和代号。选中主题和故事的组合上限为 4096。计划会拒绝未知版本的索引、重复 ID、空筛选结果和失去来源的映射。

### 映射提交按钮

下面假设主题 ID 为 `light`、`dark`，组件标题为 `Checkout/SubmitButton`。在两个主题下，宿主都已声明表单的默认和禁用状态、从表单点击提交的单步，以及第二步出现错误的连续流程。先按实际目录调整故事 ID，按应用调整目标。完整的可运行接入见源码仓库的 `tests/priors.test.js`。

```js
const themes = ['light', 'dark']
const priors = {
  tokens: {
    file: 'design/$themes.json', version: 'palette-42', themes,
    renderInputs: { light: ['design/day.tokens.json'], dark: ['design/night.tokens.json'] },
  },
  storybook: {
    file: 'storybook-static/index.json', version: 'checkout-3', titles: ['Checkout/SubmitButton'],
  },
  mappings: themes.flatMap(theme => [
    { theme, story: 'checkout-submitbutton--default', target: { state: theme + '/default' } },
    { theme, story: 'checkout-submitbutton--disabled', target: { state: theme + '/disabled' } },
    { theme, story: 'checkout-submitbutton--loading', target: { from: theme + '/default', action: 'send' } },
    { theme, story: 'checkout-submitbutton--error', target: { journey: theme + '-failure', step: 2 } },
  ]),
  groups: [
    { id: 'buttons', task: 'submit', by: 'variant', component: 'Checkout/SubmitButton',
      theme: 'light', fixed: ['theme'], varying: ['businessId'] },
    { id: 'recovery', task: 'error', by: 'theme', story: 'checkout-submitbutton--error',
      fixed: ['businessId'], varying: ['theme'] },
  ],
  requireAll: true,
}
export default { ...host, planning: { ...host.planning, priors } }
```

- 两种目录并用时，每行通过 `theme` 和 `story` 共同定位。只有一种目录时省略另一坐标。同一组件的不同候选需要不同的目标。独立状态、单次操作与流程步骤按各自身份读取。操作和步骤按终点核对主题，步号从 1 开始。只能绑定宿主已声明并授权的目标，不能靠猜测探索结果或加载组件示例补足。
- `plan` 的 `priors.candidates` 区分 `planned`、`unmapped`、`not-selected`。未映射项另列在 `priors.unmapped`，可选流程未抽中时保留对应候选。`requireAll` 默认关闭，开启后缺少绑定会阻止发布。必验流程沿用原有组合约束与预算。
- `priors.comparisons` 建议同一主题、同一组件的变体对照，以及同一故事跨主题对照。只将宿主在 `priors.groups` 明确选择的关系加入[同批对照](review.md#同一构建的多目标对照)。每组需要 2 至 64 个已映射成员。所需流程优先进入计划。缺少映射或必需组合超预算时检查 `blocked`。成功后可用 `visual-atlas group buttons` 和 `visual-atlas verify-group recovery` 复核。
- 查看 `buildAtlas` 返回的 `priors` 或本机 `manifest.json` 的 `capture.priors`。其中 `sources` 保留来源类型、格式、版本及 SHA-256，已取证目标标记为 `observed` 并绑定 `observationId`。复用时按本批 `revalidations` 查原始观测。`observed` 只说明目标有证据，变体是否符合预期仍要查看实际画面。目录名称、说明、标签和令牌值不进入体验包或只读 MCP。目录候选总数不能替代应用覆盖分母。

### 渲染文件和评审规则

`tokens.renderInputs` 按所选主题 ID 列出实际参与渲染的文件或目录。依赖合并到已映射状态或操作终点的 `stateInputs`。沿用宿主已有的依赖和授权，其他受影响页面也须在 `stateInputs` 或全局 `inputs` 中列出。浏览器实际请求的共享资源继续按真实依赖判断。若明暗两份样式表都被浏览器加载，任一份变化都可能影响两套证据。

仅用于检查的企业设计语法和 SaaS Lint 规则，可以通过[宿主评审策略](reviewers.md#按目标调用策略)配置，例如 `policy: { ...existingPolicy, inputs: [...(existingPolicy.inputs ?? []), 'rules/grammar.md', 'rules/saas-lint.json'] }`。由受信任的本机 `inspect` 读取和解释这些规则，框架只跟踪依赖，不自动执行规则文件。仅改这些文件会重评，不触发视觉重采。若规范或目录直接被打包、导入 Vite 配置或列入全局输入，仍按构建依赖判定。详见[先验与证据的边界](adr/0017-sampling.md)。
