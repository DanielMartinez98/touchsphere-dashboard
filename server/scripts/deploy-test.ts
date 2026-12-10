// The deploy door's rules (src/deploy.ts), with the clock in the test's hands.
//
//   npm run test:deploy      (from server/)
//
// No server, no host, no network: what is proven here is who gets in, how
// often an update may start, and that a guessing caller is shut out. The HTTP
// shape is a thin wrapper over these (routes/deploy.ts).

import assert from 'assert'
import {
  BAD_TOKEN_WINDOW_MS, COOLDOWN_MS, DeployGate, MAX_BAD_TOKENS,
  deployEnabled, deployTokenOk, expectedSha,
} from '../src/deploy'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed++
  console.log(`  ✓ ${name}`)
}

const TOKEN = 'k'.repeat(48)

console.log('deploy door')

check('shut while DEPLOY_TOKEN is unset or short', () => {
  delete process.env['DEPLOY_TOKEN']
  assert.equal(deployEnabled(), false)
  process.env['DEPLOY_TOKEN'] = 'short'
  assert.equal(deployEnabled(), false)
  assert.equal(deployTokenOk('Bearer short', undefined), false)
  const r = new DeployGate().check('Bearer short', undefined, 0)
  assert.equal(r.ok, false); if (!r.ok) assert.equal(r.status, 404)
})

process.env['DEPLOY_TOKEN'] = `  ${TOKEN}\n`

check('opens with a long token, trimmed', () => {
  assert.equal(deployEnabled(), true)
})

check('takes the token from Bearer or x-deploy-token, nothing else', () => {
  assert.equal(deployTokenOk(`Bearer ${TOKEN}`, undefined), true)
  assert.equal(deployTokenOk(undefined, TOKEN), true)
  assert.equal(deployTokenOk(TOKEN, undefined), false)          // no "Bearer "
  assert.equal(deployTokenOk(`Basic ${TOKEN}`, undefined), false)
  assert.equal(deployTokenOk(`Bearer ${TOKEN}x`, undefined), false)
  assert.equal(deployTokenOk(`Bearer ${TOKEN.slice(1)}`, undefined), false)
  assert.equal(deployTokenOk('Bearer ', undefined), false)
  assert.equal(deployTokenOk(undefined, undefined), false)
})

check('a wrong token is 401; enough of them lock everyone out for the window', () => {
  const g = new DeployGate()
  for (let i = 0; i < MAX_BAD_TOKENS; i++) {
    const r = g.check('Bearer nope', undefined, 1000 + i)
    assert.equal(r.ok, false); if (!r.ok) assert.equal(r.status, 401)
  }
  const locked = g.check(`Bearer ${TOKEN}`, undefined, 2000)
  assert.equal(locked.ok, false)
  if (!locked.ok) { assert.equal(locked.status, 429); assert.ok((locked.retryAfterS ?? 0) > 0) }
  assert.equal(g.check(`Bearer ${TOKEN}`, undefined, 1000 + BAD_TOKEN_WINDOW_MS + MAX_BAD_TOKENS).ok, true)
})

check('one start per cooldown', () => {
  const g = new DeployGate()
  assert.equal(g.mayStart(0).ok, true)
  g.started(5000)
  const soon = g.mayStart(5000 + COOLDOWN_MS - 1)
  assert.equal(soon.ok, false); if (!soon.ok) assert.equal(soon.status, 429)
  assert.equal(g.mayStart(5000 + COOLDOWN_MS).ok, true)
})

check('the expected commit is kept only when it is hex', () => {
  assert.equal(expectedSha('ABCDEF1'), 'abcdef1')
  assert.equal(expectedSha('a'.repeat(40)), 'a'.repeat(40))
  assert.equal(expectedSha('main'), undefined)
  assert.equal(expectedSha('abc'), undefined)
  assert.equal(expectedSha('abcdef1; reboot'), undefined)
  assert.equal(expectedSha(42), undefined)
})

console.log(`${passed} passed`)
