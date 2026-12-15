import { z } from 'zod'
import type { Env } from '../config/env.js'
import {
  editTextSchema,
  commitIdSchema,
  filterNameSchema,
  fullTextSearchSortSchema,
  insertBeforeAnchorSchema,
  limitSchema,
  lineIdSchema,
  listPagesSortSchema,
  pageIdSchema,
  previewIdSchema,
  searchQuerySchema,
  skipSchema,
  snapshotIdSchema,
} from '../validation/limits.js'
import {
  fileUrlSchema,
  originSchema,
  pageUrlSchema,
  projectUrlSchema,
} from '../validation/url.js'
import type { AllowedCommand } from './executor.js'

export interface CliInvocation {
  command: AllowedCommand
  args: string[]
  stdin?: string
}

export interface ToolDefinition<TInput = unknown> {
  name: string
  description: string
  scope: 'cosense:read' | 'cosense:write'
  destructive: boolean
  inputSchema: z.ZodType<TInput>
  /**
   * argvを組み立てる。ファイル入出力を伴うtoolには、registerToolsが用意した
   * 一時ファイルの絶対パスが`filePath`で渡る。
   */
  build: (input: TInput, filePath?: string) => CliInvocation
  /**
   * 結果を標準出力ではなくファイルに書くtool。registerToolsが一時ファイルを用意し、
   * 実行後に中身を回収してcontentに載せ、ファイルを消す。
   */
  fileOutput?: boolean
  /** MCP入力をCLIが読める一時ファイルへ変換するtool。 */
  fileInput?: (input: TInput) => { fileName: string; bytes: Buffer }
}

/** 異種のTInputを持つToolDefinitionを1つの配列にまとめるための型消去エイリアス。 */
export type AnyToolDefinition = ToolDefinition<any>

/** 個々のtool定義ではinputSchemaからTInputを推論させ、配列化のために型を消去するヘルパー。 */
function defineTool<TInput>(
  definition: ToolDefinition<TInput>,
): AnyToolDefinition {
  return definition
}

const OP_TEXT_MAX_LENGTH = 20_000
const CREATE_BODY_MAX_LENGTH = 1_000_000

// The CLI handles --help before dispatch unless the command supports a -- separator.
function cliArgument(schema: z.ZodString) {
  return schema.refine(
    (value) => value !== '--help',
    '--help is reserved by the CLI',
  )
}

const fileNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => name !== '.' && name !== '..' && !/[\\/\0]/.test(name), {
    message: 'must be a plain file name without path separators',
  })

