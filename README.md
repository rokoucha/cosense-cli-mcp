# cosense-cli-mcp (deprecated)

公式の [Cosense Remote MCP Server](https://cosen.se/help-jp/Cosense_Remote_MCP_Server) を使ってください。

[`@helpfeel/cosense-cli`](https://github.com/helpfeel/cosense-cli)をMCP経由で使えるようにするサーバー。

## 使い方

必要な環境変数を設定して起動すると動きます。任意のものは記載してません。

```
ISSUER=https://cosense-mcp.example.com
LOG_HASH_SECRET=<base64url 32byte>
JWE_KEYS_AUTHORIZE_REQUEST=k1:<base64url 32byte>
JWE_KEYS_AUTHORIZATION_CODE=k1:<base64url 32byte>
JWE_KEYS_ACCESS_TOKEN=k1:<base64url 32byte>
JWE_KEYS_REFRESH_TOKEN=k1:<base64url 32byte>
```

鍵生成: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`

`NODE_ENV=production`時はこれらが未設定だと起動失敗。それ以外は自動生成した使い捨て鍵で動く(開発用)。

## Docker起動例

```bash
docker run -p 3000:3000 \
  -e ISSUER=https://cosense-mcp.example.com \
  -e LOG_HASH_SECRET=... \
  -e JWE_KEYS_AUTHORIZE_REQUEST=k1:... \
  -e JWE_KEYS_AUTHORIZATION_CODE=k1:... \
  -e JWE_KEYS_ACCESS_TOKEN=k1:... \
  -e JWE_KEYS_REFRESH_TOKEN=k1:... \
  ghcr.io/rokoucha/cosense-cli-mcp:latest
```

## CLIとの対応

CLIのうち24コマンドを同名のtoolとして公開しています。`login`と、ローカルファイルへ保存する`downloadCodeBlock`・`downloadTable`はCLI専用です。

| 機能 | 対応 |
| --- | --- |
| ページ閲覧・関連ページ・検索 | 全コマンドと検索の`or`/`sort`、一覧の`sort`/`limit`/`skip`/`filter`を公開 |
| 編集履歴 | `since`/`before`/`all`に対応。既定は最新から最大100件 |
| Page History | `listPageSnapshots`/`readPageSnapshot`に対応。snapshot一覧はCLIと同じく最新100件のみ |
| 編集・新規作成・削除・リンク置換 | preview/submit、ファイル削除、`replaceLinks`に対応 |
| 出力の追加情報 | Infobox・文芸的データベース・commitId・変更行の内部リンク・Readable linkなどはCLI出力をそのまま返す。部分取得失敗の警告も返す |

MCPでの違い:

- 認証はOAuthで受け取ったPATを使用。`login`やローカル設定、Service Accountのセットアップは提供しません。
- `previewEdit`の入力はJSONからstdinに渡すため、`--input-file`は不要です。
- アップロードはファイル名とBase64を受け取ります。元ファイルの上限は既定8 MiB（`MAX_UPLOAD_BYTES`）です。他のツールのHTTP本文は従来どおり既定1 MiBです。
- ダウンロードはPNG/JPEG/GIF/WebPを画像として返します。画像以外は`readFileInfo`の抽出済みテキストを使用します。既定ではJPEG/PNGの縮小版を要求します。縮小版が未生成なら `thumbnail: false` で原本を取得できます。
- 許可origin・HTTPS・入力サイズ・実行時間・出力サイズの制限があります。`listPages.limit`は1以上、設定上限以下です。
- ビルド時に固定タグからスキルを取得し、固定版CLIのhelpを生成します。help生成と契約テストではnpmの更新確認を抑え、配信するhelpでは外部スキルの導入案内を同梱手順書への案内に置き換えます。CLIのコマンド一覧・引数・オプションとMCPの対応は契約テストで検証します。

## License

Copyright (c) 2026 Rokoucha

Released under the MIT license, see LICENSE.

## OAuth クライアント

CIMD 対応クライアントは事前登録不要です。RFC 9207 の認可応答には ISSUER と同じ値を返します。
HTTPS の標準ポートで公開されたパス付きの client_id を指定してください。クエリ、フラグメント、IP リテラル、リダイレクトには対応しません。
認可とトークン発行・更新時に毎回 JSON を取得します（5 秒、64 KiB まで）。公開クライアント（none）と PKCE S256 に対応し、callback はポートを含め完全一致で検証します。

- 未設定時は任意の公開ホストの CIMD を受け付けます。認可前にクライアントと転送先を確認してください。公開時は入口でリクエスト数、出口で内部ネットワークへの通信を制限してください。
- ChatGPT のみに限定する例は `OAUTH_CIMD_HOSTS=chatgpt.com` です。複数ホストはカンマ区切りで完全一致です。空文字は全拒否です。

### Muse の動的クライアント登録

Muse 向けに `POST /register` を提供します。`client_name` は `Muse`、`redirect_uris` は `https://agent.meta.ai/api/hatch/oauth/callback` の1件だけを完全一致で受け付けます。登録元の身元は保証できません。認可コードの送信先を固定し、PKCE S256 を必須にします。認証方式は `none` と `client_secret_post`（省略時）です。

`OAUTH_CIMD_HOSTS` を設定している場合は、`agent.meta.ai` を含めたときだけ Muse の登録と利用が可能です。ChatGPT、Claude、Muse に限定する例は `OAUTH_CIMD_HOSTS=chatgpt.com,claude.ai,agent.meta.ai` です。

登録 ID の検証には発行時の `JWE_KEYS_REFRESH_TOKEN` の鍵が必要です。旧 DCR の ID と `OAUTH_CLIENTS_JSON` は使えません。旧接続は再登録・再認可してください。発行済みのアクセストークンは期限まで有効です。

## MCP 経由のスキル配信

Claude / Claude Code の Skills over MCP（公開ベータ）では、OAuth 接続した `/mcp` から `cosense` スキルを検出できます。MCP 2026-07-28 の `server/discover` と `skills/list` で見つけ、必要なときに `skill://cosense/SKILL.md` と関連文書を読み込みます。[Claude の発表](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)・[Claude Code の対応条件](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)

入口の `SKILL.md` はMCP固有の読み替えを説明し、固定タグの上流手順書 `cosense-cli.md` に案内します。調査・編集・アップロードの手順は原文を配信します。認証とバージョン不一致にはMCP用手順を使い、そこからCLI版の原文も参照できます。

コネクタの登録画面に説明を入力する場合は「Cosense（旧Scrapbox）のページを検索・閲覧・編集する。」で足ります。操作手順はスキルから取得します。

2026-11-29 時点で、ChatGPT の公式資料が案内する方法はプラグインにスキルを同梱する方式です。カスタム MCP 接続でこの拡張を自動検出するという公式案内は確認できていません。MCP 接続だけでも `guide({ topic: "SKILL.md" })` から同じ本文を読めます。[OpenAI のスキル配布ガイド](https://developers.openai.com/plugins/build/skills)

本番の取得状況は `http_request` ログの `skillDocument` で確認できます。`resources/read` または `guide` で配信した文書の名前（例: `read-page.md`）を記録します。クライアントがキャッシュした文書を再利用した場合は、新しい取得ログは発生しません。
