import { expect, it } from 'vitest'
import { buildTestEnv } from '../test/envFixture.js'
import { museRegistration, registerMuse, resolveClient } from './muse.js'
import { buildAuthorizationServerMetadata } from './metadata.js'

const registration = museRegistration.parse({
  client_name: 'Muse',
  redirect_uris: ['https://agent.meta.ai/api/hatch/oauth/callback'],
})
it('requires the issued secret at the token endpoint and binds the ID to its issuer', async () => {
  const env = buildTestEnv()
  const { client_id, client_secret } = await registerMuse(env, registration)
  expect(client_secret).toBeTruthy()
  expect(
    await resolveClient(env, client_id, { secret: undefined }),
  ).toBeUndefined()
  expect(
    await resolveClient(env, client_id, { secret: client_secret }),
  ).toBeDefined()
  expect(await resolveClient(env, client_id.slice(5))).toBeUndefined()
  expect(
    await resolveClient({ ...env, issuer: 'https://other.example' }, client_id),
  ).toBeUndefined()
})
it('checks the host policy at discovery and on existing registrations', async () => {
  const env = buildTestEnv()
  env.oauth.cimdHosts = ['agent.meta.ai']
  const { client_id } = await registerMuse(env, registration)
  expect(await resolveClient(env, client_id)).toBeDefined()
  env.oauth.cimdHosts = ['chatgpt.com']
  const metadata = buildAuthorizationServerMetadata(env)
  expect(metadata).not.toHaveProperty('registration_endpoint')
  expect(metadata.token_endpoint_auth_methods_supported).toEqual(['none'])
  expect(await resolveClient(env, client_id)).toBeUndefined()
})
