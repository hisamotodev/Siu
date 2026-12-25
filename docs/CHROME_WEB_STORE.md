# Chrome Web Store 公開手順・申請キット

このドキュメントは Siu を Chrome Web Store で公開するための準備物と申請時の入力内容をまとめたものです。
実際の Developer Console へのログイン・$5 の登録料支払い・審査提出はアカウント所有者の操作が必要です。

## 1. 公開前に用意するもの（このリポジトリに同梱済み）

| 項目 | 場所 |
| --- | --- |
| アップロード用 ZIP | `npm run package` → `dist/siu-1.0.0.zip`（`manifest.json` が ZIP 直下） |
| アイコン 128×128 | `extension/icons/icon-128.png` |
| スクリーンショット（1280×800 ×4） | `store/screenshots/` |
| プライバシーポリシー | `docs/privacy.html`（GitHub Pages: `https://hisamotodev.github.io/Siu/privacy.html`） |
| プライバシーポリシー（Markdown） | `docs/privacy.html` が正 |

## 2. 必要なアカウント設定（初回のみ）

1. [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) に Google アカウントでログイン
2. 開発者登録（$5 の一回限りの登録料）と連絡先メールアドレスの確認
3. アカウントの 2 段階認証を有効化（必須）
4. GitHub Pages を有効化（プライバシーポリシー公開用）:
   - リポジトリの Settings → Pages → Source: `Deploy from a branch` → Branch `main` / folder `/docs`
   - 反映後に `https://hisamotodev.github.io/Siu/privacy.html` が開けることを確認

## 3. ストア掲載情報（コピペ用）

- **Name**: `Siu`
- **Summary（最大 132 文字）**:
  ```
  Helium / Titanium などの Chromium ブラウザ間でブックマーク・履歴・タブ・拡張機能一覧を E2E 暗号化して同期します。
  ```
- **Category**: `Productivity`（生産性）
- **Language**: `Japanese`（日本語）
- **Detailed description**:
  ```
  Siu は、Helium / Titanium などの Chromium 系ブラウザ間で、ブックマーク・閲覧履歴・開いているタブ・インストール済み拡張機能の一覧を同期する拡張機能です。

  ■ 特徴
  ・ブックマークバー全体（フォルダ・並び順・削除）を双方向同期
  ・各端末の履歴を URL 単位で統合し、検索・期間/端末フィルタ・favicon 表示に対応
  ・他端末の開いているタブ・最近閉じたタブを確認してワンクリックで開く
  ・「タブを他端末へ送る」受信箱
  ・ポップアップのブックマーク検索、アドレスバーの「siu キーワード」検索
  ・削除したブックマークの復元（90 日以内）、日次暗号化バックアップ、Netscape HTML 入出力
  ・ブックマーク・履歴の JSON / CSV エクスポート / インポート
  ・拡張機能のインストール一覧を端末間で共有し、未導入なら Chrome Web Store を開く（任意権限）

  ■ プライバシー・セキュリティ
  ・同期データは端末上で AES-256-GCM 暗号化（PBKDF2-SHA256 600,000 回）してから、ユーザー自身の GitHub プライベートリポジトリへ保存
  ・パスフレーズは端末外に送信されず、開発者のサーバーも存在しません（解析・広告・トラッキングなし）
  ・GitHub とは OAuth Device Flow（SSO）で連携。Client ID の入力は不要
  ・パスフレーズ変更（鍵ローテーション）、リカバリーコード、自動ロック、同期しないドメイン設定に対応

  ■ 必要なこと
  ・GitHub アカウント（同期データ保存用のプライベートリポジトリを自動作成します）
  ・初回のみ GitHub でのサインインと、同期用パスフレーズの設定（生成ボタンあり）

  ■ 注意
  ・端末が chrome.bookmarks / chrome.history API を提供しない場合、仮想ブックマーク・タブ移動からの履歴記録にフォールバックします
  ・拡張機能の自動インストールはブラウザ API の制約上できません（一覧共有とストアリンクのみ）
  ```
- **Screenshots**: `store/screenshots/` の 4 枚（1280×800）をアップロード
- **Store icon**: `extension/icons/icon-128.png`
- **Additional fields**: 公式サイト URL は `https://github.com/hisamotodev/Siu`、サポート URL は GitHub Issues

## 4. プライバシー開示（Privacy practices）の入力

- **Single purpose**:
  ```
  Sync bookmarks, browsing history, open/recently closed tabs and installed-extension inventory across the user's own Chromium browsers using the user's private GitHub repository as encrypted storage.
  ```
- **Remote code**: `No, I am not using remote code`（すべて同梱コードのみ・eval なし）
- **Data usage（該当するものにチェック）**:
  - Authentication information（GitHub OAuth トークン・ログイン名・アバター URL）
  - Web history（履歴・ブックマーク・タブの URL/タイトル）
  - User activity（開いているタブ・最近閉じたタブ・インストール済み拡張機能一覧）
  - Website content（ページタイトル・URL）
- **すべてのデータについて**:
  - 収集・利用は「拡張機能の機能提供（同期）」のみ
  - 販売・第三者提供なし
  - 信用力・融資目的の利用なし
  - プライバシーポリシー URL: `https://hisamotodev.github.io/Siu/privacy.html`
- **認証情報の取り扱い**: GitHub OAuth トークンは端末の `chrome.storage.local` に保存し、GitHub API への認証のみに使用。開発者サーバーへの送信なし。

## 5. 権限の理由（審査時の入力欄）

- **bookmarks**: ネイティブブックマークの読み書き（同期機能のため）
- **history**: 閲覧履歴の取得・削除検知（履歴同期のため）
- **tabs**: 開いているタブの URL/タイトル取得、履歴API非搭載環境でのタブ移動記録、認証ページを開くため
- **favicon**: 履歴ページでの favicon 表示
- **storage / unlimitedStorage**: 設定・暗号化キャッシュ・ローカル履歴ソース・仮想ブックマークの保存（容量上限緩和のみ）
- **alarms**: 定期同期と自動ロック
- **management（任意権限）**: ユーザーが拡張機能ページで有効化した場合のみ、この端末の拡張機能一覧の取得と有効/無効の切替に使用
- **host_permissions https://api.github.com/\***: GitHub REST API でユーザー自身のプライベートリポジトリの Contents を読み書きするため
- **host_permissions https://github.com/\***: GitHub OAuth 2.0 Device Flow（`/login/device/code`, `/login/oauth/access_token`）と認証ページ用

## 6. 提出前チェックリスト

- [ ] `npm test` がすべて成功する
- [ ] `npm run package` で最新版 ZIP を作成し、`manifest.json` のバージョン（現在 `1.0.0`）を確認
- [ ] GitHub Pages で `privacy.html` が公開されている
- [ ] Developer Dashboard で「New item」→ ZIP をアップロード
- [ ] Store listing（上記掲載情報・スクリーンショット・アイコン）を入力
- [ ] Privacy practices（単一目的・権限理由・データ開示・プライバシーポリシー URL）を入力
- [ ] Distribution: `Public`（一般公開）または `Unlisted`（リンク限定）を選択
- [ ] 審査に提出（通常数日。必要なら審査チームから追加質問が来る）

## 7. リリース後の更新方法

1. `extension/manifest.json` と `package.json` のバージョンを上げる
2. 変更をコミットして `v<version>` タグを push（GitHub Actions が Release に `siu-<version>.zip` を添付）
3. Developer Dashboard の該当アイテム → 「Package」→「Upload new package」で新しい ZIP をアップロードし、審査を提出
