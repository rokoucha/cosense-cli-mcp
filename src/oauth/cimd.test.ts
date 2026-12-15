import { it, expect, vi } from 'vitest'
import { resolveCimd, isPublicAddress } from './cimd.js'

const id = 'https://chatgpt.com/oauth/client.json'
const doc = {
  client_id: id,
  redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  grant_types: [
    'authorization_code',
    'refresh_token',
    'urn:ietf:params:oauth:grant-type:jwt-bearer',
  ],
}
it('accepts an explicit public client option and checks identity', async () => {
  expect(await resolveCimd(id, ['chatgpt.com'], async () => doc)).toMatchObject(
    {
      id,
      redirectUris: doc.redirect_uris,
    },
  )
  for (const invalid of [
    { client_id: id + 'x' },
    { token_endpoint_auth_methods_supported: ['private_key_jwt'] },
    { redirect_uris: ['http://example.org'] },
  ])
    expect(
      await resolveCimd(id, undefined, async () => ({ ...doc, ...invalid })),
    ).toBeUndefined()
})
it('rejects invalid URLs and unlisted hosts before network access', async () => {
  const fetch = vi.fn()
  for (const url of [
    'https://127.0.0.1/a',
    'https://[::1]/a',
    'http://example.org/a',
    id + '#x',
    'https://example.org:8080/a',
    'https://user@example.org/a',
  ])
    await resolveCimd(url, undefined, fetch)
  await resolveCimd(id, ['com'], fetch)
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects special IP ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '::ffff:127.0.0.1',
    '::1',
    'fc00::1',
    'fe80::1',
    '64:ff9b::1',
  ])
    expect(isPublicAddress(ip)).toBe(false)
  expect(isPublicAddress('1.1.1.1')).toBe(true)
})

it.each([
  'http://example.com/cb',
  'https://example.com/#',
  'javascript:alert(1)',
  '/relative',
  'https://user:pass@example.com/',
])('rejects unsafe redirects: %s', async (uri) => {
  expect(
    await resolveCimd(id, undefined, async () => ({
      ...doc,
      redirect_uris: [uri],
    })),
  ).toBeUndefined()
})

it.each([
  'http://127.0.0.1:1234/cb',
  'http://[::1]:1234/cb',
  'http://localhost:1234/cb',
])('allows loopback redirects: %s', async (uri) => {
  expect(
    await resolveCimd(id, undefined, async () => ({
      ...doc,
      redirect_uris: [uri],
    })),
  ).toBeDefined()
})
