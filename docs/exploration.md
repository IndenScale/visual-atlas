# 有界探索与重复回放

Visual Atlas 从宿主明确指定的入口出发，在授权范围内寻找更多可达状态。每次探索都使用本轮构建产物，正式归档仍会独立核实状态、跳转和必经流程。先按 [README](../README.md) 完成静默构建与身份识别，再选择模式。

| `exploration.mode` | 哪些动作进入探索队列 |
| --- | --- |
| `declared` | 默认。只执行已声明的状态、跳转和连续流程，无需 `atlasActions` |
| `discovered` | 从显式入口逐层探索。只执行页面当前提供且命中宿主允许表的候选 |
| `hybrid` | 在上述候选之外，优先沿当前状态已声明的跳转深入。即使 `atlasActions` 只返回新增动作，也可以走到后续页面 |

两种探索模式都要求至少一个 `entry: true`。已有 `transitions` 会保留在正式采集计划中。同一起点有同名已声明动作时，以声明中的执行方式和目标为准。探索不会放宽宿主已经声明的验收条件。

## 从订单详情发现编辑页

下面的配置已知订单列表和详情，编辑页通过实际点击发现。`requirements` 指定本轮必须验证的结果。编辑页即使没有独立路由，也可以从入口沿首次到达它的步骤重新取证。

```ts
// visual-atlas.config.ts
const viewport = { width: 1280, height: 800 }
export default {
  adapter: 'atlas.js',
  scenarios: [
    { ...viewport, id: 'orders', route: '/orders', entry: true },
    { ...viewport, id: 'detail', route: '/orders/42' },
  ],
  transitions: [{
    from: 'orders', action: 'open', label: '打开订单', to: 'detail', safe: true,
    input: { type: 'click', selector: 'a[href="/orders/42"]' },
  }],
  exploration: {
    mode: 'hybrid',
    actions: [{
      from: 'detail', action: 'edit', label: '编辑订单', safe: true,
      input: { type: 'click', selector: 'button[name=edit]' },
    }],
    maxDepth: 3,
    maxStates: 20,
    maxActions: 40,
    replays: 2,
  },
  journeys: [{ id: 'edit-order', entry: 'orders', actions: ['open', 'edit'] }],
  requirements: { states: ['edit'], reachable: ['edit'], journeys: ['edit-order'] },
}
```

```js
// atlas.js。ordersReady 由宿主提供，等待页面和业务数据就绪。
window.atlasPrepare = () => window.ordersReady()
window.atlasWait = () => window.ordersReady()
window.atlasIdentify = () => {
  const title = document.querySelector('main h1')?.textContent.trim()
  return { 订单列表: 'orders', 订单详情: 'detail', 编辑订单: 'edit' }[title]
}
window.atlasActions = () =>
  window.atlasIdentify() === 'detail' && document.querySelector('button[name=edit]:enabled')
    ? ['edit']
    : []
```

`atlasActions()` 只返回当前可执行的动作 ID 数组，可以异步完成。请保证 ID 非空、稳定、唯一，识别和枚举均无副作用。接口只接收字符串数组，拒绝包含脚本、输入描述等对象的候选。框架按稳定顺序处理候选，凭宿主定义的规则决定是否执行。

允许表中每项包含 `action`、`label` 和 `safe: true`，可选 `from`、`input`、`motion` 和 `settleMs`。省略 `from` 会允许在所有提供该动作的状态执行，建议尽可能明确指定来源。特定状态的规则优先于同名全局规则。未获允许的候选只记来源和 `not-allowed`，不把页面返回的候选名称写入证据。

## 同一业务 ID 的不同抵达路径

订单页选择「本页 50 条」和「全部 12,480 条」后，路由、按钮和页面阶段可能完全相同。先让适配器从当前界面独立识别业务阶段和选择范围。下面假设页面在 `main` 上体现当前阶段与选择范围，按钮用 `data-action` 提供稳定代号。

