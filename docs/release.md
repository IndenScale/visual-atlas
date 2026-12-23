# Visual Atlas 0.5.1

Visual Atlas 在宿主应用构建完成后验证实际操作，交付程序和智能体可以读取的图片、录像与结构化证据。项目采用 [MITNC-1.0](../LICENSE)。分发包只提供框架和技能说明，宿主工程自行保管配置、数据、凭据与证据。

## 从 GitHub 安装

在 [v0.5.1 Release](https://github.com/IndenScale/visual-atlas/releases/tag/v0.5.1) 下载所需文件。代码包安装在宿主项目，技能包可以单独使用。核对 `release.json` 中两个附件的字节数和 SHA-256。它可以发现文件不一致，不能认证发布者。

```sh
gh release download v0.5.1 --repo IndenScale/visual-atlas --pattern visual-atlas.tgz --pattern visual-atlas-skill.zip --pattern release.json
shasum -a 256 visual-atlas.tgz visual-atlas-skill.zip
bun add --dev ./visual-atlas.tgz
bunx --bun playwright-core@1.66.1 install chromium-headless-shell
bunx --bun --no-install visual-atlas --help
```

建议使用 Bun 1.4.5。涉及录像时，PATH 中需有支持 libx264rgb 的 FFmpeg。复用媒体要求当前文件系统与运行时支持独立的写时复制克隆。如不具备这一条件，请设置 `cache: false` 执行完整采集。仅查询已有静态证据不需要浏览器。把技能包解压到智能体的技能目录后，保留同目录内的 `SKILL.md` 和 `LICENSE`。已经从此仓库链接技能的机器无需重复安装。

## 从空目录开始取证

1. 在宿主项目声明[入口、业务身份与获准操作](../README.md#最小迁移示例)。为重要任务声明完整的 `journeys`。将 `.local/visual-atlas/` 加入宿主忽略规则。建议首轮设置 `index: true`。无需历史截图、设计稿、组件库、模型或评审器。
2. 可先用 `bunx --bun --no-install visual-atlas plan visual-atlas.config.ts` 查看[计划与分母](planning.md)。如果配置工厂读取了构建产物，请先准备该产物。
3. [选择一个构建入口](../README.md#构建接入)。通用构建在产物写完后串行执行 `bunx --bun --no-install visual-atlas capture visual-atlas.config.ts`。已用 Vite 插件的项目只运行正式构建。等待整个命令成功退出。
4. 独立运行以下只读命令。示例使用上面链接中的订单任务，并假定开启索引。先从 `summary` 读取批次号。需要连续查询时设置 `--batch`，换代后重新核实本轮发布。只有显式引用的实际操作才有对应证据。

```sh
bunx --bun --no-install visual-atlas verify
bunx --bun --no-install visual-atlas summary
bunx --bun --no-install visual-atlas coverage
bunx --bun --no-install visual-atlas page journeys
bunx --bun --no-install visual-atlas step edit-order 2
bunx --bun --no-install visual-atlas reuse
```

## 从 0.5.0 升级

0.5.1 补齐 VA-518，支持[从本机设计目录规划场景](planning.md#从设计目录规划场景)。现有的配置与 v2 证据继续可用。下载并重新安装新代码包，使用 Skill 的项目同步更新该包。首次构建会因采集器更新重建相应缓存。原 [v0.5.0 发行包](https://github.com/IndenScale/visual-atlas/releases/tag/v0.5.0) 仍可按原校验清单使用。

1. 如果已有主题或组件清单，在 `planning.priors` 指定一个或两个带版本的本地文件。先执行 `plan` 读取候选、建议对照和缺少的映射。可在没有浏览器和组件库的环境规划。
2. 用 `mappings` 关联宿主已经声明的状态、单步或流程步骤，按需启用 `groups` 和 `requireAll`。重新构建后按 `capture.priors` 中的观测 ID 定位实际证据。目录本身不会产生观测。
3. 按主题跟踪的渲染输入放入 `tokens.renderInputs`。仅用于评审的规则放入 `policy.inputs`，避免进入全局构建依赖。不使用设计清单时可以跳过以上步骤。

## 从 0.3.0 升级

| 影响范围 | 迁移动作 |
| --- | --- |
| 代码与构建 | 更新本地 tgz 依赖，检查 `--help` 返回的包版本。沿用已有的 `scenarios` 和适配器，或按[命名情境](../README.md#把业务状态和情境分开)迁移。每个页面都要独立识别业务状态。 |
| 入口与对照 | `capture`、`publish` 和导入脚本返回目录。移除打开 `index.html`、传入 `render`、读取页面模板等步骤。使用 `experience.json` 和引用媒体。前后版本对照读取 `comparison.json`、`changes.json` 与 `images/`。 |
| v1 与 v2 | [完整 v1 证据](evidence.md#证据协议)仍可原样读取。缺少的批次、情境或观测来源保持未知。新采集写出 v2。缺少版本号或必要观测的材料应重新采集。底层未绑定真实观测的通用规划图仍用旧表示。 |
| 缓存与失败 | 首次构建重建采集缓存。用 `dataRevision`、`fontRevision` 和 `stateInputs` 覆盖真实依赖。只改独立预览资源后，用 `reuse` 检查影响范围。取消、必需证据缺失或静默条件失效时阻止完成，保留的上次批次不能代表新构建。 |
| 查询和评审 | 兼容 `inspect`，按 `schemaVersion` 分支读取。旧评审器若严格限制字段，需允许 v2 的情境、媒体、观测与复核记录。按点、边、步骤和对照组独立读取时使用[索引](mcp.md)。策略或模型变化须更新评审配置。 |
| 性能 | 性能文件独立版本化。旧样本保留原时间，只读参考不会计入当前预算。严格预算每轮独立重放。只有设置了就绪标记、测量目标和对应条件，才能解释各次业务等待。 |

宿主可以直接声明场景。框架不会给出审美总分或替宿主决定是否放行。

## 维护者发布流程

先安装锁定依赖和指定的 Headless Shell，确保 FFmpeg、zip、unzip、tar 可用。macOS 还需要 Swift 编译器。在项目根目录运行 `bun run release`。该命令依次运行本机验证、宿主框架接入、[订单基准](#订单基准)和分发包安装验收。所有步骤都使用本轮产物。只有分发测试结束后，才用同名文件更新 `.local/` 内的两个包和清单。分发命令不会上传文件。另可用 `bun run packages --verify --dry-run` 仅检查本次打包，或用 `bun run test:packages` 检查已有分发包。

需要按指定版本发布时，可用 `bun run release --snapshot "$(git rev-parse 'HEAD^{commit}')"`。请将 HEAD 换为受信任的提交或标签。当前打包脚本、发布入口、包配置和锁文件须匹配该快照。命令从同一快照取出代码、文档、许可和 Skill，在临时解压的实际代码包上运行同版验收脚本，并另在空宿主安装核对。验收脚本只在本机临时使用，随验收目录和本次基准结果一起清除，不覆盖工作目录中的基准报告。已有 Git 快照也可以使用 `bun run packages --verify --dry-run --snapshot <完整对象ID>` 单独验收。没有 Git 的源码包可沿用默认命令。

宿主接入流程会临时安装 Storybook 11.1.0，通过 `index` 生成真实组件索引，验证候选提取。运行 Visual Atlas 本身无需 Storybook 或组件库。

## 订单基准

`bun run benchmark` 在忽略目录中创建一次性宿主，结束时移除宿主与证据。机器可读的实测结果只保留在本机 `.local/benchmark.json`，失败不会留下上一轮的报告。每次运行使用空输出目录，所需场景和复位逻辑见源码仓库的 `tests/benchmark-host.js` 和 `tests/benchmark.js`。

- CLI 路径测量不同选择范围、视口与失败重试条件下的组合覆盖。用相同的四个组合重复执行，再把第五个列为必验，核对预算冲突、撤掉必要录像、会话中途取消、暂存文件变化、引擎缺失和有界探索耗尽。
- Vite 路径跟踪独立报表、延迟样式、共享资源、20 步流程和策略重评。用关闭缓存的完整构建比对稳定画面、身份、可达性及步骤。严格预算采用独立的正式样本。并发读取固定批次中的单步。在发布切换前再次发起并发请求，核对每个请求只返回原批次数据或要求重连。
- 每轮记录环境、目标 ID、探测和正式执行次数、媒体逻辑字节、索引及切片规模和耗时分布。耗时只描述此次运行。操作系统的缓存、磁盘占用和真实网络质量不能从这些读数推出。媒体字节统计不代表物理磁盘写入量。
