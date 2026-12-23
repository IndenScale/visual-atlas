import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { join } from 'node:path'
import { rm, symlink } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { openReader, queryExperience } from '../src/query.js'
import { openEvidenceSession, verifyExperience } from '../src/verify.js'
import { digest } from '../src/contract.js'
import { chain, local } from './index-data.js'

const cli = join(import.meta.dir, '../scripts/cli.js')
async function mcp(root, run) {
  const client = new Client({ name: 'index', version: '1' })
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, 'mcp', '--root', root], cwd: root,
      env: { PWDEBUG: '1', PLAYWRIGHT_BROWSERS_PATH: root }, stderr: 'pipe',
    }))
    await run((name, args) => client.callTool({ name, arguments: args }))
  } finally { await client.close() }
}

test('a missing index cannot downgrade an indexed MCP session', () => local(async root => {
  const { path } = await chain(root, {}, 2)
  await rm(join(path, 'index.json'))
  await rejects(openEvidenceSession(root, { packetLimit: 16 * 1024 * 1024 }), /Missing evidence index/)
  await rejects(verifyExperience(path))
}))

test('single records, paging, cancellation, bounded concurrency and replacement are batch scoped', () =>
  local(async root => {
    const { batchId, path } = await chain(root)
    const reader = await openReader(root)
    try {
      const step = await reader.query('step', ['walk',8])
      expect(step).toMatchObject({ batchId, journey: 'walk', step: 8, kind: 'step',
        record: { from: 's7', to: 's8' }, observation: { kind: 'step', step: 8 } })
      expect(await reader.query('observation', [step.observation.id])).toEqual(step)
      const edge = await reader.query('edge',['s7','next'])
      expect(edge.observation.id).not.toBe(step.observation.id)
      expect(edge.kind).toBe('edge')
      const states = await Promise.all(Array.from({ length: 21 }, (_,i) => reader.query('point', ['s'+i])))
      for (const row of [step, ...states]) expect(JSON.stringify(row)).not.toMatch(/"steps"|"journeys"|sensitive|selector|captureKey|\/state/)
      const pages = await reader.query('page',['observations'])
      expect(pages.total).toBe(61)
      expect((await reader.query('page',['observations',pages.nextCursor])).items).toHaveLength(29)
      await rejects(reader.query('scenario',[step.scenario.id, pages.nextCursor]), { code: 'INVALID' })
      await rejects(reader.query('step',['walk',0]), { code: 'INVALID' })
      await rejects(reader.query('step',['walk',1],{signal: AbortSignal.abort()}), { code: 'CANCELLED' })
      const jobs = Array.from({length:132}, () => reader.query('step',['walk',8]))
      await rejects(reader.query('point',['s1']), { code: 'BUSY' })
      for (const result of await Promise.all(jobs)) expect(result).toEqual(step)
      const args = [process.execPath,cli,'step','walk','8','--root',root,'--batch',batchId]
      expect(JSON.parse(Bun.spawnSync(args).stdout)).toEqual(step)
      await mcp(root, async call => {
        const responses = await Promise.all(Array.from({length:100}, () => call('step',{ journey:'walk', step:8, batch:batchId })))
        for (const response of responses) expect(response.structuredContent).toEqual(step)
        await chain(root)
        expect((await call('page',{collection:'states'})).structuredContent.code).toBe('STALE')
      })
      await rejects(reader.query('point',['s7']), {code:'STALE'})
      await rejects(queryExperience({root,command:'page',ids:['observations',pages.nextCursor]}), {code:'STALE'})
      expect(JSON.parse(Bun.spawnSync(args).stderr).code).toBe('STALE')
      expect((await queryExperience({root, command:'changes'})).total).toBe(0)
      await verifyExperience(path)
    } finally { reader.close() }
  }), 30000)

test('a packet larger than 16 MiB automatically enables indexed queries without loading media or host files', () =>
  local(async root => {
    const { path } = await chain(root, {index:undefined}, 2, 'x'.repeat(17 * 1024 * 1024))
    await rm(join(path,'manifest.json'))
    await Bun.write(join(root,'visual-atlas.config.ts'), "throw Error('untrusted')")
    const reader = await openReader(root)
    const ref = (await reader.query('point',['s1'])).record.image
    await rejects(reader.query('point',['s0']), {code:'LIMIT'})
    const preview = await reader.query('thumbnail',[ref])
    expect(preview).toMatchObject({ refs:[ref],method:'nearest-neighbour',mimeType:'image/png' })
    const original = await reader.query('media',[ref])
    expect(digest(Buffer.from(original.data,'base64')) + '.png').toBe(ref)
    await rejects(reader.query('media',['../manifest.json']), { code:'UNKNOWN' })
    const extra = digest('unreferenced') + '.png'
    await Bun.write(join(path,extra),'unreferenced')
    await rejects(reader.query('media',[extra]), { code:'UNKNOWN' })
    await rm(join(path,ref))
    await symlink('records.json',join(path,ref))
    await rejects(reader.query('media',[ref]), { code:'CORRUPT' })
    await mcp(root,async call => {
      expect((await call('page',{collection:'states'})).structuredContent.total).toBe(3)
      expect((await call('point',{state:'s0'})).structuredContent.code).toBe('LIMIT')
      expect((await call('step',{journey:'walk',step:2})).structuredContent.kind).toBe('step')
      expect((await call('media',{ref})).isError).toBe(true)
    })
    await Bun.write(join(path,'records.json'),'[]')
    await rejects(reader.query('point',['s2']), { code:'STALE' })
    reader.close()
    await rejects(openReader(root), { code:'CORRUPT' })
  }), 30000)
