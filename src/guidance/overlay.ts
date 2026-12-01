import {
  CLI_VERSION,
  SKILL_LICENSE_ID,
  SKILL_REF,
} from '../generated/contract.js'

/**
 * 上流のAgent Skillは、CLIをshellから叩く前提で書かれている。
 * このoverlayはその前提とMCPの差のうち、tool一覧とinput schemaからは
 * 読み取れないものだけを補う。コマンドごとの読み替え表は意図的に持たない
 * (上流が動いた時、古い対応表は「積極的に間違った事」を主張してしまうため)。
 */

export const PREAMBLE = `# このサーバー (cosense-cli-mcp) について

Cosense CLI v${CLI_VERSION} の [上流手順書](cosense-cli.md) と、依頼に対応する手順を読んでから操作する。同じ版を読込済みなら再取得は不要。CLIの実行・認証に関する記述は以下のMCP手順を優先する。

- CLIのインストール・更新は不要。MCPで使える操作は接続先のtool一覧で確認する。同名のtoolを使い、引数はinput schemaに従い、shellのクォート・pipe・stdin・\`--input-file\` は使わない。CLIの \`<command> --help\` は \`help({ command })\` を読む。
- 相対リンクは必要な文書だけ開く。ホストで開けない場合は \`guide({ topic: "read-page.md" })\` のようにファイル名を渡す。
- 認証はプロジェクト指定時もOAuth経由のPATを使う。認証や互換性の問題にはこのサーバーの [login.md](login.md)・[version-mismatch.md](version-mismatch.md) を使う。別途導入したスキルからは同名のtopicをguideで取得する。
- アップロードは \`fileName\` とBase64の \`data\` を渡す。JPEG/PNGのダウンロードは既定で縮小版を要求する。縮小版が未生成なら原本を要求する（ \`thumbnail: false\`）。画像は結果に含まれ、保存先パスは提供しない。ホストの画像入力で読み、必要に応じて画像対応モデルに委譲する。画像以外の抽出テキストは \`readFileInfo\` で読む。
- Gyazo画像の取得はこのサーバーの機能外。ホストで取得できない場合は未確認と伝える。
- AskUserQuestion はホストでユーザーに質問する。質問できない場合は手順書の既定値に従う。

上流スキルの著作権は Helpfeel Inc. にあり、ライセンスは ${SKILL_LICENSE_ID}。
取得元: https://github.com/helpfeel/cosense-cli (${SKILL_REF})
`

export const LOGIN_DOC = `# 認証エラーが返ってきた時

このサーバーの認証はMCPクライアント経由のOAuthで行う。CLIの \`cosense login\` に相当するtoolは
無く、AIが認証をやり直す手段は存在しない。

HTTP 401 / 403 が返ってきたら、エラー文に従って対応する:

1. 権限の無いprojectを見に行っていないか、URLを確認する
2. エラー文が権限不足を示している場合は、対象projectと操作に必要な権限をユーザーに確認して止める
3. エラー文が \`cosense login\` を案内している場合は、MCPクライアント上でこのサーバーの接続を
   再認可するようユーザーに依頼して止める

同じ操作をリトライしても解決しない。認証が解決したとユーザーから報告を受けてから、
最初に失敗した操作を再実行する。
`

export const VERSION_MISMATCH_DOC = `# toolの挙動がスキルと違う時

スキル・help・input schemaが食い違う時は、**input schemaとhelpが正**である。
スキルは上流リポジトリの特定refから固定で取り込んでいるため、先に古くなるのはスキルの側になる。

1. \`help({ command })\` を読み、引数・戻り値・HTTPエラーが手順どおりか確認する
2. スキルが参照しているコマンドがtool一覧に無いなら、このサーバーは公開していない。
   代替のtoolで目的を達成できないか検討する
3. それでも説明が付かない場合はユーザーに次を伝える
   - 発生した症状
   - CLI version: ${CLI_VERSION}
   - スキルのref: ${SKILL_REF}
`
