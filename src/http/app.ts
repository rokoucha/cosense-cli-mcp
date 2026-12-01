import {
  toNodeHandler,
  toWebRequest,
  NodeStreamableHTTPServerTransport,
} from '@modelcontextprotocol/node'
import { createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server'
import express from 'express'
import type { Express, NextFunction, Request, Response } from 'express'
import { CliExecutor } from '../cli/executor.js'
import type { Env } from '../config/env.js'
import { createMcpServer } from '../mcp/server.js'
import {
  createBearerAuthMiddleware,
  type AuthedRequest,
} from '../oauth/context.js'
import { createOAuthRouter } from '../oauth/routes.js'
import { extractRpcLogFields, requestLoggingMiddleware } from './logging.js'

function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader(
    'Strict-Transport-Security',
    'max-age=63072000; includeSubDomains',
  )
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  next()
}

export function createApp(env: Env): Express {
  const executor = new CliExecutor(env.cli.maxConcurrency)
  const app = express()

  app.disable('x-powered-by')
  app.set('trust proxy', true)
  app.use(securityHeaders)
  app.use(requestLoggingMiddleware(env))

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' })
  })

  app.use(createOAuthRouter(env, executor))

  const bearerAuth = createBearerAuthMiddleware(env)

  const maxUploadRequestBytes =
    env.limits.maxRequestBodyBytes +
    4 * Math.ceil(env.limits.maxUploadBytes / 3)
  const modernHandler = toNodeHandler(
    createMcpHandler(() => createMcpServer(env, executor), {
      legacy: 'reject',
      maxRequestBodySize: maxUploadRequestBytes,
    }),
  )

  // 旧クライアントにも従来どおり単一の JSON レスポンスを返す。
  async function handleMcpRequest(
    req: AuthedRequest,
    res: Response,
    body?: unknown,
  ) {
    if (!(await isLegacyRequest(await toWebRequest(req, body), body))) {
      return modernHandler(req, res, body)
    }
    const server = createMcpServer(env, executor)
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    res.on('close', () => {
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  const parseBody = express.json({ limit: env.limits.maxRequestBodyBytes })
  const parseUploadBody = express.json({
    limit: maxUploadRequestBytes,
    verify: (_req, res, buffer) => {
      const response = res as Response
      response.locals.bodyBytes = buffer.length
    },
  })
  app.post(
    '/mcp',
    bearerAuth,
    (req: AuthedRequest, res, next) => {
      const parser = req.auth?.scopes.includes('cosense:write')
        ? parseUploadBody
        : parseBody
      parser(req, res, next)
    },
    async (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        if (res.locals.bodyBytes > env.limits.maxRequestBodyBytes) {
          const data = req.body?.params?.arguments?.data
          if (
            extractRpcLogFields(req.body).rpcToolName !== 'uploadFile' ||
            typeof data !== 'string' ||
            res.locals.bodyBytes - data.length > env.limits.maxRequestBodyBytes
          ) {
            res.status(413).json({ error: 'request_too_large' })
            return
          }
        }
        await handleMcpRequest(req, res, req.body)
      } catch (error) {
        next(error)
      }
    },
  )

  app.get(
    '/mcp',
    bearerAuth,
    async (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        await handleMcpRequest(req, res)
      } catch (error) {
        next(error)
      }
    },
  )

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found' })
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (
      err instanceof Error &&
      'type' in err &&
      err.type === 'entity.too.large'
    ) {
      res.status(413).json({ error: 'request_too_large' })
      return
    }
    if (
      err instanceof Error &&
      'type' in err &&
      err.type === 'entity.parse.failed'
    ) {
      res.status(400).json({ error: 'invalid_json' })
      return
    }
    console.error(
      JSON.stringify({
        event: 'unhandled_error',
        message: err instanceof Error ? err.message : String(err),
      }),
    )
    if (!res.headersSent) {
      res.status(500).json({ error: 'internal_error' })
    }
  })

  return app
}
