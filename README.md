# Siu

**Helium ブラウザ**と **Titanium ブラウザ**（Android）の **ブックマークバー・履歴・タブ** を、E2E 暗号化して同期する Chromium 拡張機能（Manifest V3）です。

- 同期データは **各ユーザー自身の GitHub プライベートリポジトリ** に保存されます（自動でプライベート作成、公開リポジトリは拒否）。
- GitHub 連携は **GitHub SSO（OAuth 2.0 Device Flow）**。Client ID の入力は不要（公開 Client ID を埋め込み済み）、クライアントシークレットも不要・非同梱です。
- ブックマーク・履歴・タブ・端末情報は、端末上で **AES-256-GCM** 暗号化してからアップロードされます。パスフレーズは端末外に一切送信されません。

> このリポジトリ（公開）には機密情報（クライアントシークレット、アクセストークン、パスフレーズ、実データ）は含まれていません。

---

## 特徴

| 機能 | 内容 |
| --- | --- |
| ブックマーク完全同期 | ブックマークバー / その他 / モバイルのツリー全体（フォルダ・並び順・削除）を双方向同期 |
| 履歴の統合同期 | 各端末の履歴を URL 単位で統合し、全端末の履歴を「同期履歴」ページで検索・閲覧可能 |
| タブ同期 | 各端末で開いているタブ（http/https）を暗号化して共有。他端末のタブをワンクリックで開く |
| E2E 暗号化 | PBKDF2-SHA256（600,000 回）で鍵導出 + AES-256-GCM。各ファイルはリポジトリ内パスに AAD で紐付け |
| GitHub SSO | ボタン 1 つで GitHub サインイン（OAuth 2.0 Device Flow）。**Client ID 入力不要**（公開 Client ID を拡張機能に埋め込み）。トークンは端末の拡張機能ストレージにのみ保存 |
| プライベートリポジトリ | 初回に自動作成（`private: true`）。既存の公開リポジトリを指定した場合は拒否 |
| 競合解決 | ブックマークは LWW + トゥームストーン + 小数オーダー、履歴は端末ごとのソース方式で安全にマージ |
| 端末フォールバック | `chrome.bookmarks` / `chrome.history` が無い環境（Titanium / Android）でも同期可能 |

---

## 対応環境

- **Helium**（デスクトップ版 Chromium ベース）— ネイティブのブックマーク API・履歴 API を利用
- **Titanium Browser for Android**（Chromium ベース、旧 Helium Browser for Android）— MV3 拡張機能に対応
- その他の Chromium 120+ ベースブラウザでも動作します

### プラットフォームごとの API 対応とフォールバック

| API | Helium デスクトップ | Titanium (Android) など API 非搭載時 |
| --- | --- | --- |
| `chrome.bookmarks` | ネイティブのブックマークツリーを双方向同期 | **拡張機能内の仮想ブックマークツリー**で同期・閲覧・編集（ブックマークページ）。ネイティブのブックマークバーには反映されません |
| `chrome.history` | ネイティブ履歴をインポートして同期 | 拡張機能が **タブの移動から閲覧履歴を記録**（インストール以降）。他端末の履歴は「同期履歴」ページで閲覧可能 |
| `chrome.tabs` | 開いているタブをスナップショット同期 | 同左 |

> 履歴について: ブラウザ標準の履歴 UI へ他端末の履歴を元のタイムスタンプで書き戻す API は存在しないため、統合履歴は拡張機能の「同期履歴」ページで表示します。ネイティブ履歴の削除（個別 / 全削除）はその端末のソースとして正しく反映されます。

---

## インストール

### 1. 拡張機能を取得

```bash
git clone https://github.com/hisamotodev/Siu.git
cd Siu
```

（または Releases / `npm run package` で生成される `dist/siu-1.0.0.zip` を使用）

### 2. Helium に読み込む

1. `helium://extensions` を開く
2. デベロッパーモードを有効にする
3. 「パッケージ化されていない拡張機能を読み込む」→ このリポジトリの `extension/` フォルダを選択

### 3. Titanium に読み込む