function base64FileSchema(maxBytes: number) {
  return z
    .string()
    .max(Math.ceil(maxBytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'must be valid base64')
    .refine((value) => value.length % 4 === 0, 'must be valid base64')
    .refine((value) => Buffer.byteLength(value, 'base64') <= maxBytes, {
      message: `decoded file must not exceed ${maxBytes} bytes`,
    })
}

function opsSchema(maxOps: number) {
  const insertOp = z
    .object({
      insertBefore: insertBeforeAnchorSchema,
      text: editTextSchema(OP_TEXT_MAX_LENGTH),
    })
    .strict()
  const replaceOp = z
    .object({
      replace: lineIdSchema,
      text: editTextSchema(OP_TEXT_MAX_LENGTH),
    })
    .strict()
  const deleteOp = z
    .object({
      delete: lineIdSchema,
    })
    .strict()

  return z.object({
    ops: z
      .array(z.union([insertOp, replaceOp, deleteOp]))
      .min(1)
      .max(maxOps),
  })
}

export function createToolDefinitions(env: Env): AnyToolDefinition[] {
  const origin = originSchema(env.allowedOrigin)
  const projectUrl = projectUrlSchema(env.allowedOrigin)
  const pageUrl = pageUrlSchema(env.allowedOrigin)
  const fileUrl = fileUrlSchema(env.allowedOrigin)

  const readOnlyTools: AnyToolDefinition[] = [
    defineTool({
      name: 'whoami',
      description: '現在の認証ユーザーの情報を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ origin }),
      build: (input) => ({ command: 'whoami', args: [input.origin] }),
    }),
    defineTool({
      name: 'listProjects',
      description: '自分が参加しているprojectの一覧を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ origin }),
      build: (input) => ({ command: 'listProjects', args: [input.origin] }),
    }),
    defineTool({
      name: 'browsePage',
      description:
        '閲覧は未読なら先に guide({ topic: "read-page.md" })。ページ本文・メタデータ・関連タイトルを取得する。',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ pageUrl }),
      build: (input) => ({ command: 'browsePage', args: [input.pageUrl] }),
    }),
    defineTool({
      name: 'browsePageChanges',
      description:
        'ページの編集履歴を自然言語で説明する。既定は最新から最大100件。beforeで以前の続き、allで保持中の全履歴、sinceで指定commitより後を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z
        .object({
          projectUrl,
          pageId: pageIdSchema,
          since: commitIdSchema.optional(),
          before: commitIdSchema.optional(),
          all: z.boolean().optional(),
        })
        .refine(
          (input) =>
            input.since === undefined ||
            (input.before === undefined && !input.all),
          { message: 'since cannot be used with before or all' },
        ),
      build: (input) => ({
        command: 'browsePageChanges',
        args: [
          input.projectUrl,
          input.pageId,
          ...(input.since ? ['--since', input.since] : []),
          ...(input.before ? ['--before', input.before] : []),
          ...(input.all ? ['--all'] : []),
        ],
      }),
    }),
    defineTool({
      name: 'browseRelatedPages',
      description:
        '1-hop・2-hop の関連タイトルを調べる。背景調査では起点本文を読んでから深掘り先を選ぶ。Infobox定義ページではTSV表も返す。',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ pageUrl }),
      build: (input) => ({
        command: 'browseRelatedPages',
        args: [input.pageUrl],
      }),
    }),
    defineTool({
      name: 'readPage',
      description:
        '編集用の行ID・生JSONを取得する。閲覧は read-page.md の手順で browsePage を使う。',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ pageUrl }),
      build: (input) => ({ command: 'readPage', args: [input.pageUrl] }),
    }),
    defineTool({
      name: 'listPageSnapshots',
      description: 'ページのsnapshot一覧(Page History)を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ projectUrl, pageId: pageIdSchema }),
      build: (input) => ({
        command: 'listPageSnapshots',
        args: [input.projectUrl, input.pageId],
      }),
    }),
    defineTool({
      name: 'readPageSnapshot',
      description: 'snapshotを指定してPage History上の過去の本文を読む',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        projectUrl,
        pageId: pageIdSchema,
        snapshotId: snapshotIdSchema,
      }),
      build: (input) => ({
        command: 'readPageSnapshot',
        args: [input.projectUrl, input.pageId, input.snapshotId],
      }),
    }),
    defineTool({
      name: 'readFileInfo',
      description: 'ファイルのメタデータと抽出済みテキストを取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ fileUrl, project: projectUrl.optional() }),
      build: (input) => ({
        command: 'readFileInfo',
        args: [
          input.fileUrl,
          ...(input.project ? ['--project', input.project] : []),
        ],
      }),
    }),
    defineTool({
      name: 'downloadFile',
      description:
        '画像ファイルの本体を取得して画像として返す。画像以外のファイル(PDF等)は本文をreadFileInfoで読む',
      scope: 'cosense:read',
      destructive: false,
      fileOutput: true,
      inputSchema: z.object({
        fileUrl,
        project: projectUrl.optional(),
        thumbnail: z
          .boolean()
          .optional()
          .describe(
            'JPEG/PNGの縮小版を要求する(既定: true)。縮小版が未生成の時や原本が必要な時はfalseにする。サイズ上限を超えると画像を返せない',
          ),
      }),
      build: (input, outputPath) => {
        if (outputPath === undefined) {
          throw new Error('downloadFile requires an output path')
        }
        return {
          command: 'downloadFile',
          args: [
            input.fileUrl,
            outputPath,
            ...(input.thumbnail === false ? [] : ['--thumbnail']),
            ...(input.project ? ['--project', input.project] : []),
          ],
        }
      },
    }),
    defineTool({
      name: 'readProjectMembers',
      description: 'プロジェクトのメンバー一覧を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ projectUrl }),
      build: (input) => ({
        command: 'readProjectMembers',
        args: [input.projectUrl],
      }),
    }),
    defineTool({
      name: 'listPages',
      description: 'プロジェクトのページ一覧を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        projectUrl,
        sort: listPagesSortSchema.optional(),
        limit: limitSchema(env.limits.listPagesMaxLimit).optional(),
        skip: skipSchema.optional(),
        filter: cliArgument(filterNameSchema).optional(),
      }),
      build: (input) => ({
        command: 'listPages',
        args: [
          input.projectUrl,
          ...(input.sort ? ['--sort', input.sort] : []),
          ...(input.limit !== undefined
            ? ['--limit', String(input.limit)]
            : []),
          ...(input.skip !== undefined ? ['--skip', String(input.skip)] : []),
          ...(input.filter ? ['--filter', input.filter] : []),
        ],
      }),
    }),
    defineTool({
      name: 'list1hopLinks',
      description: '1-hop近傍を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ pageUrl }),
      build: (input) => ({ command: 'list1hopLinks', args: [input.pageUrl] }),
    }),
    defineTool({
      name: 'list2hopLinks',
      description: '2-hop近傍を取得する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({ pageUrl }),
      build: (input) => ({ command: 'list2hopLinks', args: [input.pageUrl] }),
    }),
    defineTool({
      name: 'searchVector',
      description:
        'ベクトル検索でページを探す（タイトル+本文中リンク記法のみ対象）',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        projectUrl,
        query: cliArgument(searchQuerySchema),
      }),
      build: (input) => ({
        command: 'searchVector',
        args: [input.projectUrl, input.query],
      }),
    }),
    defineTool({
      name: 'searchFullText',
      description: '本文全文を対象に検索する',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        projectUrl,
        query: searchQuerySchema,
        or: z.boolean().optional(),
        sort: fullTextSearchSortSchema.optional(),
      }),
      build: (input) => ({
        command: 'searchFullText',
        args: [
          input.projectUrl,
          ...(input.or ? ['--or'] : []),
          ...(input.sort ? ['--sort', input.sort] : []),
          '--',
          input.query,
        ],
      }),
    }),
    defineTool({
      name: 'search1hopLinks',
      description: '1-hop近傍を全文検索でフィルタする',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        pageUrl,
        query: searchQuerySchema,
        or: z.boolean().optional(),
      }),
      build: (input) => ({
        command: 'search1hopLinks',
        args: [input.pageUrl, ...(input.or ? ['--or'] : []), '--', input.query],
      }),
    }),
    defineTool({
      name: 'search2hopLinks',
      description: '2-hop近傍を全文検索でフィルタする',
      scope: 'cosense:read',
      destructive: false,
      inputSchema: z.object({
        pageUrl,
        query: searchQuerySchema,
        or: z.boolean().optional(),
      }),
      build: (input) => ({
        command: 'search2hopLinks',
        args: [input.pageUrl, ...(input.or ? ['--or'] : []), '--', input.query],
      }),
    }),
  ]

  // MCP SDKはtools/listでトップレベルのZod objectだけをJSON Schema化する。
  // discriminatedUnionを直接渡すと空objectとして公開されるため、fieldはobjectで
  // 宣言し、modeごとの必須条件をsuperRefineで検証する。
  const previewEditOpsSchema = opsSchema(env.limits.maxPreviewEditOps)
  const previewEditInputSchema = z
    .object({
      mode: z
        .enum(['update', 'create'])
        .describe('update: 既存ページ編集、create: 新規ページ作成'),
      projectUrl,
      pageId: pageIdSchema
        .optional()
        .describe('updateモードで必須。readPageで取得したページID'),
      ops: previewEditOpsSchema
        .optional()
        .describe('updateモードで必須。既存ページへ適用する編集操作'),
      body: z
        .string()
        .min(1)
        .max(CREATE_BODY_MAX_LENGTH)
        .optional()
        .describe('createモードで必須。1行目をページタイトルとする本文'),
    })
    .superRefine((input, ctx) => {
      if (input.mode === 'update') {
        if (input.pageId === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['pageId'],
            message: 'pageId is required in update mode',
          })
        }
        if (input.ops === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['ops'],
            message: 'ops is required in update mode',
          })
        }
      } else if (input.body === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['body'],
          message: 'body is required in create mode',
        })
      }
    })
  type PreviewEditInput = z.infer<typeof previewEditInputSchema>

  const previewEdit = defineTool<PreviewEditInput>({
    name: 'previewEdit',
    description:
      'ページ編集opsをdry-runしてpreviewIdを取得する(既存ページ編集/新規ページ作成)',
    scope: 'cosense:write',
    destructive: false,
    inputSchema: previewEditInputSchema,
    build: (input) => {
      if (input.mode === 'update') {
        return {
          command: 'previewEdit',
          args: [input.projectUrl, input.pageId!],
          stdin: JSON.stringify({ ops: input.ops!.ops }),
        }
      }
      return {
        command: 'previewEdit',
        args: ['--new', input.projectUrl],
        stdin: input.body,
      }
    },
  })

  const uploadFileInputSchema = z.object({
    projectUrl,
    fileName: fileNameSchema.describe('元のファイル名（パスではなく名前のみ）'),
    data: base64FileSchema(env.limits.maxUploadBytes).describe(
      `ファイル本体のBase64表現（最大${env.limits.maxUploadBytes} bytes）`,
    ),
    contentType: z
      .string()
      .min(1)
      .max(255)
      .refine((value) => !value.startsWith('-'), 'must not start with -')
      .refine((value) => !/[\r\n]/.test(value), 'must not contain CR/LF')
      .optional(),
  })
  type UploadFileInput = z.infer<typeof uploadFileInputSchema>

  const uploadFile = defineTool<UploadFileInput>({
    name: 'uploadFile',
    description: 'ファイルをprojectにアップロードして埋め込みURLを取得する',
    scope: 'cosense:write',
    destructive: false,
    inputSchema: uploadFileInputSchema,
    fileInput: (input) => ({
      fileName: input.fileName,
      bytes: Buffer.from(input.data, 'base64'),
    }),
    build: (input, filePath) => {
      if (filePath === undefined) {
        throw new Error('uploadFile requires an input path')
      }
      return {
        command: 'uploadFile',
        args: [
          input.projectUrl,
          filePath,
          ...(input.contentType ? ['--content-type', input.contentType] : []),
        ],
      }
    },
  })

  const deleteFile = defineTool({
    name: 'deleteFile',
    description: 'ファイルをprojectから削除する',
    scope: 'cosense:write',
    destructive: true,
    inputSchema: z.object({ fileUrl, project: projectUrl.optional() }),
    build: (input) => ({
      command: 'deleteFile',
      args: [
        input.fileUrl,
        ...(input.project ? ['--project', input.project] : []),
      ],
    }),
  })

  const previewDelete = defineTool({
    name: 'previewDelete',
    description: 'ページ削除をdry-runしてpreviewIdを取得する',
    scope: 'cosense:write',
    destructive: false,
    inputSchema: z.object({ projectUrl, pageId: pageIdSchema }),
    build: (input) => ({
      command: 'previewDelete',
      args: [input.projectUrl, input.pageId],
    }),
  })

  const submitEdit = defineTool({
    name: 'submitEdit',
    description:
      'previewEdit/previewDeleteで取得したpreviewIdを使ってページ編集・削除を確定する',
    scope: 'cosense:write',
    destructive: true,
    inputSchema: z.object({
      projectUrl,
      previewId: cliArgument(previewIdSchema),
    }),
    build: (input) => ({
      command: 'submitEdit',
      args: [input.projectUrl, input.previewId],
    }),
  })

  const replaceLinks = defineTool({
    name: 'replaceLinks',
    description: '旧タイトルへのリンク記法を新しいタイトルに一括置換する',
    scope: 'cosense:write',
    destructive: true,
    inputSchema: z.object({
      projectUrl,
      oldTitle: cliArgument(z.string().min(1)).describe(
        '置換前のページタイトル',
      ),
      newTitle: cliArgument(z.string().min(1)).describe(
        '置換後のページタイトル',
      ),
    }),
    build: (input) => ({
      command: 'replaceLinks',
      args: [input.projectUrl, input.oldTitle, input.newTitle],
    }),
  })

  return [
    ...readOnlyTools,
    uploadFile,
    deleteFile,
    previewEdit,
    previewDelete,
    submitEdit,
    replaceLinks,
  ]
}
