import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { SignJWT, jwtVerify, decodeProtectedHeader } from 'jose'
import { z } from 'zod'
import type { Env } from '../config/env.js'
import { findKeyByKid } from './keys.js'
import { resolveCimd } from './cimd.js'

const callback = 'https://agent.meta.ai/api/hatch/oauth/callback'
export const museRegistration = z.object({
  client_name: z.literal('Muse'),
  redirect_uris: z.tuple([z.literal(callback)]),
  token_endpoint_auth_method: z
    .enum(['none', 'client_secret_post'])
    .default('client_secret_post'),
  grant_types: z
    .array(z.enum(['authorization_code', 'refresh_token']))
    .max(2)
    .refine((g) => g.includes('authorization_code'))
    .default(['authorization_code']),
  response_types: z.tuple([z.literal('code')]).default(['code']),
})

export function museEnabled(env: Env) {
  return env.oauth.cimdHosts?.includes(new URL(callback).hostname) ?? true
}

// Separate key and audience so pre-CIMD registrations cannot be reused.
function signingKey(key: Uint8Array) {
  return createHmac('sha256', key)
    .update('cosense-mcp:muse-registration')
    .digest()
}
function secret(key: Uint8Array, id: string) {
  return createHmac('sha256', key)
    .update('muse-secret:' + id)
    .digest('base64url')
}

export async function registerMuse(
  env: Env,
  metadata: z.infer<typeof museRegistration>,
) {
  const { kid, key } = env.oauth.keys.refreshToken.active
  const issuedAt = Math.floor(Date.now() / 1000)
  const jwt = await new SignJWT(metadata)
    .setProtectedHeader({ alg: 'HS256', kid })
    .setIssuer(env.issuer)
    .setAudience('muse-registration')
    .setIssuedAt(issuedAt)
    .setJti(randomUUID())
    .sign(signingKey(key))
  const id = 'muse.' + jwt
  return {
    ...metadata,
    client_id: id,
    client_id_issued_at: issuedAt,
    ...(metadata.token_endpoint_auth_method === 'client_secret_post'
      ? { client_secret: secret(key, id), client_secret_expires_at: 0 }
      : {}),
  }
}

export async function resolveClient(
  env: Env,
  id: string,
  token?: { secret: unknown },
) {
  if (!id.startsWith('muse.')) {
    if (token?.secret !== undefined) return
    return resolveCimd(id, env.oauth.cimdHosts)
  }
  if (!museEnabled(env) || id.length > 2048) return
  try {
    const jwt = id.slice(5)
    const { kid } = decodeProtectedHeader(jwt)
    if (!kid) return
    const entry = findKeyByKid(env.oauth.keys.refreshToken, kid)
    if (!entry) return
    const { payload } = await jwtVerify(jwt, signingKey(entry.key), {
      algorithms: ['HS256'],
      issuer: env.issuer,
      audience: 'muse-registration',
    })
    const metadata = museRegistration.parse(payload)
    if (token) {
      if (metadata.token_endpoint_auth_method === 'client_secret_post') {
        const expected = Buffer.from(secret(entry.key, id))
        if (
          typeof token.secret !== 'string' ||
          Buffer.byteLength(token.secret) !== expected.length ||
          !timingSafeEqual(Buffer.from(token.secret), expected)
        )
          return
      } else if (token.secret !== undefined) return
    }
    return { id, redirectUris: [callback], grantTypes: metadata.grant_types }
  } catch {
    return
  }
}
