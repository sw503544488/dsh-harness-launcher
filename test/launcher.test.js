/**
 * The desktop launcher reaches the Host from `launcher.vbs`, which carries no
 * Cookie: the probe at `GET /plugins/harness-launcher/api/url` must be admitted
 * anonymously, while every mutation keeps the credential requirement.
 *
 * Admission here mirrors `@deepseek-ai/dsh-host-webserver` (`src/index.ts`,
 * `authPolicy`): a registration that declares no `auth` is `required`, and a
 * `required` request without a live Peer answers 401. That default broke
 * release 0.2.0 on DSH v0.2.2-rc.2 and later, where the launcher then believed
 * nothing was running and started a second Host on the busy port.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { apply, launcherScript } from '../index.js'

const execFileAsync = promisify(execFile)
const ORIGIN = 'http://127.0.0.1:3080'
const API = '/plugins/harness-launcher/api'

function createHarness() {
  const routes = []
  const ctx = {
    webServer: {
      getOrigin: () => ORIGIN,
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    get: (name) => (name === 'connection'
      ? { authenticatedUrl: (base) => `${base}/?token=launch-token` }
      : undefined),
    effect: (setup) => {
      setup()
      return () => {}
    },
  }
  return { ctx, routes }
}

/** Resolve a route's admission policy the way the WebServer does. */
function policyOf(route, request) {
  return typeof route.auth === 'function' ? route.auth(request) : route.auth ?? 'required'
}

function request(pathname, { method = 'GET', host = '127.0.0.1:3080' } = {}) {
  return { method, headers: { host }, url: new URL(`${ORIGIN}${pathname}`), transport: 'http' }
}

function fakeResponse() {
  const captured = { status: undefined, headers: undefined, body: undefined }
  return {
    captured,
    writeHead(status, headers) {
      captured.status = status
      captured.headers = headers
    },
    end(body) {
      captured.body = body
    },
  }
}

test('the probe is anonymous: the launcher script cannot carry a Cookie', () => {
  const { ctx, routes } = createHarness()
  apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(policyOf(routes[0], request(`${API}/url`)), 'anonymous')
})

test('the probe hands an anonymous caller the authenticated URL', async () => {
  const { ctx, routes } = createHarness()
  apply(ctx)
  const res = fakeResponse()
  await routes[0].handler(request(`${API}/url`), res)
  assert.equal(res.captured.status, 200)
  assert.match(res.captured.body, /^http/u)
})

test('every mutation keeps the credential requirement', () => {
  const { ctx, routes } = createHarness()
  apply(ctx)
  const [route] = routes
  assert.equal(policyOf(route, request(`${API}/close`, { method: 'POST' })), 'required')
  assert.equal(policyOf(route, request(`${API}/restart`, { method: 'POST' })), 'required')
  assert.equal(policyOf(route, request(`${API}/status`)), 'required')
})

test('anonymous admission does not lift the loopback check', async () => {
  const { ctx, routes } = createHarness()
  apply(ctx)
  const res = fakeResponse()
  await routes[0].handler(request(`${API}/url`, { host: 'example.com' }), res)
  assert.equal(res.captured.status, 403)
})

const SCRIPT_OPTIONS = {
  apiUrl: `${ORIGIN}${API}/url`,
  dshCommand: 'C:\\Users\\example\\AppData\\Roaming\\npm\\dsh.cmd',
  profile: 'web',
  logPath: 'C:\\Users\\example\\AppData\\Local\\dsh-harness-launcher\\launcher.log',
}

test('an occupied port that refuses the probe is not started over', () => {
  const script = launcherScript(SCRIPT_OPTIONS)
  assert.match(script, /probeStatus/u)
  assert.match(script, /OriginOf/u)
})

test('the rendered launcher parses as VBScript', { skip: process.platform !== 'win32' }, async () => {
  const script = launcherScript(SCRIPT_OPTIONS)
  const definitions = script.indexOf('\nSub StartHost()')
  assert.ok(definitions > 0, 'the launcher keeps its Sub declarations')
  // Only the constant block and the Sub/Function declarations, so cscript
  // parses the whole file without running any of its entry points.
  const header = script
    .slice(0, definitions)
    .split('\n')
    .filter((line) => line.startsWith('Option Explicit') || line.startsWith('Const '))
  const dir = await mkdtemp(join(tmpdir(), 'dsh-launcher-'))
  const file = join(dir, 'definitions.vbs')
  await writeFile(file, `${[...header, script.slice(definitions + 1)].join('\n')}\n`, 'utf8')
  await execFileAsync('cscript', ['//nologo', file], { windowsHide: true, timeout: 20_000 })
})
