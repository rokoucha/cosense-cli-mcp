import type { McpServer, CallToolResult } from '@modelcontextprotocol/server'
import {
  SkillsExtension,
  memorySkillFiles,
} from '@modelcontextprotocol/server/ext/skills'
import { z } from 'zod'
import { ALLOWED_COMMANDS } from '../cli/executor.js'
import {
  SKILL_FILES,
  GUIDE_TOPIC_NAMES,
  guideTopic,
  helpText,
} from '../guidance/index.js'

const skills = await SkillsExtension.load(
  memorySkillFiles(
    Object.fromEntries(
      Object.entries(SKILL_FILES).map(([name, content]) => [
        `cosense/${name}`,
        content,
      ]),
    ),
  ),
  { strict: true },
)

const textOutputSchema = z.object({
  text: z.string().describe('ガイドまたはhelpの本文'),
})

/**
 * スキルとhelpを配るtool/resource。
 *
 * CLIを起動せず生成済みテキストを返すだけなので、scopeもPATも要求しない
 * (/mcp自体はbearer必須なので、未認証で読めるという意味ではない)。
 * PATが失効している時でも login.md を引けるようにしておくのが狙い。
 */
export function registerGuidance(server: McpServer): void {
  skills.attach(server)
  server.registerTool(
    'guide',
    {
      description:
        'Cosenseの操作手順を読む。閲覧・背景調査は read-page.md、入口は SKILL.md。',
      inputSchema: z.object({
        topic: z.enum(GUIDE_TOPIC_NAMES),
      }),
      outputSchema: textOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    ({ topic }): CallToolResult => {
      const content = guideTopic(topic)
      if (content === undefined) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `unknown topic "${topic}". available: ${GUIDE_TOPIC_NAMES.join(', ')}`,
            },
          ],
        }
      }
      return {
        structuredContent: { text: content },
        content: [{ type: 'text', text: content }],
      }
    },
  )

  server.registerTool(
    'help',
    {
      description: '指定したtoolの引数・戻り値・HTTPエラーを調べる',
      inputSchema: z.object({
        command: z.enum(ALLOWED_COMMANDS).describe('対象のtool名'),
      }),
      outputSchema: textOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    ({ command }): CallToolResult => {
      const content = helpText(command)
      if (content === undefined) {
        return {
          isError: true,
          content: [{ type: 'text', text: `no help for "${command}"` }],
        }
      }
      return {
        structuredContent: { text: content },
        content: [{ type: 'text', text: content }],
      }
    },
  )

  for (const topic of GUIDE_TOPIC_NAMES) {
    server.registerResource(
      `guide-${topic}`,
      `cosense://guide/${topic}`,
      { description: `スキル: ${topic}`, mimeType: 'text/markdown' },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: guideTopic(topic) as string,
          },
        ],
      }),
    )
  }

  for (const command of ALLOWED_COMMANDS) {
    server.registerResource(
      `help-${command}`,
      `cosense://help/${command}`,
      {
        description: `${command} の引数・戻り値・エラー`,
        mimeType: 'text/plain',
      },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text: helpText(command) as string,
          },
        ],
      }),
    )
  }
}
