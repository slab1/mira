/**
 * Container-side half of the MPEE bridge. This string is executed inside the sandbox
 * (`bun -e`); it is NOT trusted code and never runs on the host.
 *
 * Protocol (stdin/stdout JSON lines, see dispatcher.ts):
 *   host -> container : {"v":1,"type":"run","script":"..."}          once
 *                       {"v":1,"id":"c1","ok":true,"result":...}      responses
 *   container -> host : {"v":1,"id":"c1","tool":"read","args":{}}     requests
 *                       {"v":1,"type":"done","result":...}            finish
 *                       {"v":1,"type":"error","message":"..."}        script failed
 *
 * The script is the body of an async function with one parameter, `tools`:
 *   const f = await tools.read({ path: 'a.txt' }); return f
 * console.log is redirected to stderr so it cannot corrupt the protocol stream.
 */
export const WORKFLOW_BOOTSTRAP = String.raw`
const readline = require('node:readline')
const send = (m, cb) => process.stdout.write(JSON.stringify(m) + '\n', cb)
console.log = console.info = console.debug = (...a) => console.error(...a)
const pending = new Map()
let n = 0
const call = (tool, args) =>
  new Promise((resolve, reject) => {
    const id = 'c' + ++n
    pending.set(id, { resolve, reject })
    send({ v: 1, id, tool, args: args ?? {} })
  })
const tools = new Proxy({}, { get: (_t, tool) => (args) => call(String(tool), args) })
const finish = (m) => send(m, () => process.exit(0))
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
let started = false
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m && m.type === 'run' && !started) {
    started = true
    try {
      const result = await new AsyncFunction('tools', String(m.script))(tools)
      finish({ v: 1, type: 'done', result: result === undefined ? null : result })
    } catch (e) {
      finish({ v: 1, type: 'error', message: String((e && e.message) || e) })
    }
    return
  }
  const p = m && pending.get(m.id)
  if (!p) return
  pending.delete(m.id)
  if (m.ok) p.resolve(m.result)
  else {
    const err = new Error((m.error && m.error.message) || 'tool call failed')
    err.code = m.error && m.error.code
    p.reject(err)
  }
})
`

export const WORKFLOW_COMMAND: string[] = ['bun', '-e', WORKFLOW_BOOTSTRAP]
