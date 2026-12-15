import { lookup } from 'node:dns'
import { get } from 'node:https'
import ipaddr from 'ipaddr.js'
import { z } from 'zod'

const redirectUri = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value)
      return (
        !url.hash &&
        !value.includes('#') &&
        !url.username &&
        !url.password &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      )
    } catch {
      return false
    }
  })

const documentSchema = z.object({
  client_id: z.string(),
  redirect_uris: z.array(redirectUri).min(1).max(10),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
})

export function isPublicAddress(address: string) {
  const ip = ipaddr.parse(address)
  return (
    ip.range() === 'unicast' &&
    (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::') as ipaddr.IPv6, 3))
  )
}

export class MetadataUnavailable extends Error {}

let activeDownloads = 0
async function download(url: URL) {
  if (activeDownloads >= 16) throw new MetadataUnavailable()
  activeDownloads++
  try {
    return await requestDocument(url)
  } finally {
    activeDownloads--
  }
}
function requestDocument(url: URL) {
  return new Promise<unknown>((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        ...{ autoSelectFamily: false },
        signal: AbortSignal.timeout(5000),
        headers: {
          'User-Agent': 'cosense-cli-mcp',
          Accept: 'application/json',
        },
        // Check the actual address passed to the socket, without a second DNS lookup.
        lookup(host, _, done) {
          lookup(host, { all: true }, (err, addresses) => {
            const result = addresses?.find((a) => isPublicAddress(a.address))
            if (err || !result)
              return done(err ?? new Error('No public address'), '', 0)
            done(null, result.address, result.family)
          })
        },
      },
      (response) => {
        response.on('error', () => reject(new MetadataUnavailable()))
        if (response.statusCode === 429 || (response.statusCode ?? 0) >= 500) {
          response.destroy()
          reject(new MetadataUnavailable())
          return
        }
        if (
          response.statusCode !== 200 ||
          response.headers['content-type']
            ?.split(';')[0]
            ?.trim()
            .toLowerCase() !== 'application/json'
        ) {
          response.destroy()
          reject(new Error('Invalid metadata response'))
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 65536)
            return response.destroy(new Error('Metadata too large'))
          chunks.push(chunk)
        })
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    request.on('error', () => reject(new MetadataUnavailable()))
  })
}

export async function resolveCimd(
  id: string,
  hosts?: string[],
  fetchDocument = download,
) {
  try {
    if (id.length > 2048) return
    const url = new URL(id)
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      url.href !== id ||
      /[?#]/.test(id) ||
      url.pathname === '/' ||
      !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(url.hostname) ||
      (hosts && !hosts.includes(url.hostname))
    )
      return
    const doc = documentSchema.parse(await fetchDocument(url))
    if (
      doc.client_id !== id ||
      !(
        doc.token_endpoint_auth_methods_supported?.includes('none') ??
        doc.token_endpoint_auth_method === 'none'
      ) ||
      (doc.grant_types && !doc.grant_types.includes('authorization_code')) ||
      (doc.response_types && !doc.response_types.includes('code'))
    )
      return
    return {
      id,
      redirectUris: doc.redirect_uris,
      grantTypes: doc.grant_types ?? ['authorization_code'],
    }
  } catch (error) {
    if (error instanceof MetadataUnavailable) throw error
    return undefined
  }
}