```js
// atlas.js。准备和等待仍按宿主自己的就绪条件实现。
const orders = () => document.querySelector('main')
window.atlasIdentify = () => orders().dataset.phase  // orders、selected 或 preview
window.atlasDiscriminators = () => ({
  selection: orders().dataset.selectionScope ?? null,  // page、all 或未选择
})
window.atlasActions = () => [...document.querySelectorAll('button[data-action]:enabled')]
  .map(button => button.dataset.action)
```

```ts
const controls = [
  ['page', '选择本页'], ['all', '选择全部'], ['preview', '预览'],
  ['cancel', '取消预览'], ['back', '返回列表'],
]
export default {
  adapter: 'atlas.js',
  scenarios: [{ id: 'desktop', width: 1440, height: 900, locale: 'zh-CN' }],
  states: [{ id: 'list', scenario: 'desktop', businessId: 'orders', entry: true, route: '/orders' }],
  exploration: {
    mode: 'discovered',
    identity: { fields: ['selection'], structure: true, route: true },
    actions: controls.map(([action, label]) => ({
      action, label, safe: true,
      input: { type: 'click', selector: 'button[data-action="' + action + '"]' },
    })),
  },
  journeys: ['page', 'all'].map(choice => ({
    id: 'preview-' + choice, entry: 'list', actions: [choice, 'preview', 'cancel', 'back'],
  })),
}
```

两条流程从同一入口开始。选择范围不同，框架为两个 `selected` 和两个 `preview` 分别留证。取消时回到各自的选择状态，返回时回到列表。要确认具体条数，请对照各条流程的预览前后帧。配置里的动作都应当可以在隔离环境中安全重放。

### 身份线索

在 `discovered` 和 `hybrid` 中，框架始终比较同一情境、业务 ID 和应用主题下的候选动作集合。动作 ID 排序后计算摘要。以下线索独立启用，默认均关闭。

| `exploration.identity` | 读取与归一化规则 |
| --- | --- |
| `fields` | 非重复字段名数组。只读 `window.atlasDiscriminators()` 可异步返回对象。按字段名排序，只取明确指定的自有属性，值限字符串、布尔值、有限数字或 `null`。字段在当前阶段不适用时显式返回 `null`。缺少字段、回调失败或返回复合值都会阻止采集 |
| `structure: true` | 按页面顺序记录主要语义元素、控件及最近语义父元素的标签、受限角色、隐藏、禁用、勾选、展开和选中标记。忽略正文、时间戳文本、输入内容、样式类和动态 ID。列表顺序与控件增删仍可能影响结构 |
| `route: true` | 读取 `location.pathname`，忽略查询参数和片段。使用哈希路由或路径含变化编号时，可用稳定业务代号区分页面 |

判别字段、结构和路径在页面内计算 SHA-256，离开页面的只有这些线索的摘要。动作 ID 仍需交给宿主匹配授权规则，未批准的名称不写入证据。摘要相等只能说明已选线索相同。不要将凭证、个人信息、时间戳或随机数当作业务代号。原图可能直接显示页面内容，摘要不会给画面脱敏。

### 拆分与待消歧

每个入口和实际动作序列都保留自己的抵达记录。同一前缀的重复探测、正式取证及每次中间重放都要符合已记录的身份。不同前缀的处理取决于实测结果。

1. 业务字段、结构、路径或动作集合能证明差异时，保留业务 ID，为不同状态分配 `variantId`，独立重放各自的前缀。用图内 `id` 查询状态。宿主已声明的跳转不会被改写到另一个目标，冲突时构建失败并指出起点和动作。
2. 线索相同时，比较已在原点执行、两边都获准且输入一致的后续动作。例如选择后都叫 `selected`，但预览分别读到 `preview-page` 和 `preview-all`，即可拆分。已有多个分支时，新的抵达必须与仍可能匹配的分支都能区分。只对原点有效的授权不会转移给新分支，原点的拒绝也不能由全局允许绕过。
3. 返回已在本路径上出现且身份一致的上游状态时，记录回路并停止重复展开。自动发现的原地跳转也会尝试比较后果。没有可比动作、后果相同或预算不足时，保留待消歧的抵达和已知边界。相同终点的两个独立前缀即使都没有后续动作，也不会据此认定它们等价。

