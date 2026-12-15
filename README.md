# cosense-cli-mcp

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
OAUTH_CLIENTS_JSON=[{"id":"chatgpt","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"]}]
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
  -e OAUTH_CLIENTS_JSON='[{"id":"chatgpt","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"]}]' \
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

## 動的クライアント登録

`/.well-known/oauth-authorization-server` の `registration_endpoint` で公開する
`POST /register` にJSONを送るとクライアントを登録できます。事前登録の
`OAUTH_CLIENTS_JSON` は任意で、引き続き利用できます。

```json
{
  "client_name": "My MCP client",
  "redirect_uris": ["https://client.example.com/callback"],
  "token_endpoint_auth_method": "none",
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"]
}
```

認証方式は `none` と `client_secret_post`（省略時）に対応します。
後者では登録応答の `client_secret` を `/token` に送ります。
認可にはどちらもPKCE S256が必須です。redirect URIはHTTPS、またはローカル開発用の
HTTP loopback URLを登録し、認可時は完全一致で検証します。

登録情報は署名付きclient IDに保持するため、DBや永続ボリュームは不要です。
署名には `JWE_KEYS_REFRESH_TOKEN` から用途別に導出した鍵を使います。
全インスタンスで同じ鍵と `ISSUER` を設定してください。登録時の鍵を削除すると、
その鍵で登録したクライアントは再登録が必要です。個別の登録更新・削除には対応しません。

## MCP 経由のスキル配信

Claude / Claude Code の Skills over MCP（公開ベータ）では、OAuth 接続した `/mcp` から `cosense` スキルを検出できます。MCP 2026-07-28 の `server/discover` と `skills/list` で見つけ、必要なときに `skill://cosense/SKILL.md` と関連文書を読み込みます。[Claude の発表](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)・[Claude Code の対応条件](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)

入口の `SKILL.md` はMCP固有の読み替えを説明し、固定タグの上流手順書 `cosense-cli.md` に案内します。調査・編集・アップロードの手順は原文を配信します。認証とバージョン不一致にはMCP用手順を使い、そこからCLI版の原文も参照できます。

コネクタの登録画面に説明を入力する場合は「Cosense（旧Scrapbox）のページを検索・閲覧・編集する。」で足ります。操作手順はスキルから取得します。

2026-11-29 時点で、ChatGPT の公式資料が案内する方法はプラグインにスキルを同梱する方式です。カスタム MCP 接続でこの拡張を自動検出するという公式案内は確認できていません。MCP 接続だけでも `guide({ topic: "SKILL.md" })` から同じ本文を読めます。[OpenAI のスキル配布ガイド](https://developers.openai.com/plugins/build/skills)

本番の取得状況は `http_request` ログの `skillDocument` で確認できます。`resources/read` または `guide` で配信した文書の名前（例: `read-page.md`）を記録します。クライアントがキャッシュした文書を再利用した場合は、新しい取得ログは発生しません。
