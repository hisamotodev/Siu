# アーキテクチャ

## 全体像

```
┌──────────────────────────── ブラウザ（Helium / Titanium） ────────────────────────────┐
│                                                                                        │
│  UI ページ (popup / options / history / bookmarks)                                     │
│      │  chrome.runtime.sendMessage({type, payload})  ← 封筒 {ok, data|error}            │
│      ▼                                                                                 │
│  Service Worker (MV3, ES modules)                                                      │
│    ├─ service-worker.js : メッセージハンドラ / イベント / アラーム / バッジ             │
│    ├─ sync-engine.js    : 同期オーケストレーション / UI 向け読み取り API                 │
│    ├─ github.js         : GitHub REST クライアント + Device Flow                        │
│    ├─ vault.js          : vault.json の作成・参加                                       │
│    ├─ bookmark-store.js : Chrome / 仮想ブックマークストア + マージ結果の適用             │
│    ├─ merge-bookmarks.js: ブックマーク差分・マージ（純粋）                               │
│    ├─ history-store.js  : ローカル履歴ソース / ネイティブ取り込み / タブ追跡             │
│    ├─ history-sync.js   : 履歴シャードマージ（純粋）                                    │
│    ├─ tabs.js           : タブスナップショット                                           │
│    ├─ devices.js        : 端末レジストリ                                                 │
│    └─ store.js          : chrome.storage ヘルパー                                        │
│      │                                                                                 │
│      ├─ chrome.storage.local  : 設定 / auth / repoConfig / キャッシュ / ローカル状態    │
│      ├─ chrome.storage.session: 導出鍵（メモリ） / 進行中の Device Flow                  │
│      └─ WebCrypto (E2E 暗号化)                                                          │
└───────────────────────────────────────┬────────────────────────────────────────────────┘
                                        │ HTTPS (Bearer token)
                                        ▼
                      GitHub API: ユーザーのプライベートリポジトリ
                        vault.json / data/*.enc（全て暗号文）
```

純粋ロジック（`shared/crypto.js`, `shared/canonical.js`, `merge-bookmarks.js`, `history-sync.js`）は `chrome.*` に依存せず、Node のユニットテストで直接検証できます。`sync-engine.js` は `globalThis.chrome` / `globalThis.fetch` を通じて外部とやり取りするため、テストでは擬似ブラウザとインメモリ GitHub を差し込んで E2E テストを行います。

## ストレージキー（chrome.storage.local）

| キー | 内容 |
| --- | --- |
| `settings` | `{repoName, autoSync, syncIntervalMinutes, rememberKey, deviceId, deviceName}` |
| `auth` | `{token, tokenType, scope, login, name, avatarUrl, connectedAt}`（UI には token 以外を返す） |
| `repoConfig` | `{owner, name, branch, htmlUrl, connectedAt}` |
| `vaultMeta` | `vault.json` のキャッシュ |
| `vaultKeySaved` | 記憶を有効にした場合の生鍵 Base64 |
| `syncStatus` | `{state, lastSyncAt, lastError, lastErrorAt, lastDurationMs, details}` |
| `bookmarkSyncState` | `{source, snapshot, mapping: {localToGuid, guidToLocal}}` |
| `virtualBookmarks` | 仮想ブックマークツリー（API 非搭載プラットフォーム用） |
| `historySyncState` | `{entries, dirtyShards, lastIncrementalAt, fullImportAt, mode, tracker}` |
| `tabsState` | `{hash, updatedAt, pushed}` |
| `extensionsState` | `{hash, updatedAt, pushed}`（拡張機能インベントリの未変更検知） |
| `fileCache` | `path -> {content, sha, etag}`（ETag 条件付きリクエスト用、最大 400 件） |
| `devicesCache` | `deviceId -> {id, name, platform, updatedAt}` |

`chrome.storage.session`: `vaultKey`（生鍵 Base64）、`pendingDeviceFlow`。

## データ形式

### ブックマーク（`data/bookmarks.enc`）

