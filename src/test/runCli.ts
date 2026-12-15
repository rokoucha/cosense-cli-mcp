import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCosenseBin } from '../cli/resolveBin.js'

/** 生成と契約テスト専用。CLI 1.23以降のhelpが実HOMEやnpmの最新版に依存しないようにする。 */
export function runCliForContract(args: string[], timeout = 10_000): string {
  using home = mkdtempDisposableSync(join(tmpdir(), 'cosense-contract-'))
  const dir = join(home.path, '.cosense')
  mkdirSync(dir)
  writeFileSync(
    join(dir, 'update-check.json'),
    JSON.stringify({ checkedAt: Date.now(), fetched: true }),
  )
  return execFileSync(resolveCosenseBin(), args, {
    encoding: 'utf8',
    env: {
      HOME: home.path,
      USERPROFILE: home.path,
      PATH: process.env.PATH ?? '',
    },
    timeout,
  })
}
