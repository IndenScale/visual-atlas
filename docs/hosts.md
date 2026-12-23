# 宿主构建接入

`@visual-atlas/core/hosts` 按最终产物提供接入方式。先按 [安装与分发](../README.md#安装与分发) 安装代码包和指定的 Chrome Headless Shell。框架在内存中响应浏览器请求，无须启动开发服务器或预览服务。产物和证据目录必须分开，并把证据根目录加入宿主的 `.gitignore`。

| 宿主 | 采集时机 | 接入方式 |
| --- | --- | --- |
| Vite 7、8 直接构建的 React、Vue 或其他客户端项目 | 同一客户端构建的全部输出写完后 | 最后一个插件使用 `viteAtlas(config)` |
| Astro、Next.js 静态导出、多页站点 | 静态生成、复制资源、后处理全部结束后 | 在正式构建末尾串行执行 CLI，配置用 `staticSite(config)` |
| [Angular 等非 Vite 单页应用](#非-vite-单页应用) | 客户端目录生成后 | CLI 使用 `singlePage(config)` |
| [Void Pages](#void-pages) | 全部环境与预渲染结束后 | CLI 使用 `voidApp(config)` |
| [进程内服务端渲染](#其他本地服务端渲染) | 浏览器和服务端产物全部完成后 | CLI 使用 `serverApp(config)` |
| 需要自定义接口的站点 | 最终产物已就绪时 | 通过 `staticSiteApplication` 组合本地请求处理器 |

每次正式构建选择一个入口。构建进程必须等待采集成功。若宿主在 Vite 之后还会生成页面、处理其他环境或改写文件，请用最终阶段的 CLI。Vite 内部构建结束时，这类站点可能尚未生成完整页面。

## 共用状态与动作

以下例子假设站点发布在 `/docs/`，首页有一个通向 `/docs/guide/` 的链接。路由和页面中的链接、资源地址都使用真实发布路径。宿主提供自己的状态识别逻辑，框架不会从路由推断状态。

```ts
// atlas.options.ts
const size = { width: 1280, height: 800 }
export default {
  adapter: 'atlas.js',
  scenarios: [
    { ...size, id: 'home', route: '/docs/', entry: true },
    { ...size, id: 'guide', route: '/docs/guide/' },
  ],
  transitions: [{
    from: 'home', action: 'read', label: '阅读指南', to: 'guide', safe: true,
    input: { type: 'click', selector: 'a[href="/docs/guide/"]' },
  }],
  requirements: { reachable: ['guide'] },
}
```

```js
// atlas.js
window.atlasPrepare = () => window.pageReady?.()
window.atlasWait = () => window.pageReady?.()
window.atlasIdentify = () => {
  const heading = document.querySelector('main h1')?.textContent.trim()
  return { 文档首页: 'home', 使用指南: 'guide' }[heading]
}
```

如页面需要异步加载，宿主实现 `pageReady()` 并等待当前界面的业务就绪条件。跨文档导航后同样要能识别实际页面。实际项目还需按角色、视口、数据状态和主题扩展覆盖，纳入空态、失败、返回与取消，为关键交互声明 `motion` 和连续流程。只有纯静态且没有操作的站点可以设 `requireInteractions: false`。

## Vite 客户端构建

保留宿主现有框架插件，把 `viteAtlas` 放到插件列表末尾。它返回一个 Vite `PluginOption`，其中包含写盘前的检查和写盘后的采集。[Vite 会自动展开插件组合](https://vite.dev/guide/using-plugins#adding-a-plugin)，把它作为一个元素传入即可。React 示例使用项目已有的 React 插件。Vue 项目同样在现有 `vue()` 后放置 `viteAtlas(atlas)`。Visual Atlas 运行时不导入 Vite、React 或 Vue。

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteAtlas } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default defineConfig({
  base: '/docs/',
  build: { outDir: 'site' },
  plugins: [react(), viteAtlas(atlas)],
})
```

React JSX、Vue 单文件组件和 Preact 的懒加载路由共用同一个插件。默认精确核对资源文件名。若生成的文件名仅用于加载，可按[模块依赖图](incremental.md#vite-懒加载与文件名哈希)配置 `viteAtlas({ ...atlas, viteAssetNames: 'opaque' })`，减少无关动态块文件名变化引起的重采。

在宿主项目执行 `bunx --bun vite build`。使用 [Vite 的构建条件和插件顺序](https://vite.dev/guide/api-plugin#conditional-application)，以及 [Rollup 输出钩子](https://rollupjs.org/plugin-development/#closebundle) 等待同一目录下的全部输出与排在前面的异步收尾任务。失败向构建进程传递。开发服务、预览、监听、SSR、库构建和 `write: false` 的内存构建不采集。多输出目录或会在采集后继续写盘的后置钩子会使插件报错，复杂流水线可改用最终阶段的 CLI。

Vite 自己的 `built` 提示可能先于采集结束。请以构建进程成功退出且本轮完整证据已发布为准。通过 JavaScript 调用时，等待 `await build(...)`。Vite 7 的 HTML 构建需要项目根目录和入口使用一致的物理路径。若项目路径经过符号链接，例如 macOS 临时目录的 `/var`，请使用 `root: await realpath(projectDir)`，其中 `realpath` 来自 `node:fs/promises`。

- 插件取 Vite 的项目根目录、实际输出目录和 `base`。`adapter`、`inputs` 与证据 `root` 按 Vite 项目根目录解析。默认输出到 `.local/visual-atlas/latest`。如配置中另填 `dist` 或 `base`，必须与构建匹配。使用 `./` 或空的相对基路径时，从虚拟站点根目录挂载。外部 CDN 地址需要先本地化。
- Vite 默认的 `appType: 'spa'` 允许请求 HTML 的无扩展名路径回退到入口。使用 `appType: 'mpa'` 时按下表严格查找。自定义 `application` 时由宿主接管全部请求。
- 需要在写盘后读取文件或准备本地服务时，使用 `viteAtlas(config, configure)`。第二个参数接收 `{ root, base, dist, signal }`，其中 `root` 为 Vite 项目根目录。函数可异步返回补充配置，通常按顶层字段覆盖第一参数。证据目录须在第一参数声明，插件在 Vite 清空目录前检查它与构建目录是否重叠。补充配置不得改变该目录。

```ts
viteAtlas({ ...atlas, root: '.local/visual-atlas' }, async ({ dist, signal }) => {
  const revision = await Bun.file(`${dist}/data-revision.txt`).text()
  signal.throwIfAborted()
  return { dataRevision: revision.trim() }
})
```

### 证据与发布目录隔离

[Vite 默认会复制 publicDir](https://vite.dev/config/build-options#build-copypublicdir)。证据目录应与构建输出、公开资源目录分开。插件在构建开始时预检，在 Vite 内置的清空和复制操作之前，通过前置 `renderStart` 再次解析输出目录、启用复制的公开资源目录及其符号链接。即使其他插件到 `buildEnd` 才把本地证据目录链接到公开目录，也会中止这次构建。保留旧输出时，也会检查目标目录中的符号链接，避免覆盖已经发布的本地证据。

这些检查针对 Vite 内置的目录处理，只能反映检查时的路径关系。宿主自行复制文件、硬链接、检查后的并发改写和外部发布脚本不在保障范围内。请勿让这些任务接触本地证据目录。

### 释放资源与中断

采集结束后，框架在复核构建输入和发布前依次等待补充配置、静态配置的 `dispose()`。同一函数只调用一次。准备或采集失败时也会释放已接管的资源。若某个清理函数失败，框架仍执行其余清理，合并报告错误并保留上一轮完整证据。`configure` 在返回配置前抛错时，需要自行释放尚未交给插件的资源。

Vite、CLI、`buildAtlas` 和 `runCapture` 在采集期间共用临时信号监听器。`SIGINT` 和 `SIGTERM` 会取消当前进程内所有活跃采集。只需取消某次构建时，向它传入 `AbortSignal`。静态与补充配置的 `signal` 均有效，取消其中之一不会误伤使用独立信号的其他构建。耗时的宿主回调应检查收到的信号，并在取消时及时结束。

框架保留宿主已有的监听器。请让宿主等待构建 Promise 结束。监听器立即调用 `process.exit()`、强制终止进程或回调拒绝结束时，清理可能无法完成。发现遗留锁时，先核对相关进程已停止，再清理锁。

## 静态导出与多页站点

把原有的完整静态生成命令放在 `build:app`。正式构建使用 `bun run build:app && bunx --bun visual-atlas capture visual-atlas.config.ts`。配置文件导出函数，以便写盘结束后才解析目录。路径相对于命令的工作目录。

```ts
// visual-atlas.config.ts
import { staticSite } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default () => staticSite({ ...atlas, dist: 'dist', base: '/docs/' })
```

`staticSite` 异步返回完整采集配置。也可使用 `await buildAtlas(await staticSite(config))`。默认目录为 `dist`，默认基路径为 `/`。[Astro 的 build.format](https://docs.astro.build/en/reference/configuration-reference/#buildformat) 支持目录式和文件式输出。[Next.js 静态导出](https://nextjs.org/docs/app/guides/static-exports) 通常使用 `out`，上例需将 `dist` 改为实际导出目录。文件式页面请同步更新场景和真实链接。此适配器只服务已导出的文件，动态服务器逻辑需由宿主另行提供。

| 请求路径，假设挂载到 `/docs/` | 构建目录下的目标 |
| --- | --- |
| `/docs/` | `index.html` |
| `/docs` | 默认 404，仅在 `allowBareBase: true` 时返回 `index.html` |
| `/docs/guide/` 或 `/docs/guide/index.html` | `guide/index.html` |
| `/docs/about` | 优先精确文件 `about`，其次 `about.html` |
| `/docs/about.html` | `about.html` |
| `/docs/assets/site.css?v=3` | `assets/site.css` |
| `/docs/guide`，仅存在 `guide/index.html` | 404，必须保留目录尾斜杠 |
| 未挂载路径、缺失页面和资源 | 404，无首页回退 |

使用规范路径能保证浏览器正确解析相对地址。[Playwright 请求拦截](https://playwright.dev/docs/api/class-page#page-route) 对重定向只保证处理首个 URL。为保持采集隔离，所有宿主返回含 `Location` 的 301、302、303、307 或 308 响应都会导致采集失败。迁移时将入口、链接与资源地址指向最终的同源路径。需要观察真实跳转时，保留原有操作并单独核实终点，不能用预设终点替换操作。

### 子路径首页的返回链接

Next.js 的 [`basePath`](https://nextjs.org/docs/app/api-reference/config/next-config-js/basePath) 会自动加到 `Link` 的目标路径。假设部署前缀是 `/docs`，导出的首页链接实际指向 `/docs`。若部署环境在这个地址直接提供首页，可显式启用 `allowBareBase`。场景和动作选择器按导出的实际链接填写。使用 [`trailingSlash: true`](https://nextjs.org/docs/app/api-reference/config/next-config-js/trailingSlash) 且链接指向 `/docs/` 时，保留默认配置即可。

```ts
export default () => staticSite({ ...atlas, dist: 'out', base: '/docs/', allowBareBase: true })
```

开启后，仅对部署根 `/docs` 的 GET 和 HEAD 请求使用 `index.html`，不重定向，也不改变浏览器地址。脚本、图片和站内链接要使用含部署前缀的站内绝对路径，如 `/docs/assets/theme.js`。在 `/docs` 下，浏览器会把 `./assets/theme.js` 解析为 `/assets/theme.js`。子目录页仍须使用 `/docs/guide/`。更改此选项会使采集缓存失效。

## 与自定义应用组合

`await staticSiteApplication(dist, { base, allowBareBase })` 返回异步的 `Request → Response` 函数，接收 GET 和 HEAD。它不启动监听服务。用自定义 `application` 接管同源接口时，调用该函数处理剩余静态请求。以下示例沿用 `staticSite` 生成的配置，同时保留基路径和处理器代码的缓存指纹。

```ts
import { staticSite } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default async () => {
  const site = await staticSite({ ...atlas, dist: 'out', base: '/docs/' })
  return {
    ...site,
    async application(request: Request) {
      if (new URL(request.url).pathname === '/docs/api/menu')
        return new Response(Bun.file('data/menu.json'))
      return site.application(request)
    },
    inputs: [...site.inputs, 'data/menu.json'],
  }
}
```

`staticSite` 与 `viteAtlas` 把挂载路径、路由方式、宿主适配器代码和构建产物纳入缓存判断。插件还跟踪 Vite 报告的配置依赖，若临时依赖已删除则关闭本轮采集复用。仅使用底层请求处理器时，宿主须在 `inputs` 和 `dataRevision` 中覆盖实际路由配置、接口实现与数据。无法可靠确定数据版本时关闭缓存。

## 非 Vite 单页应用

Angular 客户端、其他客户端路由器以及自行打包的 React 或 Vue 应用可在最终构建命令后使用 `singlePage`。将 `dist` 指向包含浏览器入口的目录。只有挂载前缀内请求 HTML 的无扩展名路由可以回退到入口，缺失的脚本、图片与普通接口不会得到首页。以下示例假设项目部署在 `/app/` 下，场景和资源地址都带有此前缀。

```ts
import { singlePage } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default () => singlePage({
  ...atlas, dist: 'dist/shop/browser', base: '/app/',
  dataRevision: 'fixed-catalog',
  endpoints: {
    '/api/products': 'data/products.json',
    '/api/unavailable': { file: 'data/unavailable.json', status: 503 },
  },
})
```

`endpoints` 也适用于默认构建、Vite 和静态站点。在浏览器的同源 GET、HEAD 请求中，只对 fetch 和 XMLHttpRequest 生效，优先于宿主请求处理器。键是准确的站内路径，不自动添加部署前缀。同一路径的所有查询参数共用一份响应。文件路径相对于命令工作目录或 Vite 项目根目录。支持指定 `contentType` 和 `status`（200 或 400 至 599）。浏览器无法指定本机文件名。文件放在构建目录与公开目录外。依赖查询参数、身份或写操作的接口请使用自定义处理器。

## Void Pages

[Void](https://void.cloud/guide/pages-routing/overview) 可以在客户端构建之后继续生成 HTML。保留原有的 `voidPlugin` 和框架插件，在整个生产构建成功后串行运行一次 `bunx --bun visual-atlas capture visual-atlas.config.ts`。这条路径不再添加 `viteAtlas`。

[静态预渲染](https://void.cloud/guide/ssg)使用下列配置。默认读取 `dist/client`，按实际产物选择 `/orders` 或 `/orders/`。客户端自行处理全部路由且提供 `index.html` 时可改为 `mode: 'spa'`。

```ts
import { voidApp } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default () => voidApp({ ...atlas, mode: 'static' })
```

使用 [Bun 服务端产物](https://void.cloud/integrations/nodejs-bun-deno)时，在每次构建后的新 CLI 进程中导入本轮可信的应用模块。使用导出 `app.fetch` 的模块，避免执行会启动监听器的入口。

```ts
import { voidApp } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default async () => voidApp({
  ...atlas, mode: 'server',
  app: (await import('./dist/ssr/app.js')).default,
})
```

服务器模式将 `dist`（默认 `dist/client`）作为本机 ASSETS 绑定，将 `serverDir`（默认 `dist/ssr`）自动加入全局指纹。客户端、服务端和证据目录相互独立。自定义目录时同步修改导入路径。不会部署项目、连接云端或模拟 Cloudflare 专用绑定。宿主服务代码本身须配置为使用获准的本地资源，不要在长期进程中复用上一次构建的模块实例。

## 其他本地服务端渲染

`serverApp` 支持兼容 Fetch API 的本机处理函数。每次接收真实的 `Request` 和入口场景，返回 `Response`，或明确返回 `null` 将静态资源交给严格的站点挂载。请将全部服务端依赖加入 `inputs`。只有 `dist` 下的文件可以作为公开静态资源。服务代码仅在宿主进程中运行，其文件和网络权限不会被浏览器沙箱限制。

```ts
import { serverApp } from '@visual-atlas/core/hosts'
import atlas from './atlas.options.ts'

export default async () => {
  const { render } = await import('./build/server/app.js')
  return serverApp({
    ...atlas, dist: 'build/client',
    inputs: [...(atlas.inputs ?? []), 'build/server'],
    handle(request) {
      if (new URL(request.url).pathname.startsWith('/assets/')) return null
      return render(request)
    },
  })
}
```

客户端和静态站点可按[实际资源](incremental.md)增量复用。服务端处理器可能从任意位置读写，服务端模式按完整构建、配置和数据版本判断。动态数据不可确定时关闭缓存。