1. `chrome://extensions` を開く（Titanium の README 参照: 開発者モード → Load unpacked）
2. 開発者モードを有効にし、SAF ピッカーで `extension/` フォルダを選択
3. または `npm run package` で作成した ZIP を、Titanium の組み込み拡張機能（Titanium Extension for Android）のオプション画面からインストール

---

## セットアップ

同期先は**自分の GitHub アカウント**です。OAuth App の作成や Client ID の入力は不要です（拡張機能に公開 Client ID が組み込まれています）。

### 手順 1: 拡張機能の設定ページを開く

拡張機能アイコン → ポップアップ → 「設定を開く」、または `chrome-extension://<id>/src/options/options.html`。

#### ① GitHub SSO サインイン

- **「GitHub でサインイン」** を押すだけ
- 表示されるユーザーコードを GitHub の認証ページ（自動で開く／「GitHub の認証ページを開く」ボタン）で入力し、アクセスを承認
- サインイン完了を拡張機能が自動検知します（リクエストされた OAuth スコープ: `repo`）
- Client ID・Client secret・パスワードを拡張機能に入力する場面はありません

#### ② 同期リポジトリ（プライベート）

- リポジトリ名（既定: `siu-vault`）を確認して **「リポジトリを作成 / 接続」**
- 存在しなければ **プライベートリポジトリとして自動作成** されます
- 既存の公開リポジトリを指定した場合はエラーになり、使用できません

#### ③ E2E 暗号化保管庫

- リポジトリが空の場合: パスフレーズ（10 文字以上）を入力して **「保管庫を新規作成」**
- 既に保管庫がある場合: 同じパスフレーズを入力して **「ロック解除」**
- 「この端末でキーを記憶する」をオフにすると、ブラウザ終了時にロック状態へ戻ります（既定: オフ）

> **重要**: パスフレーズを忘れると同期データは復元できません。GitHub のサポートでも復号できません。

### 手順 2: 2 台目以降の端末

1. 同じ方法で拡張機能を読み込む
2. **「GitHub でサインイン」** を押してサインイン
3. 同じ **リポジトリ名** で「リポジトリを作成 / 接続」（既存リポジトリに接続されます）
4. 同じ **パスフレーズ** で保管庫をロック解除
5. 「今すぐ同期」または自動同期を待つ

### 開発者・セルフホスト向け（公開ビルドでは設定済み・通常不要）

配布される拡張機能には、プロジェクト用の GitHub OAuth App の **Client ID（公開情報）** があらかじめ埋め込まれています。そのためエンドユーザーは Client ID を入力しません。

フォークや自前ビルドで公開する場合は、次の一回だけ作業してください。

1. <https://github.com/settings/applications/new> で OAuth App を作成（**Enable Device Flow** を有効化。Client secret は不要・不使用）
2. Client ID を `extension/src/shared/build-config.js` に設定:

   ```bash
   node scripts/set-client-id.mjs <your-client-id>
   ```

   ZIP をビルドするときだけ差し込む場合は `HT_SYNC_CLIENT_ID=<your-client-id> npm run package` でも可
3. そのままコミット・配布して構いません（Client ID は秘密情報ではありません）

> **Client secret・アクセストークン・パスフレーズは絶対にコミットしないでください。**

---

## 使い方

- **ポップアップ**: 同期状態、今すぐ同期、ロック解除、他端末のタブ、最近の同期履歴
- **同期履歴ページ**: 全端末の統合履歴を検索（スペース区切り AND 検索）・閲覧・オープン
- **ブックマークページ**: ブックマークツリーの閲覧（ネイティブ環境）、または仮想ブックマークの追加・削除（Titanium などのフォールバック環境）
- **自動同期**（既定で有効）:
  - ブックマーク変更時（4 秒デバウンス）
  - タブの作成・移動・更新時（4 秒デバウンス）
  - 履歴の訪問・削除時（8〜10 秒デバウンス）
  - 定期同期（既定 5 分ごと、1〜1440 分で設定可能）
  - ブラウザ起動時
- **手動同期**: ポップアップ / 設定ページの「今すぐ同期」。履歴は設定ページの「履歴を再インポートして同期」で全件取り込み直し可能

### 権限の説明