```json
{
  "version": 1,
  "updatedAt": 1700000000000,
  "nodes": {
    "root:bar":    { "guid": "root:bar", "parentGuid": null, "title": "Bookmarks Bar", "url": null, "order": 0, "updatedAt": 0, "updatedBy": "", "deletedAt": null, "isRoot": true },
    "root:other":  { "...": "..." },
    "root:mobile": { "...": "..." },
    "<guid>":      { "guid": "<uuid>", "parentGuid": "root:bar", "title": "Example", "url": "https://example.com/", "dateAdded": 1700000000000, "order": 1024, "updatedAt": 1700000000001, "updatedBy": "dev-a", "deletedAt": null }
  }
}
```

- ルートは `root:bar` / `root:other` / `root:mobile` の 3 つ。ブラウザのルートフォルダ ID（1/2/3）と対応付け、ルート名はブラウザのローカライズに任せて同期しません。
- ローカル ID ↔ `guid` の対応は `bookmarkSyncState.mapping` に永続化。新規ローカルノードには UUID を割り当てます。
- 差分計算（`diffLocalBookmarks`）:
  - `prev`（前回マージ結果）と現在のローカルツリーを比較し、変更されたノードだけ `updatedAt = now`, `updatedBy = deviceId` に更新。
  - 親が変わったノード / 新規ノードは所属先の兄弟列で小数 `order` を計算。兄弟の相対順が変わった場合はその兄弟列を 1024 刻みで再採番。
  - ローカルから消えたノードは `deletedAt = now` のトゥームストーンに（対応ルートが存在するノードのみ）。
- マージ（`mergeBookmarkStates`）:
  - ノードごとに `(updatedAt, updatedBy, deleted, 内容)` で勝者を決定（決定的・可換）。
  - トゥームストーンは 90 日後にプルーニング。
  - ルートから到達できない生きたノード（孤立）は除去。トゥームストーンは保持。
- 適用（`applyBookmarkStateToStore`）:
  - 対象ルートごとに兄弟列を desired 順へ再帰的に調整。不要ノードを削除 → desired 順に作成 / 移動 / タイトル・URL 更新 → フォルダを再帰処理。
  - マッピングは適用中も逐次更新。未対応ルート（ローカルに存在しないルート）は無視し、他端末のその配下のデータを削除しない。

### 履歴（`data/history/shard-<n>.enc`）

- `shardIndexForUrl(url) = FNV-1a-32(url) mod 16`
- シャード文書:

```json
{
  "version": 1,
  "shard": 3,
  "entries": {
    "https://example.com/": {
      "url": "https://example.com/",
      "title": "Example",
      "lastVisitTime": 1700000000000,
      "visitCount": 5,
      "typedCount": 1,
      "sources": {
        "dev-a": { "title": "Example", "lastVisitTime": 1700000000000, "visitCount": 2, "typedCount": 1 },
        "dev-b": { "title": "Example", "lastVisitTime": 1699999000000, "visitCount": 3, "typedCount": 0 }
      }
    }
  }
}
```

- 各端末は `sources[deviceId]` を所有。シャード同期時は「その端末の現在のローカルソース集合（該当シャード分）」で `sources[deviceId]` を置き換え、他端末のソースは保持。ソースが空になったエントリは削除。
- 表示用フィールド（`title`, `lastVisitTime`, `visitCount`, `typedCount`）は全ソースから再計算（最新の `lastVisitTime` のソースのタイトル、訪問回数は合計）。
- ローカルソース:
  - `chrome.history` がある場合: 初回に全履歴をページング検索して取り込み（`full: true` で全シャード dirty）。以降は前回同期時刻 − 5 分以降をインクリメンタル取り込み。`onVisited` でソース更新、`onVisitRemoved` でソース削除（全削除含む）。
  - 無い場合: タブの `onUpdated` から http(s) 遷移を記録（URL 変更で訪問回数 +1、タイトル更新は回数増やさず更新）。インストール以降のみ。
- 各シャードは dirty フラグが立っているものだけ処理し、内容が変化した場合のみ PUT。処理中にローカル履歴が変わった場合は dirty を残す。

### タブ（`data/tabs/<deviceId>.enc`）

```json
{
  "version": 1,
  "deviceId": "dev-a",
  "deviceName": "Helium Desktop",
  "updatedAt": 1700000000000,
  "tabs": [{ "url": "https://example.com/", "title": "Example", "pinned": false, "index": 0 }]
}
```

