import assert from 'node:assert/strict'
import test from 'node:test'

import { safeOutputTail } from '../account.mjs'

test('AGY account diagnostics redact callback URLs, OAuth tokens and bare codes', () => {
  const authCode = '4/0AUn6Hd_exampleAuthorizationCode'
  const longToken = 'A'.repeat(64)
  const text = [
    `callback https://localhost:1455/oauth2callback?code=${authCode}&state=private`,
    'code=another-secret-value',
    'ya29.a0AfH6SMB_secret_access_token',
    '1//0grefresh_token_value',
    longToken,
    'agy exited with code 1',
  ].join('\n')
  const cleaned = safeOutputTail(text, 1_000)
  assert.equal(cleaned.includes(authCode), false)
  assert.equal(cleaned.includes('another-secret-value'), false)
  assert.equal(cleaned.includes('ya29.'), false)
  assert.equal(cleaned.includes('1//'), false)
  assert.equal(cleaned.includes(longToken), false)
  assert.match(cleaned, /localhost:1455\/oauth2callback/)
  assert.match(cleaned, /agy exited with code 1/)
})

test('AGY account diagnostics keep only a bounded tail', () => {
  const cleaned = safeOutputTail(`${'diagnostic '.repeat(60)} tail`, 40)
  assert.equal(cleaned.length, 43)
  assert.match(cleaned, /^\.\.\./)
  assert.match(cleaned, /tail$/)
})
