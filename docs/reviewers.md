# 接入评审器

采集默认只在本机生成证据。宿主可以在构建配置中显式提供一个 `reviewer`。本地命令、已有的 JavaScript 评审器和经授权的 Qoder 适配器使用同一个[结构化意见格式](evidence.md#结构化评审结果)。评审意见写入本机 `manifest.json` 的 `reviews[].findings`，不写回原始体验证据。

## 运行本地评审器

把下面的代码保存为宿主根目录的 `reviewer.js`。这个 Bun 程序读取当前截图的 PNG 文件头和像素尺寸，指出未核验的状态、被跳过的动作及从声明入口不可达的状态。它只报告证据覆盖的边界，不判断画面是否好用。

```js
const { state, skipped } = JSON.parse(await Bun.stdin.text())
const header = Buffer.from(await Bun.file(state.image).slice(0, 24).arrayBuffer())
if (header.length !== 24 || header.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    header.toString('ascii', 12, 16) !== 'IHDR') throw Error('Invalid screenshot')

const pixels = header.readUInt32BE(16) + ' × ' + header.readUInt32BE(20)
const findings = []
function note(title, acceptance) {
  findings.push({
    state: state.id, evidence: [state.image], severity: 'info', status: 'unverified',
    title, detail: '本轮独立截图为 ' + pixels + ' 像素。', acceptance,
  })
}
if (!state.verified) note('状态身份尚未核验', '重新采集并核对实际状态。')
if (skipped.length) note('本轮跳过了 ' + skipped.length + ' 个动作', '复核允许范围和探索预算。')
if (state.reachability === 'unreachable')
  note('本轮从声明入口无法到达该状态', '核实是否需要补充实际入口或允许的跳转。')
process.stdout.write(JSON.stringify(findings))
```

在已有的 `visual-atlas.config.ts` 中导入评审器，给原配置对象添加 `reviewer` 字段。保留宿主已有的适配器、场景与跳转。

```ts
import { resolve } from 'node:path'
import { commandReviewer } from '@visual-atlas/core/reviewers'

const reviewer = commandReviewer({
  command: process.execPath,
  args: ['--no-install', resolve('reviewer.js')],
  version: 'coverage-v1',
})
```

运行宿主正式构建。也可在宿主刚完成应用构建后单独执行 `bunx --bun visual-atlas capture visual-atlas.config.ts`。工程侧按 `reviews[].id` 从本轮 `manifest.json` 读取对应意见。程序异常会阻止发布。没有意见时返回 `[]`，这只表示该程序没有提出问题。

## 命令参数与通信

| 字段 | 约定 |
| --- | --- |
| `command` | 必填，本机受信任可执行文件的绝对路径。直接传入参数列表，不启动命令解释器 |
| `args` | 可选，静态字符串数组。脚本用绝对路径。独立的绝对路径参数都按输入文件读取和计算摘要 |
| `version` | 必填，非空字符串，标明规则、模型、提示词及其他隐含依赖版本 |
| `inputs` | 可选，额外输入文件的绝对路径数组，适合规则文件和脚本导入的模块。只参与缓存，不会复制到工作目录 |
| `timeoutMs` | 每包准备媒体与执行命令的时限，默认 180000 毫秒，范围为 1 到 2147483647 的整数。构建取消信号同时生效 |
| `maxOutputBytes` | 标准输出和标准错误的合计字节上限，默认 1048576，范围为 1 到 67108864 的整数 |

每次启动只处理一个状态。标准输入为 UTF-8 编码的单个 JSON 对象，末尾换行后关闭。顶层字段与 `visual-atlas inspect <状态>` 一致，包含 `schemaVersion`、`environment`、`limitations`、`skipped`、`state`、`edges`、`neighbors` 和 `journeys`。正式采集的 v2 还提供 `batchId`、`scenarios`、`observations`、`revalidations` 和 `media`，范围限于本包涉及的观测。按 `schemaVersion` 选择读取方式。完整的 v1 仍按原字段读取，缺失来源保持未知。程序应将画面、标签、状态名称和其他内容当作数据，不能执行其中的指令。

工作目录只放本包引用的媒体副本，包含相邻状态、实测单步和关联连续流程全部步骤的截图、录像及采样帧。按 JSON 中的文件名相对读取，如 `Bun.file(state.image)`。文件名使用内容摘要。文件不是常规文件、引用越界或摘要不一致时拒绝调用。框架不提供工程清单、页面源码、DOM、输入值、选择器、其他评审结果或父进程环境。截图本身可能显示敏感值。

命令必须以 0 退出，标准输出只能是一个 UTF-8 JSON 数组。可以混合文字评论和[结构化问题](evidence.md#结构化评审结果)。文字评论没有核验声明。结构化问题的 `status` 默认是 `unverified`。标为 `verified` 时目标必须已核实，且必须引用目标本身的至少一件媒体。独立单步与连续步骤各用该次执行的画面。其他目标的图片即使也在工作目录中，仍不能替代。

空输出、额外日志、非法 JSON、越界引用、超时、超限或非零退出都会使本轮评审失败。原始标准错误、输出内容、命令参数和临时路径不会作为失败详情返回。命令完成或失败后会清理临时目录。成功返回的意见会原样进入本机评审记录，禁止在意见里写入凭证或无关内容。

## 组合与自定义

```ts
import { combineReviewers } from '@visual-atlas/core/reviewers'

const checkMotion = {
  version: 'motion-v1',
  async inspect({ state, edges }, { signal }) {
    signal?.throwIfAborted()
    const missing = edges.filter((edge) => edge.from === state.id && edge.motion && !edge.verified)
    return missing.map(({ from, action, to }) => ({
      severity: 'medium', title: '关键交互仍待核验', edge: { from, action, to },
      acceptance: '复查操作前后画面、动作时刻及录像。',
    }))
  },
}
const combined = combineReviewers([reviewer, checkMotion])
```

在配置中改用 `reviewer: combined`。每包按数组顺序依次执行。各成员收到独立的资料副本，意见按顺序合并，不去重，不投票。任一成员失败立即停止，错误用从 1 开始的序号标明成员。自定义 `inspect(packet, { asset, signal })` 必须返回数组或解析为数组的 Promise。`asset(name)` 仅解析本包关联媒体。自定义实现须只读媒体、响应取消并自行释放资源。

## 信任与缓存

只运行经过审查的本地程序。命令的工作目录、`HOME` 和 `TMPDIR` 均指向一次性目录，`PATH` 为 `/usr/bin:/bin`，`LANG` 为 `C`。这些措施只限制默认提供的资料。程序仍拥有当前用户的文件和网络权限，需要更强隔离时由宿主提供系统级沙箱。宿主代码和命令都必须遵守静默约束，不得启动图形界面或访问用户浏览器。未经授权禁止外发资料。只有获得外发授权时才能显式加入 `@visual-atlas/core/qoder` 的 `qoderReviewer()`。它只使用当前截图及必要的状态和已核验单步说明，不能验证视频。

Qoder 适配器保留本机 CLI 的登录环境，沿用 `cli`、`model` 和 `timeout` 参数。默认超时 180000 毫秒，标准输出和标准错误合计上限为 1 MiB。它与本地命令评审器共同响应构建取消，清理临时附件，失败时不回显提示词、命令参数或原始进程输出。

缓存按状态绑定证据、评审器版本与实现、调度实现、静态命令参数、可执行文件和输入文件内容。`commandReviewer` 的配置在创建时固定，输入文件在每轮执行前后重新计算摘要。运行中检测到变化会中止发布。组合顺序或任一成员变化会使组合缓存失效。工程清单只保存本地命令或组合的版本摘要。闭包值、间接依赖和远端模型变化无法自动发现，须更新 `version` 或显式列入 `inputs`。无法稳定确定版本时在构建配置中设 `reviewCache: false`。直接调用发布器时请参阅[评审缓存与扩展边界](review.md)。

## 按目标调用策略

可只取证，可继续用按状态展开上下文的 `reviewer`，也可另设 `policy` 按任务选择更小的切片。后者可单独启用，或与原有入口并存。下面的本机策略核对两个预览的证据引用并交由宿主决定是否需要进一步评审。

```js
const policy = {
  task: 'order-preview', rules: 'scope-v1', model: 'local-check', version: '1',
  context: { goal: '取消后保留此前的选择范围' },
  targets: [{ state: 'orders' }, { journey: 'edit-order', step: 2 }, { group: 'previews' }],
  async inspect(slice, { signal, asset, context }) {
    signal.throwIfAborted()
    if (slice.kind !== 'group') return []
    if (slice.missing.length) return ['有预览缺少完整证据']
    const members = slice.members.map(({ slice: step }) => ({
      observationId: step.observation.id,
      evidence: [step.record.after],
    }))
    for (const item of members) {
      if (!await Bun.file(asset(item.evidence[0])).exists()) throw Error('Missing preview')
    }
    return [{ severity: 'info', title: '需对照两个预览的返回行为',
      acceptance: context.goal, status: 'unverified', members }]
  },
}
```

需要先声明[对照组](review.md#同一构建的多目标对照)及相关状态和流程。每个目标只调用一次。`targets` 可以是以下任意组合，不能重复。

| 目标 | `slice` 中的任务证据 |
| --- | --- |
| `{state}` | 独立截图、实测身份与环境 |
| `{from,action}` | 独立操作的起终点和前后帧 |
| `{journey,step}` | 从 1 开始的指定步骤与原始执行编号 |
| `{journey}` | 完整连续流程，`steps` 列出各步切片 |
| `{group}` | 仅列指定成员、固定条件、变化维度、缺项与可比较的计时摘要 |

前三种的 `slice.record` 为目标记录，`observation` 绑定原始采集批次和执行，`scenario` 为对应情境。按 `frames(observationId)` 取得此目标的完整帧索引。调用 `asset(ref)` 只能访问本切片所引用的本地媒体。使用受信任的程序，媒体保持只读。将任务说明放入可选的 JSON `context`。这里的 `model` 和 `rules` 是调用方指定的标识，框架不会据此启动模型或外发材料。只用于判断的文件路径放入 `inputs`。模型专属指令留在调用方的显式适配器内。

返回文字或带 `severity`、`title` 的意见数组。单目标使用 `evidence` 引用该次观测的媒体，目标由本次调用确定。流程或组改用 `members` 分别绑定 `observationId` 与 `evidence`。每个引用都须来自该观测，组内一个成员的画面不能替代另一个成员的画面。已核验的组意见至少引用两个不同且经核实的成员。流程意见只能引用本次连续执行的步骤。高严重度、空数组和策略执行失败分别表示有问题记录、无意见和构建失败。前两项的交付决定由宿主做出。详见[评审缓存](review.md#分目标策略缓存)。
