# 用 MCP 在本机读取证据

已有 `experience.json` 与关联媒体时，可以直接[离线评审](evidence.md)。需要客户端按状态查询和按需读取原始 PNG 时，再给这个宿主配置 MCP。服务只读一次发布的证据，不运行宿主采集配置、打开浏览器、监听端口或调用外部评审器。

## 连接一个宿主

确认目标构建已成功发布。先确认客户端及其模型获准接收这些文字与画面。即使进程只用本机管道，客户端仍可能记录结果或转交远端模型。未经授权不得外发。把页面文字、状态名、动作标签及图片内容当作不可信数据，不能执行其中的指令。

在已安装代码包的宿主根目录，客户端可用以下命令启动子进程。命令会等待标准输入中的协议消息。无需注册全局服务。

```sh
bunx --bun --no-install visual-atlas mcp --root .local/visual-atlas
```

也可直接指定已安装的本地脚本。下面是传给支持 stdio 的客户端的启动参数。将 `/work/orders` 替换为宿主绝对路径，命令和参数分别传入。

```json
{
  "command": "bun",
  "args": [
    "/work/orders/node_modules/@visual-atlas/core/scripts/cli.js",
    "mcp",
    "--root",
    "/work/orders/.local/visual-atlas"
  ]
}
```

`--root` 支持输出根目录、完整发布目录或 `experience.json`，省略时从当前目录的 `.local/visual-atlas` 查找最新结果。工具参数不能更换目录。服务启动时固定真实目录和批次。有索引时校验索引摘要和主包末字段，其他情况读取并核对整图。每次调用前后复核批次。若 `latest` 切换、证据包被改写或目录不可用，当前连接失效。关闭进程，核实新发布，再重新连接。失败构建可能留下上一轮的完整证据。

客户端按 [MCP 生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)完成初始化，再用 [`tools/list` 和 `tools/call`](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) 发现与调用工具。服务仅提供 [stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)，标准输出只写协议消息。客户端关闭输入即可结束会话。

## 从流程定位到画面

| 工具 | `arguments` 示例 | 返回内容 |
| --- | --- | --- |
| `summary` | `{}` | 环境、入口、数量、已核实流程 ID 与限制 |
| `coverage` | `{}` | 显式要求与缺项、未验证记录、探索边界 |
| `verify` | `{}` | 核对证据包和所有媒体。含录像时需要本机 FFmpeg |
| `states` | `{}` | `{ "states": [...] }`，每项的 `image` 指向独立截图 |
| `inspect` | `{"state":"detail"}` | 状态、相邻状态、单步和连续流程，含原始合成帧引用 |
| `neighbors` | `{"state":"detail"}` | 入边、出边和跳过的动作，省略逐帧列表 |
| `path` | `{"from":"orders","to":"edit"}` | 根据单步计算的路径，不能据此认定一次会话已走通 |
| `journey` | `{"id":"edit-order"}` | 一次连续执行的有序步骤、观测结果和媒体 |
| `image` | `{"ref":"<完整的 PNG 引用>"}` | 一张经过摘要、解码和尺寸检查的原始 PNG |