| 権限 | 用途 |
| --- | --- |
| `bookmarks` | ネイティブブックマークの読み書き |
| `history` | ネイティブ履歴の読み取り・変更検知 |
| `tabs` | 開いているタブの取得、履歴フォールバック記録 |
| `storage`, `unlimitedStorage` | 設定・暗号化キャッシュ・仮想ブックマーク・ローカル履歴ソースの保存（`unlimitedStorage` は容量上限の緩和のみで、データへのアクセス権限は増えません） |
| `alarms` | 定期同期 |
| `host_permissions: https://api.github.com/*` | GitHub REST API（リポジトリ・Contents の読み書き） |
| `host_permissions: https://github.com/login/*` | OAuth Device Flow の 2 エンドポイント（`/login/device/code`, `/login/oauth/access_token`）のみ |

#### 最小権限方針

- コンテンツスクリプト・`<all_urls>`・`web_accessible_resources`・`identity` などは要求しません。
- `github.com` のホスト権限は `/login/*` 配下の Device Flow 用パスに限定しています。
- `bookmarks` / `history` / `tabs` は同期機能の実装上必須のため必須権限としています（これらを外すと機能自体が提供できません）。
- **OAuth スコープは `repo`** です。classic OAuth App のスコープ体系には「特定のプライベートリポジトリの Contents だけ」という細かい指定が無く、プライベートリポジトリの読み書きと作成には `repo` が最小スコープです（全リポジトリではなく「ユーザーが選んだリポジトリのみ」に絞りたい場合は GitHub App への移行が必要ですが、インストール操作が増えるため本拡張機能では採用していません）。

---

## E2E 暗号化の仕組み

```
パスフレーズ ──(PBKDF2-SHA256, 600,000 回, 16 バイトランダムソルト)──▶ 256-bit 鍵
                                       ▲ salt / iterations は vault.json に平文保存（秘密ではない）
平文 JSON ──(AES-256-GCM, 12 バイトランダム IV, AAD = "siu:v1:<repo path>")──▶ *.enc
```

- 暗号化は **service worker 内の WebCrypto** で実行され、平文が GitHub に送信されることはありません。
- 各暗号文はリポジトリ内パスを AAD として認証に含めるため、**ファイルの差し替え・移動・改ざん** を検出できます。
- `vault.json` には KDF パラメータ・ソルト・暗号化された検証トークンのみを保存（パスフレーズそのものは保存しません）。
- 導出鍵は `chrome.storage.session` に保持（ブラウザ終了で消去）。「この端末でキーを記憶する」を有効にした場合のみ、`chrome.storage.local` に鍵（Base64）を保存します。

詳細な脅威モデル・制限は [docs/SECURITY.md](docs/SECURITY.md) を参照してください。

### リポジトリ内のデータ構造

```
vault.json                      # 平文: KDF パラメータ・ソルト・暗号化検証トークン
data/bookmarks.enc              # AES-256-GCM: ブックマークツリー状態（ノード + トゥームストーン）
data/devices.enc                # AES-256-GCM: 端末レジストリ（表示名）
data/history/shard-0.enc ...    # AES-256-GCM: 履歴シャード（全 16 シャード、URL ハッシュで分割）
data/history/shard-15.enc
data/tabs/<deviceId>.enc        # AES-256-GCM: 端末ごとの開いているタブのスナップショット
```

---

## 同期アルゴリズム概要

- **ブックマーク**: ローカル ID と安定した `guid` の対応表を保持。変更ノードのみ `updatedAt` を更新し、削除は `deletedAt`（トゥームストーン、保持 90 日）。マージは `(updatedAt, updatedBy)` の LWW。兄弟順は小数 `order`（挿入は隣接値の中間、詰まったら 1024 刻みで再採番）。リモート更新はローカル API で作成・更新・移動・削除して反映。
- **履歴**: URL を FNV-1a で 16 シャードに分割。各シャード文書に `sources[deviceId]` を持ち、同期時に「その端末の現在のソース集合」で置き換え。表示用のタイトル・最終訪問時刻・訪問回数は全ソースから再計算。ローカル履歴の削除は自端末のソースだけを除去（全履歴削除時も同様）。
- **タブ**: 端末ごとに独立したファイルを上書き（変更がある場合のみ）。`chrome://` などの非 http(s)、シークレットタブは除外。他端末のタブは 30 日以内のものを表示。
- **競合**: GitHub Contents API の SHA 競合（409/422）時は再取得・再マージして最大 5 回リトライ。ETag 条件付きリクエストで API 消費を抑制。

