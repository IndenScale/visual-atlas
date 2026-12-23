import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { observeDeployment } from '../src/runner.js'
import { deploymentTarget } from '../src/deployment.js'
import { readPerformance } from '../src/verify.js'
import { queryPerformance } from '../src/performance-query.js'

test('observe only reads explicitly allowed routes and has no publication rights over latest', async () => {
  const root = await mkdtemp(join(tmpdir(),'atlas-observe-'))
  const requests = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      requests.push([req.method,path,req.headers.get('cookie')])
      if (path === '/redirect') return Response.redirect(req.url+'/forbidden')
      if (path === '/page') return new Response('visible')
      return new Response(`<!doctype html><button>Open</button>
        <script>
          let done
          document.querySelector('button').onclick = () => {
            document.cookie = 'private=true'
            done = fetch('/page').then(r=>r.text()).then(text=>{
              document.body.className = text
              performance.mark('atlas:ready')
            })
          }
        </script>`,{headers:{'Content-Type':'text/html'}})
    },
  })
  try {
    const adapter = join(root,'adapter.js')
    await Bun.write(adapter,`
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.body.className || 'list'
      window.atlasWait = () => done
    `)
    const config = {
      root, adapter,
      deployment:{origin:server.url.origin,paths:['/','/page','/redirect'],readOnly:true,build:'a'},
      scenarios:['list','visible'].map(id=>({ id, route:'/', width:300, height:150 })),
      transitions:[{ from:'list', to:'visible', action:'open', safe:true, label:'Open', input:{type:'click',selector:'button'} }],
      performance:{repeats:1,targets:[{ id:'page',from:'list',action:'open',readyDefinition:'content',budgetMs:10 }]},
    }
    const {path, performance} = await observeDeployment(config)
    expect(performance[0].readyMs.n).toBe(1)
    expect(performance[0].budget).toBe('inconclusive')
    expect(requests).toEqual([['GET','/',null],['GET','/page',null]])
    const previous = await Bun.file(path).text()
    expect(previous).not.toContain(server.url.origin)
    expect((await readPerformance(path)).mode).toBe('deployment')
    expect((await queryPerformance(['environment','--root',path])).deploymentBuild).toBe('a')
    expect((await readdir(root)).sort()).toEqual(['adapter.js','observation.json'])
    config.scenarios[0].route = '/redirect'
    await rejects(observeDeployment(config), /redirect/)
    expect(requests.length).toBe(3)
    expect(await Bun.file(path).text()).toBe(previous)
    const { application } = deploymentTarget(config)
    for (const [path,method] of [['/page?a','GET'],['/','POST'],['/other','GET']])
      await rejects(application(new Request('http://127.0.0.1'+path,{method})), /allowance/)
    expect(requests.length).toBe(3)
    await rejects(observeDeployment({...config,reset(){}}), /read-only/)
    config.deployment.paths.push('//invalid/')
    await rejects(observeDeployment(config), /same-origin/)
  } finally {
    await server.stop(true)
    await rm(root,{recursive:true,force:true})
  }
},15000)