- http/https のみ、シークレットタブ除外。ウィンドウ ID・インデックス順で整列。
- 変更検知は `{deviceName, tabs: [[url,title,pinned]...]}` のハッシュ。未変更なら PUT しない。
- 読み取り時は `data/tabs` を一覧し、30 日より古いスナップショットは除外。

### 拡張機能（`data/extensions/<deviceId>.enc`）

```json
{
  "version": 1,
  "deviceId": "dev-a",
  "deviceName": "Helium Desktop",
  "updatedAt": 1700000000000,
  "extensions": [
    {
      "id": "<32文字の拡張機能ID>",
      "name": "Example Extension",
      "version": "1.2.3",
      "description": "...",
      "enabled": true,
      "installType": "normal",
      "mayDisable": true,
      "homepageUrl": "https://example.com/"
    }
  ]
}
```

- `chrome.management.getAll()`（任意権限 `management` が許可されている場合のみ）から取得。`type === 'extension'` のみを残し、Siu 自身（`chrome.runtime.id`）は除外。`permissions` / `hostPermissions` は同期しません。
- 変更検知は `{deviceName, extensions: [[id,name,version,enabled,installType,mayDisable]...]}` のハッシュ。未変更なら PUT しない。
- 未許可・API 非搭載の端末はこのスコープをスキップ（ファイルを作成しない）。他端末のファイルは復号して閲覧可能。
- ストア URL は ID が Chrome Web Store 形式（`^[a-p]{32}$`）なら `https://chromewebstore.google.com/detail/<id>`、なければ `homepageUrl` を使用。

### 端末レジストリ（`data/devices.enc`）

```json
{ "version": 1, "devices": { "dev-a": { "id": "dev-a", "name": "Helium Desktop", "platform": "Windows", "updatedAt": 1700000000000 } } }
```

- 自端末エントリの名前・プラットフォームが変わったとき、またはファイルが無いときだけ書き込み。

## 同期フロー（`runSync`）

1. 排他制御: 実行中なら共有 Promise を返し、追加スコープがあれば完了後に 1 回だけ追従実行。
2. コンテキスト構築（auth / repoConfig / settings / 保管庫鍵の復号）。未設定・ロック中はエラー。
3. `fileCache` を読み込み ETag/sha キャッシュアダプタを作成。
4. 端末レジストリを更新。
5. スコープ別に同期:
   - **bookmarks**: ローカル抽出 → 差分 → `data/bookmarks.enc` を取得・復号 → マージ → 変化があれば暗号化して PUT（競合時は再取得・再マージで最大 5 回） → ローカルに適用 → スナップショット保存。
   - **history**: ローカル履歴の取り込み（初回/強制は全件、通常はインクリメンタル） → dirty シャードごとに取得・復号 → マージ → 変化があれば PUT（競合リトライ） → dirty 解除。
   - **tabs**: 自端末のタブスナップショットを取得し、変更があれば暗号化して PUT（競合リトライ）。
   - **extensions**: `chrome.management` が利用可能な場合のみ、自端末の拡張機能インベントリを取得し、変更があれば暗号化して PUT（競合リトライ）。
6. `fileCache` を保存し、`syncStatus` を `ok`（所要時間・詳細）に更新。失敗時は `error` とメッセージを保存して例外を再スロー。

### UI 向け読み取り API（service worker メッセージ）

| type | 内容 |
| --- | --- |
| `status:get` | 認証・リポジトリ・保管庫・同期状態・機能フラグ・端末情報（トークンは含めない） |
| `options:save` | 設定保存（repoName, autoSync, syncIntervalMinutes, deviceName, rememberKey） |
| `auth:device-start` / `auth:device-poll` / `auth:device-cancel` | Device Flow 開始（ビルド埋め込みの公開 Client ID を使用）・ポーリング・中止 |
| `auth:set-token` / `auth:sign-out` | PAT フォールバック / サインアウト |
| `repo:connect` | リポジトリ確認・プライベート作成・vault.json 確認・必要ならキャッシュ初期化 |
| `vault:create` / `vault:unlock` / `vault:lock` | 保管庫の作成・参加・ロック |
| `sync:now` / `history:full-resync` | 手動同期 / 履歴全件再取り込み同期 |
| `data:remoteTabs` | 全端末のタブスナップショット（復号済み） |
| `data:unifiedHistory` | 統合履歴（検索・件数制限は UI 側でも可） |
| `data:bookmarks` | ローカルブックマークツリー（UI 表示用、guid 付き） |
| `data:extensions` | 権限状態・この端末の拡張機能一覧・全端末の暗号化インベントリ（復号済み、`storeUrl` 付き） |
| `extensions:refresh` | リスナー登録と拡張機能スコープの同期を実行（権限許可直後・有効/無効切替後） |
| `bookmarks:add` / `bookmarks:addFolder` / `bookmarks:remove` | 仮想ブックマーク編集（仮想ストア環境のみ） |