詳細は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) を参照してください。

---

## セキュリティ上の注意

- **公開リポジトリ** には秘密情報を置かないでください。`vault.json` の KDF 情報は公開されても安全ですが、`data/*.enc` は暗号文です。同期先は必ずプライベートリポジトリにしてください（拡張機能が強制します）。
- パスフレーズは **10 文字以上**。辞書攻撃を避けるため、ランダムな長いパスフレーズを推奨します。
- パスフレーズ変更（ローテーション）は現バージョンでは未対応です。変更したい場合は新しいリポジトリで保管庫を作り直してください。
- 端末がマルウェアや悪意ある拡張機能に侵害されている場合、アンロック中の鍵やローカルデータは保護できません。
- GitHub のコミット履歴には過去の暗号文が残ります（削除したブックマークの暗号文も履歴上は残りますが、鍵を持つ者のみ復号可能です）。
- アクセストークン（`gho_...` または手動設定の PAT）は `chrome.storage.local` に保存されます。共用 PC ではサインアウトしてください。

---

## 開発

```bash
npm test          # ユニット + 統合テスト（60 テスト）
npm run icons     # extension/icons/*.png を再生成
npm run package   # dist/siu-1.0.0.zip を生成
node scripts/set-client-id.mjs <client-id>  # ビルドに埋め込む公開 Client ID を設定
```

テストには以下が含まれます:

- 暗号化プリミティブ（vault 作成/解除、AAD バインド、改ざん検出、誤パスフレーズ）
- ブックマーク差分・LWW マージ・トゥームストーン・並び順
- ブックマークストア適用（仮想ストア 2 台での収束・追加・削除・移動・未対応ルート保護）
- 履歴シャードマージ・ソース単位削除・統合ソート
- ローカル履歴ストア / ネイティブ履歴インポート / タブ追跡フォールバック
- GitHub クライアント（Device Flow、Contents API、ETag/304、競合、レート制限）
- 擬似ブラウザ 2 台 + インメモリ GitHub による **E2E 同期テスト**（暗号文に平文が漏れないこと、2 回目同期が無送信であること、削除伝播、仮想ブックマーク相互同期、誤鍵で復号不可）

### ディレクトリ構成

```
extension/                 # 拡張機能本体（このフォルダを読み込む）
  manifest.json
  icons/
  src/
    background/            # service worker と同期エンジン
      service-worker.js    # メッセージ API・イベント・アラーム・バッジ
      sync-engine.js       # 同期オーケストレーション
      github.js            # GitHub API クライアント / Device Flow
      vault.js             # vault.json の作成・参加
      bookmark-store.js    # Chrome / 仮想ブックマークストア + 適用
      merge-bookmarks.js   # 差分・マージ（純粋ロジック）
      history-store.js     # ローカル履歴ソース / ネイティブ取り込み / 追跡
      history-sync.js      # 履歴シャードのマージ（純粋ロジック）
      tabs.js              # タブスナップショット
      devices.js           # 端末レジストリ
      store.js             # chrome.storage ヘルパー
    shared/                # crypto.js, bytes.js, canonical.js, ui.js, style.css
    popup/ options/ history/ bookmarks/
scripts/                   # アイコン生成・ZIP パッケージング
tests/                     # node:test（*.test.mjs）
docs/                      # SECURITY.md, ARCHITECTURE.md
```

---

## 既知の制限

- Titanium（Android）でネイティブのブックマーク API が無い場合、ブックマークは拡張機能内の仮想ツリーとして同期され、ブラウザ標準のブックマークバーには表示されません。
- Titanium で履歴 API が無い場合、履歴はインストール以降のタブ移動からのみ記録されます。
- 他端末の履歴をネイティブ履歴 UI に書き戻すことはしません（API 制約）。
- パスフレーズ変更（鍵ローテーション）は未対応です。
- 添付ファイル・ favicon の同期は行いません。

## ライセンス

[MIT](LICENSE)
