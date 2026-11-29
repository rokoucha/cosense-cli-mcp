import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AnyToolDefinition } from '../cli/toolDefinitions.js'
import { rewriteCliGuidance } from '../cli/cliMessage.js'
import { CliStdinTooLargeError, type CliExecutor } from '../cli/executor.js'
import type { Env } from '../config/env.js'
import { logCliCommand, logCliCommandStarted } from '../http/logging.js'
import { readImageOutput, summarizeDownloadStdout } from './imageOutput.js'

const textOutputSchema = z.object({
  text: z.string().describe('toolの実行結果'),
})

function redact(text: string, secrets: string[]): string {
  let result = text
  for (const secret of secrets) {
    if (secret.length > 0) {
      result = result.split(secret).join('[REDACTED]')
    }
  }
  return result
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

/**
 * CLIが一時ファイルに書き出した結果を、tool resultのcontentに載せる。
 *
 * 画像にできなかった場合(上限超過・画像以外)はisErrorで返す。CLI自体は成功しているが、
 * AIから見ると「取り直すか別のtoolを使う」以外に続ける道が無いため。
 */
async function fileOutputResult(
  outputPath: string,
  stdout: string,
  maxImageBytes: number,
  notes: string[],
): Promise<CallToolResult> {
  const summary = summarizeDownloadStdout(stdout)
  const image = await readImageOutput(outputPath, maxImageBytes)
  if (image.kind === 'rejected') {
    return errorResult([...summary, image.reason, ...notes].join('\n'))
  }
  const text = [
    ...summary,
    `画像を添付しました (${image.mimeType}, ${image.bytes} bytes)`,
    ...notes,
  ].join('\n')
  return {
    structuredContent: { text },
    content: [
      {
        type: 'text',
        text,
      },
      { type: 'image', data: image.base64, mimeType: image.mimeType },
    ],
  }
}

export function registerTools(
  server: McpServer,
  definitions: AnyToolDefinition[],
  executor: CliExecutor,
  env: Env,
): void {
  for (const definition of definitions) {
    server.registerTool(
      definition.name,
      {
        description: definition.description,
        inputSchema: definition.inputSchema,
        outputSchema: textOutputSchema,
        annotations: {
          readOnlyHint: definition.scope === 'cosense:read',
          destructiveHint: definition.destructive,
        },
      },
      async (args, extra): Promise<CallToolResult> => {
        const authInfo = extra.http?.authInfo
        if (!authInfo) {
          return errorResult('unauthorized: missing access token')
        }
        if (!authInfo.scopes.includes(definition.scope)) {
          return errorResult(
            `forbidden: scope "${definition.scope}" is required`,
          )
        }
        const pat = authInfo.extra?.['pat']
        if (typeof pat !== 'string' || pat.length === 0) {
          return errorResult('unauthorized: missing credential')
        }

        // 結果をファイルに書くtoolには、requestごとの使い捨てdirectoryを渡す。
        // CLIは書き出し先の親directoryを作らないので、ここで用意して必ず消す。
        const inputFile = definition.fileInput?.(args)
        const tempDir =
          definition.fileOutput || inputFile
            ? await mkdtemp(join(tmpdir(), 'cosense-mcp-'))
            : undefined
        const filePath =
          tempDir === undefined
            ? undefined
            : join(tempDir, inputFile?.fileName ?? 'download')

        try {
          if (inputFile && filePath) {
            await writeFile(filePath, inputFile.bytes)
          }
          const invocation = definition.build(args, filePath)
          const requestId = randomUUID()
          const startedAt = process.hrtime.bigint()
          logCliCommandStarted({
            event: 'cli_command_started',
            requestId,
            toolName: definition.name,
            commandName: invocation.command,
            stdinBytes:
              invocation.stdin === undefined
                ? 0
                : Buffer.byteLength(invocation.stdin, 'utf8'),
            abortRequested: extra.mcpReq.signal.aborted,
          })
          let result
          try {
            result = await executor.execute({
              command: invocation.command,
              args: invocation.args,
              ...(invocation.stdin !== undefined
                ? { stdin: invocation.stdin }
                : {}),
              pat,
              timeoutMs: env.cli.timeoutMs,
              maxStdinBytes: env.cli.maxStdinBytes,
              maxStdoutBytes: env.cli.maxStdoutBytes,
              maxStderrBytes: env.cli.maxStderrBytes,
              signal: extra.mcpReq.signal,
            })
          } catch (error) {
            if (error instanceof CliStdinTooLargeError) {
              return errorResult(
                `command "${definition.name}" was not run: ${error.message}`,
              )
            }
            throw error
          }
          const durationMs = Math.round(
            Number(process.hrtime.bigint() - startedAt) / 1_000_000,
          )
          logCliCommand({
            event: 'cli_command',
            requestId,
            toolName: definition.name,
            commandName: invocation.command,
            durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
            stdoutBytes: Buffer.byteLength(result.stdout, 'utf8'),
            stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
            abortRequested: extra.mcpReq.signal.aborted,
          })

          // 一時ファイルのパスはサーバーの内部構造でしかないので、PATと同じく伏せる。
          const secrets = filePath === undefined ? [pat] : [pat, filePath]

          if (result.exitCode !== 0 || result.timedOut) {
            const reason = result.timedOut
              ? 'timeout'
              : `exit code ${result.exitCode ?? 'unknown'}`
            return errorResult(
              `command "${definition.name}" failed (${reason})\n${rewriteCliGuidance(redact(result.stderr, secrets))}`,
            )
          }

          const notes: string[] = []
          if (result.stdoutTruncated) {
            notes.push('[stdout truncated: output exceeded size limit]')
          }
          if (result.stderr !== '') {
            notes.push(
              `[CLI warning]\n${rewriteCliGuidance(redact(result.stderr, secrets))}`,
            )
          }
          if (result.stderrTruncated) {
            notes.push('[stderr truncated: output exceeded size limit]')
          }
          if (definition.fileOutput && filePath !== undefined) {
            return await fileOutputResult(
              filePath,
              result.stdout,
              env.limits.maxImageBytes,
              notes,
            )
          }
          const text =
            notes.length > 0
              ? `${result.stdout}\n${notes.join('\n')}`
              : result.stdout

          return {
            structuredContent: { text },
            content: [{ type: 'text', text }],
          }
        } finally {
          if (tempDir !== undefined) {
            await rm(tempDir, { recursive: true, force: true })
          }
        }
      },
    )
  }
}