在 `coverage` 中沿 `exploration.conflicts` 查找两次抵达。用 `first` 和 `other` 定位 `exploration.arrivals[]`，再按 `observationId` 读取对应状态或单步的原始画面。待消歧的边保留本次操作前后帧，标为 `unresolved: true`、`verified: false`，不用于计算路径或满足必验跳转。连续流程经过这条边会阻止构建。需要补证时，优先细化业务识别或独立判别字段。详见[抵达与冲突记录](evidence.md#抵达与冲突记录)。

## 探索边界

| 配置 | 默认值 | 含义 |
| --- | ---: | --- |
| `maxDepth` | 5 | 每个入口深度为 0。到达上限后停止向下展开 |
| `maxStates` | 100 | 探索可访问的不同状态总数，包含显式入口。达到上限后只允许走向已访问状态的已知边 |
| `maxActions` | 200 | 每个非空前缀计一次，含后续比较。比较结果转成正式计划中的边不重复扣减。重播前缀中的既有步骤和重复核验不另计 |
| `replays` | 1 | 每次探测从入口独立执行的总次数。大于 1 时核对多次抵达的业务 ID、应用主题、候选集合和已启用的线索 |

上限均为整数，`maxStates` 至少能容纳全部入口，`replays` 至少为 1。每个探测都从新上下文开始，复核前缀的每一步。比较动作可能同时产生新的起点和终点，因此执行前须有两个剩余状态名额。探索预算限制规划范围，正式采集会独立重放已选状态、跳转和连续流程。

发现的状态不继承入口的标题、角色、路由和业务参数。`discovered: true` 标识自动扩展的状态或跳转，`discoveryEntry` 记录探索时的起点，可据此查找入口的声明上下文。它无法证明执行后的实际角色。角色变化需要明确声明相应状态与跳转。禁止手填发现结果、跳过项或摘要。

`experience.json` 中的 `exploration` 记录本轮预算、访问状态数、展开边数及探测次数。`skipped` 中的 `depth-limit`、`state-limit`、`action-limit` 分别表示深度、状态、动作预算不足。存在跳过项时 `complete` 为 `false`。即使为 `true`，覆盖范围也只限于当前入口和宿主提供的候选。

探索被截断时，已声明的状态、跳转与连续流程仍须完成。若需要强制检查新发现状态、边或者可达性，请写入 `requirements`。缺少必需证据或实测目标不符时构建失败。图上路径只表示跳转可连接。需要连续执行证明时声明 `journeys`，详见 [证据协议](evidence.md)。

## 控制时间、随机性和服务状态

这些选项均位于配置顶层，默认关闭。只开启影响当前应用的控制项。

```ts
{
  fixedTime: '2026-01-01T00:00:00Z',
  randomSeed: 42,
  async reset({ scenario, signal }) {
    await service.reset({ entry: scenario.id, signal })
  },
}
```

- `fixedTime` 接受带时区的 ISO 8601 时间戳，精确到秒或毫秒。页面里的 `Date.now()` 和无参数 `new Date()` 使用固定时间。计时器、动画、录像时间轴及宿主时钟仍正常运行。
- `randomSeed` 接受 0 到 4294967295 的整数。每个新文档按相同种子重新开始 `Math.random()` 序列。密码学随机源和宿主进程的随机数不受影响。
- `reset` 在每次新建探测或正式采集会话前调用，负责复位宿主服务。参数 `scenario` 是本次准备的场景副本，连续流程和新发现状态使用实际入口。一次会话内不会中途复位。请响应 `signal` 的取消请求，失败时抛出异常。
- 每轮重新探索。缓存匹配时可复用完整的正式采集证据，不再次执行对应会话的 `reset`。策略、前缀、复位函数和确定性设置都参与复用判断。服务实现、闭包数据和可影响画面的依赖请纳入 `inputs` 或 `dataRevision`。
