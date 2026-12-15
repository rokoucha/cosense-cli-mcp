import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { ALLOWED_COMMANDS } from '../cli/executor.js'
import { CLI_VERSION, SKILL_DOCS, SKILL_REF } from '../generated/contract.js'
import {
  GUIDE_TOPIC_NAMES,
  buildInstructions,
  guideTopic,
  helpText,
} from './index.js'

const require = createRequire(import.meta.url)
const installedCliVersion = (
  require('@helpfeel/cosense-cli/package.json') as { version: string }
).version

describe('baked upstream texts', () => {
  it('tracks the installed CLI version', () => {
    expect(CLI_VERSION).toBe(installedCliVersion)
    expect(SKILL_REF).toBe(`v${installedCliVersion}`)
  })
})

describe('guide topics', () => {
  /**
   * 上流スキルは他のスキルを `[read-page.md](read-page.md)` という相対リンクで参照する。
   * topic名をそのファイル名に揃えてあるので、AIはスキルで見た名前をそのまま渡せる。
   * リンク先が引けなくなるとスキルの導線が切れるため、実際に登場するリンクを全て検証する。
   */
  it('resolves every relative link that appears in the upstream skill docs', () => {
    const linked = new Set<string>()
    for (const topic of GUIDE_TOPIC_NAMES) {
      const content = guideTopic(topic) as string
      for (const match of content.matchAll(/\]\((?!https?:)([^)]+\.md)\)/g)) {
        linked.add(match[1] as string)
      }
    }

    expect(linked.size).toBeGreaterThan(0)
    for (const name of linked) {
      expect(guideTopic(name)).toBeTypeOf('string')
    }
  })

  it('replaces the upstream login procedure with the OAuth one', () => {
    const login = guideTopic('login.md') as string
    expect(login).toContain('OAuth')
    expect(login).toContain('再認可')
    // CLIのloginを実行させる手順が残っていない事(言及はするが指示はしない)
    expect(login).not.toMatch(/cosense login --help/)
    expect(login).not.toMatch(/別のターミナル/)
  })

  it('prefixes the skill entry point with the MCP overlay', () => {
    const skill = guideTopic('SKILL.md') as string
    expect(skill).toContain('cosense-cli-mcp')
    expect(skill).toContain('help({ command })')
    expect(skill).toContain('guide({ topic:')
    expect(skill).toContain('(cosense-cli.md)')
  })

  it('serves every pinned upstream document verbatim', () => {
    const aliases: Record<string, string> = {
      'SKILL.md': 'cosense-cli.md',
      'login.md': 'cli-login.md',
      'version-mismatch.md': 'cli-version-mismatch.md',
    }
    for (const [name, text] of Object.entries(SKILL_DOCS)) {
      expect(guideTopic(aliases[name] ?? name)).toBe(text)
    }
  })

  it('keeps instructions short and points to the fallback without duplicate loading', () => {
    const instructions = buildInstructions()
    expect(instructions.length).toBeLessThan(500)
    expect(instructions).toContain('guide({ topic: "SKILL.md" })')
    expect(instructions.split('\n')[0]).toContain(
      'guide({ topic: "read-page.md" })',
    )
    expect(instructions).toContain('guide({ topic: "mcp.md" })')
    expect(instructions).not.toContain('Cosense Skill 手順書')
    expect(guideTopic('cosense-cli.md')).toContain('Cosense Skill 手順書')
  })

  it('provides MCP adaptations even when the host already loaded the skill', () => {
    const overlay = guideTopic('mcp.md') as string
    expect(overlay).toContain('CLIのインストール・更新は不要')
    expect(overlay).toContain('保存先パスは提供しない')
    expect(overlay).toContain('Gyazo画像の取得はこのサーバーの機能外')
    expect(overlay).toContain('fileName')
    expect(overlay).toContain('OAuth')
    expect(overlay).not.toContain('Cosense Skill 手順書')
  })
})

describe('help texts', () => {
  it.each(ALLOWED_COMMANDS)('has usage for "%s"', (command) => {
    const help = helpText(command)
    expect(help).toContain('Usage:')
    expect(help).toContain('guide({ topic: "SKILL.md" })')
    expect(help).not.toContain('npm install -g')
  })

  it('returns undefined for commands this server does not expose', () => {
    // loginはCLIにあるがこのサーバーは公開しない(認証はOAuthで行うため)
    expect(helpText('login')).toBeUndefined()
    expect(helpText('nonexistentCommand')).toBeUndefined()
  })
})