## イベントと自動同期

- `chrome.bookmarks` の変更イベント（作成/削除/変更/移動/並べ替え/インポート終了）→ 4 秒デバウンスで bookmarks 同期
- `chrome.history.onVisited` / `onVisitRemoved` → ローカルソース更新 + 8 秒デバウンスで history 同期
- `chrome.tabs` の各イベント → 4 秒デバウンスで tabs 同期。履歴 API が無い環境では `onUpdated` で履歴追跡も行い、10 秒デバウンスで history 同期
- `chrome.management` の `onInstalled` / `onUninstalled` / `onEnabled` / `onDisabled` / `onUpdated`（任意権限の許可後に登録）→ 4 秒デバウンスで extensions 同期
- `chrome.permissions.onAdded` で `management` が許可されたらリスナーを登録して同期
- `chrome.alarms`（`siu-periodic`、既定 5 分間隔）→ 全スコープ同期
- `chrome.runtime.onStartup` → 全スコープ同期

自動同期は「設定で有効」「サインイン済み」「リポジトリ接続済み」「保管庫アンロック済み」の場合のみ実行されます。

## プラットフォーム検出

- ネイティブブックマーク: `chrome.bookmarks && typeof chrome.bookmarks.getTree === 'function'`
- ネイティブ履歴: `chrome.history && typeof chrome.history.search === 'function'`
- ブックマークのソース種別（`native` / `virtual`）は `bookmarkSyncState.source` に保存。ソースが変わった場合はマッピングを初期化して再同期します。
- ネイティブ拡張機能一覧: `chrome.management && typeof chrome.management.getAll === 'function'`（任意権限 `management` の許可後に利用可能）。

## 追加機能（バックアップ・リカバリー・受信箱・自動ロック）

- **vault.json の recovery スロット**: `{format:'siu-recovery-v1', kdf, iterations, salt, cipher, wrap:{iv,data}, createdAt}`。保存鍵をリカバリーコード由来鍵でラップする。
- **`data/inbox/<deviceId>.enc`**: `{version:1, deviceId, updatedAt, items:[{id,url,title,sentBy,sentByName,sentAt}]}`。送信は対象端末のファイルを read-modify-write（SHA 競合リトライ）。表示時に除外ドメインと 30 日経過分をフィルタ。
- **`data/backups/bookmarks/YYYY-MM-DD.enc`**: 日次ブックマークスナップショット（live ノードのみ、最大 30 件）。リストア時は復元後の状態を正とするため、現在のリモートにあってバックアップに無い live ノードへトゥームストーンを付与して更新する。
- **`recentlyClosedTabs`（storage.local） / `tabInfoCache`（storage.session）**: `sessions` 権限なしで最近閉じたタブを記録し、タブスナップショットに `recentlyClosed` として含める。
- **設定**: `autoLockMinutes`, `excludedDomains`, `scopes:{bookmarks,history,tabs,extensions}`。自動ロックは `siu-autolock` アラームで判定し、`lastActivityAt`（session）から無操作時間を計算。
- **メッセージ追加**: `vault:create-recovery`, `vault:change-passphrase`, `data:bookmarkBackups`, `bookmarks:restoreBackup`, `bookmarks:restoreDeleted`, `bookmarks:import`, `history:import`, `data:inbox`, `inbox:send`, `inbox:remove`, `devices:remove`, `cloud:reset`。
- **オムニボックス**: `siu` キーワードで `engine.searchLocalIndex`（同期ブックマーク + この端末の履歴）を検索。`sessions` 権限は不要、`favicon` 権限で履歴ページに favicon 表示。
