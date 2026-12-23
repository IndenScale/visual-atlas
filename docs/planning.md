# 场景计划与覆盖

`bunx --bun visual-atlas plan visual-atlas.config.ts` 读取受信任的本机配置，返回 JSON。它会执行配置模块和配置工厂，结束时释放资源。规划器不会启动浏览器、执行页面操作、运行复位或采集。纯函数 `planAtlas(config)`、`presetConditions(preset, conditions)` 由 `@visual-atlas/core/build` 导出。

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