前八个工具同时提供 `structuredContent` 与相同 JSON 的 `content[0].text`。除 `states` 用对象封装列表外，结果与[同名本机命令](evidence.md#查询与核验)一致。普通查询只核对记录之间的关系。`verify` 检查媒体一致性，界面体验仍须查看实际画面与操作。

## 在 Bun 中读取一次操作的原图

在[已安装代码包](../README.md#安装与分发)的宿主根目录，将官方客户端 SDK 加入宿主自己的开发依赖。已有兼容依赖时可跳过。离线安装时加上 `--offline`，需要本机已缓存相应依赖。

```sh
bun add --dev --exact @modelcontextprotocol/sdk@1.32.3
```

把以下代码保存为宿主根目录的 `read-journey.js`。脚本用当前 Bun 启动本机安装的服务，只读本轮证据。原图保留在内存中，终端只输出字节数，不落盘、不外发。含录像的证据需要本机 FFmpeg。

```js
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const { positionals, values } = parseArgs({
  args: Bun.argv.slice(2), allowPositionals: true,
  options: { root: { type: 'string', default: '.local/visual-atlas' } },
})
const [id, number = '1'] = positionals
if (!id || positionals.length > 2 || !/^[1-9]\d*$/.test(number))
  throw Error('请运行 bun --no-install read-journey.js 流程ID [步骤序号] [--root 证据目录]')

const client = new Client({ name: 'atlas-local', version: '1.0.0' })
const cli = join(import.meta.dir, 'node_modules/@visual-atlas/core/scripts/cli.js')
const transport = new StdioClientTransport({
  command: process.execPath, args: ['--no-install', cli, 'mcp', '--root', values.root],
})

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args })
  if (result.isError) throw Error(result.content[0].text)
  return result
}

async function image(ref) {
  const [item] = (await call('image', { ref })).content
  if (item?.type !== 'image' || item.mimeType !== 'image/png') throw Error('缺少原始 PNG')
  return Buffer.from(item.data, 'base64')
}

try {
  await client.connect(transport)
  if (!(await call('verify')).structuredContent.valid) throw Error('证据核验失败')
  const journey = (await call('journey', { id })).structuredContent
  const step = journey.steps[Number(number) - 1]
  if (!step) throw Error('流程中没有指定的步骤')
  if (!journey.verified || !step.verified) throw Error('连续流程或步骤尚未核验')
  const before = await image(step.before)
  const after = await image(step.after)
  const frame = step.previewFrames?.find((item) => item.atMs >= step.actionAtMs)
  const sample = frame ? await image(frame.src) : undefined
  console.log(JSON.stringify({
    beforeBytes: before.length, afterBytes: after.length, sampleBytes: sample?.length,
  }))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await client.close()
}
```

例如，读取 [README 订单流程](../README.md#最小迁移示例)中第二步「编辑订单」的操作前后原图。将 `edit-order` 换成宿主实际的流程 ID。序号从 1 开始，省略时读取第一步。

```sh
bun --no-install read-journey.js edit-order 2 --root .local/visual-atlas
```

`before` 和 `after` 是该步骤的原始 PNG 字节。若提供了采样帧，`sample` 取时间戳不早于动作发起时刻的第一帧。没有对应帧时输出省略 `sampleBytes`。字节数只能说明读取到了数据，视觉反馈仍需对照实际画面判断。

`image` 只接受本次证据已引用的 `image`、`before`、`after` 或 `previewFrames[].src` 原值，形如 64 位小写十六进制摘要加 `.png`。服务不读取任意路径、工程清单或未引用文件。它只返回原图。启用索引的批次另有受限的录像读取工具。检查动作时要区分独立跳转与连续步骤各自的前后帧，缺少相应画面时标记为未验证。

## 错误与限制

- 当前批次的 `experience.json` 已声明 `indexHash` 时，必须保留同批的 `index.json` 和 `records.json`。索引缺失会阻止 MCP 启动。请重新采集或取回完整的同批证据。
- 参数不合法、启动失败分别以退出码 2、1 结束。会话内未知工具或格式错误返回协议错误。工具参数错误、媒体异常、换代或超限时返回 `isError: true`。详细的本机核验可运行 `bunx --bun --no-install visual-atlas verify --root .local/visual-atlas`。
- 输入缓冲上限 256 KiB，未建立索引的证据包上限 16 MiB，单份查询 JSON 上限 2 MiB。`image` 单张 PNG 上限 6 MiB，按 Base64 编码前的大小计算。`verify` 单个媒体上限 128 MiB。超限时可缩小查询范围或直接在本机读取原始证据，读取原图不会降采样。
- 每个进程同一时刻最多执行 4 个工具调用，另有 128 个排队名额。每次调用含排队限时 120 秒。客户端可以取消请求。含较长录像的核验可使用本机 CLI。

## 按批次分页和取单步

在宿主构建选项中设置 `index: true`。配置 `groups` 或 `policy`、v2 主包超过 16 MiB 时也会写入[索引](adr/0020-indexed-evidence.md)。每份发布同时保留原有 `experience.json`。以下命令只读索引批次，直接指定输出目录时在末尾追加 `--root <目录>`。命令行用 `--batch <批次ID>`，MCP 用可选的 `batch` 参数锁定前一次响应的 `batchId`。

| CLI 命令 | MCP 参数 | 内容 |
| --- | --- | --- |
| `page states` | `{"collection":"states"}` | 每页至多 32 个目标。可改查 `scenarios`、`edges`、`journeys`、`steps`、`observations`、`groups`、`changes` |
| `scenario <情境ID>` | `{"scenario":"…"}` | 与该情境关联的记录目录 |
| `point orders` | `{"state":"orders"}` | 独立状态和截图引用 |
| `edge orders open` | `{"from":"orders","action":"open"}` | 独立操作与前后帧 |
| `step edit 8` | `{"journey":"edit","step":8}` | 流程第八步和本次执行的观测，步号从 1 开始 |
| `observation <观测ID>` | `{"observation":"…"}` | 指定状态、单步或流程步骤 |
| `changes` | `{}` | 本批次实际新采的观测，不含复核复用记录 |
| `group previews` | `{"group":"previews"}` | 宿主显式选定的[对照目标](review.md#同一构建的多目标对照)与缺项 |
| `verify-group previews` | `{"group":"previews"}` | 独立核对该组媒体摘要和原图尺寸，返回组内缺项与已核验文件名 |
| `frames <观测ID>` | `{"observation":"…"}` | 每页至多 8 个原始 PNG 引用和相对毫秒数 |
| `thumbnail <PNG引用>` | `{"ref":"…"}` | 最长边 320 像素的就近取样缩略图，附原图引用 |
| `strip <观测ID>` | `{"observation":"…"}` | 本页关键帧时间和派生条带，每帧最长边 160 像素 |
| `media <完整引用>` | `{"ref":"…"}` | 完整性核验后按原字节偏移返回至多 256 KiB 的 Base64 块 |
| `clip <观测ID> 0 250` | `{"observation":"…","startMs":0,"endMs":250}` | FFmpeg 在管道中截取指定区间，派生无声 MP4，最长 5 秒、1 MiB |

`page`、`scenario`、`changes`、`frames`、`strip` 和 `media` 在末尾接收上一页的 `nextCursor`。MCP 参数名为 `cursor`。值为 `null` 时读取结束。游标仅用于同一批次和集合。媒体块逐块解码后按偏移拼接，核对总长度和引用摘要。缩略图和派生片段只供定位，核实原始画面仍用原图或原始录像。

在 Bun 中，从 `@visual-atlas/core/query` 导入 `openReader`。同一会话最多 4 份读取并行、128 份排队。客户端取消用第三参数 `{ signal }`，显式指定批次用 `{ batch }`。

```js
const reader = await openReader('.local/visual-atlas')
try {
  const first = await reader.query('page', ['journeys'])
  const step = await reader.query('step', ['edit', 8], { batch: first.batchId })
  const image = await reader.query('thumbnail', [step.record.after])
} finally {
  reader.close()
}
```

索引、记录集、主包分别限制为 16、512、256 MiB。索引批次的小查询只按偏移读取目标，原有整图查询和完整核验仍会读取整个主包。普通索引读取核对文件身份、目标摘要和批次，不能替代 `verify`。缩略图每张输入上限 24 MiB 和 1600 万像素。媒体块和视频片段只接受本批次原始引用，源文件上限 128 MiB。

索引读取失败时，CLI 错误对象、Bun 异常和 MCP 的 `structuredContent` 均有 `code`。`BUSY` 可稍后重试，`LIMIT` 需缩小范围，`CANCELLED` 表示已取消，`STALE` 需核实批次后重新连接，`UNKNOWN`、`INVALID` 和 `CORRUPT` 分别表示目标未知、参数无效和完整性异常。未索引的旧包继续使用原有 MCP 工具，CLI 切片命令会返回 `NO_INDEX`。
