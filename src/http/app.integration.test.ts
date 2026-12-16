import * as cimd from '../oauth/cimd.js'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SKILL_FILES } from '../guidance/index.js'
import { computeS256Challenge } from '../oauth/pkce.js'
import { buildTestEnv } from '../test/envFixture.js'

interface FakeChild extends EventEmitter {
  stdout: PassThrough
  stderr: PassThrough
  stdin: Writable
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new Writable({
    write(_chunk, _enc, cb) {
      cb()
    },
  })
  return child
}

const VALID_PAT = 'valid-pat'
const INVALID_PAT = 'invalid-pat'

/** downloadFileの書き出し先。テストから一時ファイルの後始末を確かめるために控える。 */
const downloadOutputPaths: string[] = []
const uploadInputPaths: string[] = []
const uploadedBodies: Buffer[] = []

vi.mock('node:child_process', () => ({
  spawn: (
    bin: string,
    args: string[],
    options: { env?: Record<string, string> },
  ) => {
    const child = createFakeChild()
    const command = args[0]
    setImmediate(() => {
      if (command === 'downloadFile') {
        const outputPath = args[2] as string
        downloadOutputPaths.push(outputPath)
        const png = Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          Buffer.from('fake png body'),
        ])
        void import('node:fs/promises').then(async (fs) => {
          await fs.writeFile(outputPath, png)
          child.stdout.end(
            JSON.stringify({
              path: outputPath,
              contentType: 'image/png',
              size: png.length,
            }),
          )
          child.stderr.end(`download warning: ${outputPath} ${VALID_PAT}`)
          child.emit('close', 0)
        })
        return
      }
      if (command === 'uploadFile') {
        const inputPath = args[2] as string
        uploadInputPaths.push(inputPath)
        void import('node:fs/promises').then(async (fs) => {
          uploadedBodies.push(await fs.readFile(inputPath))
          child.stdout.end(
            JSON.stringify({
              embedUrl:
                'https://scrapbox.io/files/5f151efbacbb17001a58f120.txt',
              originalname: 'hello.txt',
              contentType: 'text/plain',
              size: 5,
            }),
          )
          child.stderr.end('')
          child.emit('close', 0)
        })
        return
      }
      if (command === 'whoami') {
        if (options.env?.['COSENSE_PAT'] === VALID_PAT) {
          child.stdout.end('{"id":"user123"}')
          child.stderr.end('')
          child.emit('close', 0)
        } else {
          child.stdout.end('')
          child.stderr.end('HTTP 401 unauthorized')
          child.emit('close', 1)
        }
        return
      }
      if (command === 'listProjects') {
        // 上流CLIが401時に実際に出す文面(末尾のlogin誘導を含む)
        child.stdout.end('')
        child.stderr.end(
          'HTTP 401 Unauthorized\nhttps://scrapbox.io/api/projects\n\n\nRun `cosense login https://scrapbox.io` to authenticate.',
        )
        child.emit('close', 1)
        return
      }
      if (command === 'browsePage') {
        child.stdout.end('# Test Page\n\n## 本文\nhello world')
        child.stderr.end('')
        child.emit('close', 0)
        return
      }
      if (command === 'browseRelatedPages') {
        child.stdout.end('# Related Pages\n\n## 1 hop link\nExample')
        child.stderr.end(`文芸的データベースを出力できません ${VALID_PAT}`)
        child.emit('close', 0)
        return
      }
      child.stdout.end('')
      child.stderr.end(`unexpected command: ${command}`)
      child.emit('close', 1)
    })
    return child
  },
}))

const { createApp } = await import('./app.js')

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (address && typeof address === 'object') {
        const { port } = address
        probe.close(() => resolve(port))
      } else {
        probe.close(() => reject(new Error('failed to allocate a free port')))
      }
    })
  })
}

function extractHiddenInput(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(html)
  if (!match?.[1]) {
    throw new Error(`hidden input "${name}" not found`)
  }
  return match[1]
}

function extractCsrfCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error('Set-Cookie header missing')
  }
  const match = /cosense_mcp_csrf=([^;]+)/.exec(setCookieHeader)
  if (!match?.[1]) {
    throw new Error('csrf cookie not found')
  }
  return match[0]
}

