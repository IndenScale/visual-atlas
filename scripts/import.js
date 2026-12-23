import { readFile, realpath } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { publish } from '../src/publish.js'
const [file, output = '.local/import'] = process.argv.slice(2)
const base = await realpath(dirname(file))
const { states } = JSON.parse(await readFile(file, 'utf8'))
const graph = {
  states: states.map((s, i) => ({
    id: String(i + 1),
    name: [s.section, ...s.steps].join(' · '),
    group: s.profile,
    image: s.image,
    path: [],
    route: s.route,
    ...(Array.isArray(s.pageOverflow) && s.pageOverflow.length === 2 && s.pageOverflow.every(Number.isFinite)
      ? { pageOverflow: s.pageOverflow }
      : {}),
    ...(Array.isArray(s.scrollAreas)
      ? { scrollAreas: s.scrollAreas.filter((x) => typeof x === 'string') }
      : {}),
  })),
  edges: [],
  skipped: [],
}
console.log(
  await publish(output, graph, {
    load: async (ref) => {
      const path = await realpath(resolve(base, ref))
      if (!path.startsWith(base + sep) || !path.endsWith('.png')) throw Error('Unexpected image path')
      return readFile(path)
    },
  }),
)
