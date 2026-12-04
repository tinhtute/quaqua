import { test } from 'node:test'
import assert from 'node:assert/strict'

import { screen } from '../src/memory-gate.js'
import { fakeEngine } from './fake.js'

// The engine owns the patterns and the bound; the mod only relays its verdict.
// The command it asks for must be one the engine actually answers.

test('screen asks for `quaqua memory scan` with the line on stdin', async () => {
  const made = fakeEngine()
  const verdict = await screen(made.$, { root: '/ws', text: '- dùng pnpm' })

  assert.deepEqual(verdict, { ok: true, text: '- dùng pnpm' })
  assert.deepEqual(made.calls.process[0].argv, ['quaqua', 'memory', 'scan'])
  assert.equal(made.calls.process[0].init.stdin, '- dùng pnpm')
})

test('screen refuses a flagged line and names the engine pattern', async () => {
  const made = fakeEngine({
    scan: { exitCode: 1, stdout: '', stderr: 'quaqua: refused: contains a GitHub token\n' },
  })
  const verdict = await screen(made.$, { root: '/ws', text: '- key ghp_' + 'a'.repeat(24) })

  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /GitHub token/)
})

test('a scan that cannot run is a refusal, never an allow', async () => {
  const made = fakeEngine({ scan: new Error('ENOENT: quaqua') })
  const verdict = await screen(made.$, { root: '/ws', text: '- clean' })

  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /unavailable/)
})