describe('OAuth + MCP integration', () => {
  let server: Server
  let baseUrl: string
  const redirectUri = 'https://client.example.com/callback'

  const clientId = 'https://client.example.org/oauth.json'
  const resolve = cimd.resolveCimd
  beforeAll(async () => {
    vi.spyOn(cimd, 'resolveCimd').mockImplementation((id, hosts) =>
      resolve(id, hosts, async () => ({
        client_id: clientId,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
      })),
    )
    const port = await getFreePort()
    baseUrl = `http://127.0.0.1:${port}`
    const env = buildTestEnv({ issuer: baseUrl })
    const app = createApp(env)
    server = app.listen(port, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('exposes an unauthenticated health check', async () => {
    const res = await fetch(`${baseUrl}/health`)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    await expect(res.json()).resolves.toEqual({ status: 'ok' })
  })

  it('exposes protected resource and authorization server metadata', async () => {
    const prm = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    expect(prm.status).toBe(200)
    const prmBody = (await prm.json()) as {
      resource: string
      authorization_servers: string[]
      scopes_supported: string[]
    }
    expect(prmBody.resource).toBe(`${baseUrl}/mcp`)
    expect(prmBody.authorization_servers).toEqual([baseUrl])
    // `/authorize` は空scopeを拒否するので、要求すべきscopeがdiscoveryで分かる必要がある
    expect(prmBody.scopes_supported).toEqual([
      'cosense:read',
      'cosense:write',
      'offline_access',
    ])

    const asm = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
    expect(asm.status).toBe(200)
    const asmBody = (await asm.json()) as {
      issuer: string
      code_challenge_methods_supported: string[]
    }
    expect(asmBody).toHaveProperty(
      'registration_endpoint',
      baseUrl + '/register',
    )
    expect(asmBody).toHaveProperty('token_endpoint_auth_methods_supported', [
      'none',
      'client_secret_post',
    ])
    expect(asmBody.issuer).toBe(baseUrl)
    expect(asmBody).toMatchObject({
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
    expect(asmBody.code_challenge_methods_supported).toEqual(['S256'])
  })

  it('distinguishes temporary metadata failures from invalid clients', async () => {
    vi.mocked(cimd.resolveCimd).mockRejectedValueOnce(
      new cimd.MetadataUnavailable(),
    )
    const response = await fetch(baseUrl + '/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'refresh_token',
      }),
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' })
  })
  const museCallback = 'https://agent.meta.ai/api/hatch/oauth/callback'
  function registerMuse(overrides: Record<string, unknown> = {}) {
    return fetch(baseUrl + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Muse',
        redirect_uris: [museCallback],
        grant_types: ['authorization_code', 'refresh_token'],
        ...overrides,
      }),
    })
  }
  it('limits DCR to the exact Muse callback and name', async () => {
    for (const invalid of [
      { client_name: 'other' },
      { redirect_uris: [redirectUri] },
      { redirect_uris: [museCallback, redirectUri] },
      { redirect_uris: [museCallback + '?extra'] },
      { token_endpoint_auth_method: 'client_secret_basic' },
      { grant_types: ['client_credentials'] },
    ]) {
      expect((await registerMuse(invalid)).status).toBe(400)
    }
  })
  it('rejects legacy IDs and secrets for CIMD', async () => {
    for (const params of [
      new URLSearchParams({ client_id: 'test-client' }),
      new URLSearchParams({ client_id: clientId, client_secret: 'secret' }),
    ]) {
      params.set('grant_type', 'refresh_token')
      const response = await fetch(baseUrl + '/token', {
        method: 'POST',
        body: params,
      })
      expect(response.status).toBe(401)
    }
  })
  it('uses CIMD for authorization, exchange and refresh', async () => {
    await completeFlow(clientId, redirectUri)
  })
  it.each(['none', 'client_secret_post'])(
    'registers Muse with %s and completes PKCE and refresh',
    async (method) => {
      const registered = await registerMuse({
        token_endpoint_auth_method: method,
      })
      expect(registered.status).toBe(201)
      const { client_id, client_secret } = (await registered.json()) as {
        client_id: string
        client_secret?: string
      }
      expect(Boolean(client_secret)).toBe(method === 'client_secret_post')
      for (const params of [
        { client_id, client_secret: 'wrong' },
        { client_id: client_id + 'x', client_secret: client_secret ?? 'wrong' },
      ]) {
        const response = await fetch(baseUrl + '/token', {
          method: 'POST',
          body: new URLSearchParams({ ...params, grant_type: 'refresh_token' }),
        })
        expect(response.status).toBe(401)
      }
      const wrong = new URLSearchParams({
        client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
      })
      expect(
        (await fetch(baseUrl + '/authorize?' + wrong, { redirect: 'manual' }))
          .status,
      ).toBe(400)
      await completeFlow(client_id, museCallback, client_secret)
    },
  )
  async function completeFlow(
    client_id: string,
    redirectUri: string,
    secret?: string,
  ) {
    const credentials: Record<string, string> = secret
      ? { client_secret: secret }
      : {}
    const verifier = 'a'.repeat(43)
    const query = new URLSearchParams({
      client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'cosense:read offline_access',
      code_challenge: computeS256Challenge(verifier),
      code_challenge_method: 'S256',
    })
    const invalid = new URLSearchParams(query)
    invalid.set('scope', 'invalid')
    const error = await fetch(`${baseUrl}/authorize?${invalid}`, {
      redirect: 'manual',
    })
    expect(
      new URL(error.headers.get('location')!).searchParams.get('iss'),
    ).toBe(baseUrl)
    const start = await fetch(`${baseUrl}/authorize?${query}`)
    expect(start.status).toBe(200)
    const html = await start.text()
    const consent = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: extractCsrfCookie(start.headers.get('set-cookie')),
      },
      body: new URLSearchParams({
        request_token: extractHiddenInput(html, 'request_token'),
        csrf_token: extractHiddenInput(html, 'csrf_token'),
        pat: VALID_PAT,
      }),
    })
    expect(consent.status).toBe(302)
    expect(
      new URL(consent.headers.get('location')!).searchParams.get('iss'),
    ).toBe(baseUrl)
    const code = new URL(consent.headers.get('location')!).searchParams.get(
      'code',
    )!
    const token = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        ...credentials,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    })
    expect(token.status).toBe(200)
    const tokens = (await token.json()) as { refresh_token: string }
    const refresh = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id,
        ...credentials,
        refresh_token: tokens.refresh_token,
      }),
    })
    expect(refresh.status).toBe(200)
  }

  async function startAuthorize(
    scope: string,
    state: string,
    codeChallenge: string,
  ) {
    const url = new URL(`${baseUrl}/authorize`)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('scope', scope)
    url.searchParams.set('state', state)

    const res = await fetch(url, { redirect: 'manual' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://client.example.com",
    )
    const html = await res.text()
    return {
      requestToken: extractHiddenInput(html, 'request_token'),
      csrfToken: extractHiddenInput(html, 'csrf_token'),
      cookie: extractCsrfCookie(res.headers.get('set-cookie')),
    }
  }

  it('rejects an invalid PAT during the authorize step (re-renders the form, no code issued)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { requestToken, csrfToken, cookie } = await startAuthorize(
      'cosense:read',
      'state-1',
      'irrelevant',
    )

    const res = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams({
        request_token: requestToken,
        csrf_token: csrfToken,
        pat: INVALID_PAT,
      }),
    })

    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('認証に失敗しました')
    const cliLog = logSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find(
        (event) =>
          event['event'] === 'cli_command' &&
          event['toolName'] === 'oauth_authorize',
      )
    expect(cliLog).toMatchObject({
      commandName: 'whoami',
      exitCode: 1,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      failureKind: 'upstream_http_error',
      upstreamHttpStatus: 401,
    })
    expect(cliLog?.['requestId']).toEqual(expect.any(String))
    logSpy.mockRestore()
  })

  async function completeAuthorizationCodeFlow(
    scope: string,
    codeVerifier: string,
  ) {
    const codeChallenge = computeS256Challenge(codeVerifier)
    const { requestToken, csrfToken, cookie } = await startAuthorize(
      scope,
      'state-ok',
      codeChallenge,
    )

    const res = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams({
        request_token: requestToken,
        csrf_token: csrfToken,
        pat: VALID_PAT,
      }),
    })

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.searchParams.get('state')).toBe('state-ok')
    const code = location.searchParams.get('code')
    expect(code).toBeTruthy()
    return code!
  }

  it('exchanges an authorization code for an access token (PKCE match)', async () => {
    const codeVerifier = 'a'.repeat(64)
    const code = await completeAuthorizationCodeFlow(
      'cosense:read cosense:write',
      codeVerifier,
    )

    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }),
    })
    expect(tokenRes.status).toBe(200)
    const body = (await tokenRes.json()) as {
      access_token: string
      token_type: string
      scope: string
    }
    expect(body.token_type).toBe('Bearer')
    expect(body.scope).toBe('cosense:read cosense:write')
    expect(body.access_token).toBeTruthy()
  })

  it('rejects a token exchange with a mismatched PKCE verifier', async () => {
    const code = await completeAuthorizationCodeFlow(
      'cosense:read',
      'b'.repeat(64),
    )

    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: 'wrong-verifier',
      }),
    })
    expect(tokenRes.status).toBe(400)
    const body = (await tokenRes.json()) as { error: string }
    expect(body.error).toBe('invalid_grant')
  })

  it('issues a refresh token only when offline_access was requested, and refresh grant works', async () => {
    const codeVerifier = 'c'.repeat(64)
    const code = await completeAuthorizationCodeFlow(
      'cosense:read offline_access',
      codeVerifier,
    )

    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }),
    })
    const body = (await tokenRes.json()) as { refresh_token?: string }
    expect(body.refresh_token).toBeTruthy()

    const refreshRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: body.refresh_token!,
        client_id: clientId,
      }),
    })
    expect(refreshRes.status).toBe(200)
    const refreshBody = (await refreshRes.json()) as { access_token: string }
    expect(refreshBody.access_token).toBeTruthy()
  })

  async function getAccessToken(scope: string): Promise<string> {
    const codeVerifier = `verifier-${Math.random()}`
    const code = await completeAuthorizationCodeFlow(scope, codeVerifier)
    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }),
    })
    const body = (await tokenRes.json()) as { access_token: string }
    return body.access_token
  }

  async function callMcp(
    accessToken: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: any; requestId: string | null }> {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${accessToken}`,
        ...headers,
      },
      body: JSON.stringify(body),
    })
    const json = res.status === 204 ? undefined : await res.json()
    return {
      status: res.status,
      json,
      requestId: res.headers.get('x-request-id'),
    }
  }

  async function callModernMcp(
    token: string,
    method: string,
    params: {
      uri?: string
      name?: string
      arguments?: Record<string, string>
    } = {},
  ) {
    const version = '2026-07-28'
    return callMcp(
      token,
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': {
              name: 'test',
              version: '1',
            },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          ...params,
        },
      },
      {
        'MCP-Protocol-Version': version,
        'Mcp-Method': method,
        ...(method === 'resources/read' ? { 'Mcp-Name': params.uri! } : {}),
        ...(method === 'tools/call' ? { 'Mcp-Name': params.name! } : {}),
      },
    )
  }

  it.each(['modern', 'legacy'])(
    'logs only served document names over %s MCP',
    async (era) => {
      const token = await getAccessToken('cosense:read')
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const resource = (uri: string) => ({
        method: 'resources/read',
        params: { uri },
      })
      const tool = (name: string, args: Record<string, string>) => ({
        method: 'tools/call',
        params: { name, arguments: args },
      })
      const cases = [
        [resource('skill://cosense/read-page.md'), 'read-page.md'],
        [resource('cosense://guide/edit-page.md'), 'edit-page.md'],
        [tool('guide', { topic: 'mcp.md' }), 'mcp.md'],
        [resource('skill://cosense/read-page.md?private-marker'), undefined],
        [tool('guide', { topic: 'private-marker' }), undefined],
        [resource('cosense://help/browsePage'), undefined],
        [tool('help', { command: 'browsePage' }), undefined],
        [{ method: 'skills/list' }, undefined],
      ] as const
      try {
        const calls = await Promise.all(
          cases.map(async ([body, expected], index) => {
            const res =
              era === 'modern'
                ? await callModernMcp(
                    token,
                    body.method,
                    'params' in body ? body.params : {},
                  )
                : await callMcp(token, {
                    jsonrpc: '2.0',
                    id: index + 1,
                    ...body,
                  })
            return { id: res.requestId, expected }
          }),
        )
        const events = log.mock.calls.map(([line]) => JSON.parse(String(line)))
        for (const { id, expected } of calls) {
          const event = events.find(
            (e) => e.event === 'http_request' && e.requestId === id,
          )
          expect(event).toBeDefined()
          expect(event.skillDocument).toBe(expected)
        }
        expect(JSON.stringify(events)).not.toContain('private-marker')
      } finally {
        log.mockRestore()
      }
    },
  )

  it('discovers and reads the Cosense skill over MCP 2026-07-28', async () => {
    const token = await getAccessToken('cosense:read')
    async function rpc(
      method: string,
      params?: Parameters<typeof callModernMcp>[2],
    ) {
      const response = await callModernMcp(token, method, params)
      expect(response.json.error).toBeUndefined()
      return response.json.result
    }
    expect(
      (await rpc('server/discover')).capabilities.extensions,
    ).toHaveProperty(['io.modelcontextprotocol/skills'])
    const page = await rpc('tools/call', {
      name: 'browsePage',
      arguments: {
        pageUrl: 'https://scrapbox.io/shokai/foo/bar',
      },
    })
    expect(page.structuredContent.text).toContain('Test Page')
    const denied = await rpc('tools/call', {
      name: 'submitEdit',
      arguments: {
        projectUrl: 'https://scrapbox.io/shokai',
        previewId: 'preview-1',
      },
    })
    expect(denied.content[0].text).toContain('forbidden')
    const { skills } = await rpc('skills/list')
    expect(skills).toHaveLength(1)
    const [skill] = skills
    expect(skill.frontmatter.name).toBe('cosense')
    expect(skill.frontmatter.description).toContain('ページを読む')
    expect(skill.frontmatter.description).toContain('関連ページ')
    expect(skill.uri).toBe('skill://cosense/SKILL.md')
    expect((await rpc('skills/get', { uri: skill.uri })).skill).toEqual(skill)
    expect(
      skill.resources.map((file: { uri: string }) => file.uri).sort(),
    ).toEqual(
      Object.keys(SKILL_FILES)
        .map((name) => `skill://cosense/${name}`)
        .sort(),
    )
    for (const file of skill.resources) {
      const { contents } = await rpc('resources/read', { uri: file.uri })
      const text = contents[0].text
      expect(Buffer.byteLength(text)).toBe(file.size)
      expect('sha256:' + createHash('sha256').update(text).digest('hex')).toBe(
        file.digest,
      )
      if (file.uri === skill.uri) expect(text).toMatch(/^---\r?\n/)
    }
  })

  it('lists and calls tools over Streamable HTTP with a valid access token', async () => {
    const accessToken = await getAccessToken('cosense:read')

    const init = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })
    expect(init.status).toBe(200)
    // serverInfo.versionはMCPスキーマ上必須。package.jsonのversion欠落で
    // undefinedになっていても200は返るため、値まで確かめる。
    expect(init.json.result.serverInfo).toMatchObject({
      name: 'cosense-cli-mcp',
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
    })

    const list = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })
    expect(list.status).toBe(200)
    const expectedToolSchemas: Record<
      string,
      { properties: string[]; required: string[] }
    > = {
      guide: { properties: ['topic'], required: ['topic'] },
      help: { properties: ['command'], required: ['command'] },
      whoami: { properties: ['origin'], required: ['origin'] },
      listProjects: { properties: ['origin'], required: ['origin'] },
      browsePage: { properties: ['pageUrl'], required: ['pageUrl'] },
      browsePageChanges: {
        properties: ['projectUrl', 'pageId', 'since', 'before', 'all'],
        required: ['projectUrl', 'pageId'],
      },
      browseRelatedPages: {
        properties: ['pageUrl'],
        required: ['pageUrl'],
      },
      readPage: { properties: ['pageUrl'], required: ['pageUrl'] },
      listPageSnapshots: {
        properties: ['projectUrl', 'pageId'],
        required: ['projectUrl', 'pageId'],
      },
      readPageSnapshot: {
        properties: ['projectUrl', 'pageId', 'snapshotId'],
        required: ['projectUrl', 'pageId', 'snapshotId'],
      },
      readFileInfo: {
        properties: ['fileUrl', 'project'],
        required: ['fileUrl'],
      },
      downloadFile: {
        properties: ['fileUrl', 'project', 'thumbnail'],
        required: ['fileUrl'],
      },
      uploadFile: {
        properties: ['projectUrl', 'fileName', 'data', 'contentType'],
        required: ['projectUrl', 'fileName', 'data'],
      },
      deleteFile: {
        properties: ['fileUrl', 'project'],
        required: ['fileUrl'],
      },
      readProjectMembers: {
        properties: ['projectUrl'],
        required: ['projectUrl'],
      },
      listPages: {
        properties: ['projectUrl', 'sort', 'limit', 'skip', 'filter'],
        required: ['projectUrl'],
      },
      list1hopLinks: { properties: ['pageUrl'], required: ['pageUrl'] },
      list2hopLinks: { properties: ['pageUrl'], required: ['pageUrl'] },
      searchVector: {
        properties: ['projectUrl', 'query'],
        required: ['projectUrl', 'query'],
      },
      searchFullText: {
        properties: ['projectUrl', 'query', 'or', 'sort'],
        required: ['projectUrl', 'query'],
      },
      search1hopLinks: {
        properties: ['pageUrl', 'query', 'or'],
        required: ['pageUrl', 'query'],
      },
      search2hopLinks: {
        properties: ['pageUrl', 'query', 'or'],
        required: ['pageUrl', 'query'],
      },
      previewEdit: {
        properties: ['mode', 'projectUrl', 'pageId', 'ops', 'body'],
        required: ['mode', 'projectUrl'],
      },
      previewDelete: {
        properties: ['projectUrl', 'pageId'],
        required: ['projectUrl', 'pageId'],
      },
      submitEdit: {
        properties: ['projectUrl', 'previewId'],
        required: ['projectUrl', 'previewId'],
      },
      replaceLinks: {
        properties: ['projectUrl', 'oldTitle', 'newTitle'],
        required: ['projectUrl', 'oldTitle', 'newTitle'],
      },
    }
    const tools = list.json.result.tools as Array<{
      name: string
      inputSchema: {
        type?: string
        properties?: Record<string, unknown>
        required?: string[]
      }
      outputSchema?: {
        type?: string
        properties?: Record<string, unknown>
        required?: string[]
      }
    }>
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(expectedToolSchemas).sort(),
    )
    for (const tool of tools) {
      const expected = expectedToolSchemas[tool.name]
      if (expected === undefined) {
        throw new Error(`unexpected tool: ${tool.name}`)
      }
      expect(tool.inputSchema.type, tool.name).toBe('object')
      expect(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
        tool.name,
      ).toEqual(expected.properties.slice().sort())
      expect((tool.inputSchema.required ?? []).sort(), tool.name).toEqual(
        expected.required.slice().sort(),
      )
      expect(tool.outputSchema, tool.name).toMatchObject({
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      })
    }

    expect(tools.find((tool) => tool.name === 'browsePage')).toMatchObject({
      description: expect.stringContaining(
        '先に guide({ topic: "read-page.md" })',
      ),
    })
    const previewEditTool = tools.find((tool) => tool.name === 'previewEdit')
    expect(previewEditTool?.inputSchema.properties?.['mode']).toMatchObject({
      type: 'string',
      enum: ['update', 'create'],
    })
    expect(previewEditTool?.inputSchema.properties?.['ops']).toMatchObject({
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          items: { anyOf: expect.any(Array) },
        },
      },
      required: ['ops'],
    })

    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'browsePage',
        arguments: { pageUrl: 'https://scrapbox.io/shokai/foo/bar' },
      },
    })
    expect(call.status).toBe(200)
    expect(call.json.result.isError).toBeFalsy()
    expect(call.json.result.content[0].text).toContain('Test Page')
    expect(call.json.result.structuredContent.text).toContain('Test Page')
  })

  it('returns a downloaded image as an image content block and cleans up the temp file', async () => {
    const accessToken = await getAccessToken('cosense:read')

    await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })

    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'downloadFile',
        arguments: {
          fileUrl: 'https://scrapbox.io/files/5f151efbacbb17001a58f120.png',
        },
      },
    })
    expect(call.status).toBe(200)
    expect(call.json.result.isError).toBeFalsy()

    const [summary, image] = call.json.result.content
    expect(summary.type).toBe('text')
    expect(summary.text).toContain('image/png')
    expect(call.json.result.structuredContent.text).toBe(summary.text)
    // サーバー側の一時ファイルのパスはクライアントに渡さない
    expect(summary.text).not.toContain('cosense-mcp-')
    expect(summary.text).toContain('download warning: [REDACTED] [REDACTED]')
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(Buffer.from(image.data, 'base64').subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    )

    const outputPath = downloadOutputPaths.at(-1)
    expect(outputPath).toBeDefined()
    expect(existsSync(outputPath as string)).toBe(false)
    expect(existsSync(dirname(outputPath as string))).toBe(false)
  })

  it('preserves partial-result warnings from a successful CLI command', async () => {
    const accessToken = await getAccessToken('cosense:read')
    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'browseRelatedPages',
        arguments: { pageUrl: 'https://scrapbox.io/shokai/foo/bar' },
      },
    })
    expect(call.json.result.isError).toBeFalsy()
    const text = call.json.result.content[0].text
    expect(text).toContain('# Related Pages')
    expect(text).toContain('文芸的データベースを出力できません [REDACTED]')
    expect(text).not.toContain(VALID_PAT)
    expect(call.json.result.structuredContent.text).toBe(text)
  })

  it('writes upload input to a temporary file and cleans it up', async () => {
    const accessToken = await getAccessToken('cosense:write')
    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'uploadFile',
        arguments: {
          projectUrl: 'https://scrapbox.io/shokai',
          fileName: 'hello.txt',
          data: Buffer.from('hello').toString('base64'),
          contentType: 'text/plain',
        },
      },
    })

    expect(call.status).toBe(200)
    expect(call.json.result.isError).toBeFalsy()
    expect(call.json.result.content[0].text).toContain('embedUrl')
    expect(uploadedBodies.at(-1)?.toString()).toBe('hello')
    const inputPath = uploadInputPaths.at(-1)
    expect(inputPath).toBeDefined()
    expect(existsSync(inputPath as string)).toBe(false)
    expect(existsSync(dirname(inputPath as string))).toBe(false)
  })

  it.each(['modern', 'legacy'])(
    'accepts a large upload only for uploadFile over %s MCP',
    async (era) => {
      const token = await getAccessToken('cosense:write')
      const bytes = Buffer.alloc(8 * 1024 * 1024, 0xa5)
      const args = {
        projectUrl: 'https://scrapbox.io/shokai',
        fileName: 'screenshot.png',
        data: bytes.toString('base64'),
      }
      const call = (name: string) => {
        const params = { name, arguments: args }
        return era === 'modern'
          ? callModernMcp(token, 'tools/call', params)
          : callMcp(token, {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params,
            })
      }
      const accepted = await call('uploadFile')
      expect(accepted.status).toBe(200)
      expect(accepted.json.result.isError).toBeFalsy()
      expect(uploadedBodies.at(-1)?.equals(bytes)).toBe(true)
      expect((await call('previewEdit')).status).toBe(413)
      args.data = Buffer.alloc(bytes.length + 1).toString('base64')
      expect((await call('uploadFile')).json.result.isError).toBe(true)
    },
  )

  it('reserves the extra request capacity for file data and write-scoped callers', async () => {
    const write = await getAccessToken('cosense:write')
    const read = await getAccessToken('cosense:read')
    const args = {
      data: 'A'.repeat(1024 * 1024),
      fileName: 'x',
      projectUrl: 'https://scrapbox.io/shokai',
    }
    const upload = (token: string) =>
      callModernMcp(token, 'tools/call', {
        name: 'uploadFile',
        arguments: args,
      })
    expect((await upload(read)).status).toBe(413)
    args.fileName = args.data
    expect((await upload(write)).status).toBe(413)
    args.data = 'A'.repeat(12 * 1024 * 1024)
    expect((await upload(write)).status).toBe(413)
  })

  it('rejects tools/call for a write tool when only cosense:read was granted', async () => {
    const accessToken = await getAccessToken('cosense:read')

    await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })

    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'submitEdit',
        arguments: {
          projectUrl: 'https://scrapbox.io/shokai',
          previewId: 'preview-1',
        },
      },
    })
    expect(call.status).toBe(200)
    expect(call.json.result.isError).toBe(true)
    expect(call.json.result.content[0].text).toContain('forbidden')
  })

  it('serves concise guidance as initialize instructions', async () => {
    const accessToken = await getAccessToken('cosense:read')

    const init = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })
    expect(init.status).toBe(200)
    expect(init.json.result.instructions).toContain('skill://cosense/SKILL.md')
    expect(init.json.result.instructions).toContain(
      'guide({ topic: "SKILL.md" })',
    )
    expect(init.json.result.instructions.length).toBeLessThan(500)
    expect(init.json.result.instructions).not.toContain('Cosense Skill 手順書')
  })

  /**
   * スキルとhelpはCLIを起動せず生成済みテキストを返すので、scopeもPATも要らない。
   * 認証情報が壊れている時に login.md を読めないと、復旧の導線が無くなる。
   */
  it('serves guide and help without a cosense:write scope', async () => {
    const accessToken = await getAccessToken('cosense:read')

    await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })

    const list = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })
    const toolNames = list.json.result.tools.map(
      (tool: { name: string }) => tool.name,
    )
    expect(toolNames).toContain('guide')
    expect(toolNames).toContain('help')

    const guide = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'guide', arguments: { topic: 'login.md' } },
    })
    expect(guide.json.result.isError).toBeFalsy()
    expect(guide.json.result.content[0].text).toContain('OAuth')
    expect(guide.json.result.structuredContent.text).toContain('OAuth')

    const help = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'help', arguments: { command: 'previewEdit' } },
    })
    expect(help.json.result.isError).toBeFalsy()
    expect(help.json.result.content[0].text).toContain('Usage:')
    expect(help.json.result.structuredContent.text).toContain('Usage:')
  })

  it('rewrites the CLI login instruction in tool errors', async () => {
    const accessToken = await getAccessToken('cosense:read')

    await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '0.0.0' },
      },
    })

    const call = await callMcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'listProjects',
        arguments: { origin: 'https://scrapbox.io' },
      },
    })
    expect(call.json.result.isError).toBe(true)
    const text = call.json.result.content[0].text as string
    expect(text).toContain('HTTP 401 Unauthorized')
    expect(text).not.toContain('Run `cosense login')
    expect(text).toContain('再認可')
  })

  it('rejects /mcp requests without a bearer token', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(401)

    // クライアントはこのヘッダを起点にdiscoveryを始めるので、無いと認可が開始されない
    const challenge = res.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
    )
    expect(challenge).toContain(
      'scope="cosense:read cosense:write offline_access"',
    )
  })

  it('rejects an expired access token', async () => {
    const expiredEnv = buildTestEnv({
      issuer: baseUrl,
      oauth: {
        ...buildTestEnv().oauth,
        ttlSeconds: { ...buildTestEnv().oauth.ttlSeconds, accessToken: -10 },
      },
    })
    // 期限切れtokenは別portのappで発行し、同じissuer/鍵を共有する本番serverへ投げる
    const { issueAccessToken } = await import('../oauth/jwe.js')
    const expiredToken = await issueAccessToken(expiredEnv, {
      client_id: clientId,
      scope: 'cosense:read',
      origin: 'https://scrapbox.io',
      sub: 'cosense:user123',
      cosense_user_id: 'user123',
      pat: VALID_PAT,
    })

    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${expiredToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(401)
  })
})
