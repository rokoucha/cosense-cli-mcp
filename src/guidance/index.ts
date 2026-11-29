import { HELP_TEXTS, SKILL_DOCS } from '../generated/contract.js'
import { LOGIN_DOC, PREAMBLE, VERSION_MISMATCH_DOC } from './overlay.js'

function upstreamDoc(name: string): string {
  const content = SKILL_DOCS[name]
  if (content === undefined) {
    throw new Error(
      `上流スキル ${name} が生成物に含まれていません。\`pnpm run contract --force\` を実行してください。`,
    )
  }
  return content
}

// 原文の相対リンクは同じディレクトリで解決する。CLI 専用の操作だけ MCP 版を入口にする。
export const SKILL_FILES: Record<string, string> = {
  'SKILL.md': `---\nname: cosense\ndescription: Cosense（旧Scrapbox）のページを読む・調べる・編集する依頼に使う。scrapbox.io・cosen.se のURL、関連ページをたどる背景調査を含む。\n---\n\n${PREAMBLE}\n`,
  'cosense-cli.md': upstreamDoc('SKILL.md'),
  'read-page.md': upstreamDoc('read-page.md'),
  'rewrite-page.md': upstreamDoc('rewrite-page.md'),
  'term-pages.md': upstreamDoc('term-pages.md'),
  'edit-page.md': upstreamDoc('edit-page.md'),
  'upload-file.md': upstreamDoc('upload-file.md'),
  'login.md': LOGIN_DOC + '\nCLI版の原文: [cli-login.md](cli-login.md)\n',
  'version-mismatch.md':
    VERSION_MISMATCH_DOC +
    '\nCLI版の原文: [cli-version-mismatch.md](cli-version-mismatch.md)\n',
  'cli-login.md': upstreamDoc('login.md'),
  'cli-version-mismatch.md': upstreamDoc('version-mismatch.md'),
}

const GUIDE_TOPICS: Record<string, string> = {
  ...SKILL_FILES,
  'mcp.md': PREAMBLE,
}

export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS) as [
  string,
  ...string[],
]

export function guideTopic(topic: string): string | undefined {
  return GUIDE_TOPICS[topic]
}

export function helpText(command: string): string | undefined {
  return HELP_TEXTS[command]
}

export function buildInstructions(): string {
  return [
    'ページ閲覧・背景調査では最初に skill://cosense/read-page.md（または guide({ topic: "read-page.md" })）を読み、その手順で起点ページを開く。',
    '他の操作は skill://cosense/SKILL.md または guide({ topic: "SKILL.md" }) から。導入済みの同版スキルには guide({ topic: "mcp.md" }) でMCPの補足を確認する。',
    '初めて使うtoolは help で確認する。書き込み・削除はユーザーの明示指示がある時のみ。',
  ].join('\n')
}
