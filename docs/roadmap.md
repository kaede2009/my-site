# 今後の開発優先順位・ロードマップ（Ver.18.5 適合版）

## 1. 開発の基本方針
- **作業ブランチの徹底**: すべての調査・修正・検証は `作業用` ブランチで行い、`main` ブランチはオーナーの最終承認後にのみ反映する。
- **既存実装の尊重**: Ver.18.5 の既存 Firestore リレー方式（`mahjong_rooms/{code}/seats/{seatIdx}`）・4桁部屋コード・カットイン・チャット・CPU代打機能を壊さず、セキュリティと整合性を段階的に強化する。
- **検証優先**: 本番環境へのデプロイおよびルール適用は、Firebase Emulator での自動テスト完了後にのみ実施する。

---

## 2. フェーズ別 開発優先順位

### Phase 0：【完了】コード調査 ＆ Firebase コンソール実データ確認
実装・Emulatorテストの前に、旧データ構造と仕様の最終確認を完了した。
- **確定済み方針（コード調査完了・設計書反映済み）**:
  - 未ログインユーザーはローカル機能のみ（オンライン利用時は正式ログイン必須・匿名認証なし）。
  - 「ログイン」と「新規登録」のUI導線・サーバー処理を分離。
  - **旧 `localStorage` 認証情報（`mahjong_cloud_auth_v1`）の安全移行**:
    - 初回ログイン・既存アカウント移行時に旧 `mahjong_cloud_auth_v1`（`{ userId, passCode }`）を利用する。
    - **サーバー側での認証・アカウント移行処理および `signInWithCustomToken` がすべて成功した後にのみ**旧 `localStorage` データを削除する（**移行成功前は絶対に削除しない**）。
    - 移行完了後、および新規登録・通常ログイン以降は、クライアント・サーバー双方へ平文 `passCode` を一切保存しない。
  - **ゲスト側終局戦績の保存漏れ解消と `initialSeatUids` 一括集計**:
    - Ver.18.5 の `showFinalStandings()` 内の `recordMatchStanding()` がホスト側でのみ実行されゲスト戦績が保存されない問題を解消するため、クライアント側でのオンライン戦績更新を廃止する。
    - `initialSeatUids`（`lobby -> playing` 遷移時に `seatUids` と完全一致させて確定・以降不変）と `seatUids`（現在の着席配列）を分離し、終局時（`status: 'finished'`）に Cloud Functions 側で `initialSeatUids` に含まれる**全人間プレイヤー（ホストおよび全ゲスト席、途中切断者を含む）**の戦績を一括集計する。
  - **初期持ち点と点数保存則の確定**:
    - 初期持ち点変更オプションは存在せず、**四麻 25,000点（総和 `100,000`）・三麻 35,000点（総和 `105,000`）の完全固定値**として確定。
  - **フレンドチャット（`chats`）と `friends` の構造確定**:
    - `messages` の実フィールド（`senderUid`, `senderName`, `text`, `createdAt`, `inviteRoomCode`）、旧 `_` 連結式、仮UID（`MJ...`）混在、`users/{uid}.friends` のオブジェクト配列構造を確認済み。
    - ソート済み `participants`（`p[0] < p[1]`）を `~` 区切りで連結した `chatRoomId`（衝突対策済み）に統一し、**Lazy Migration**（チャット画面オープン時に旧形式判定→親ドキュメントのみ作成、重複防止・失敗時旧データ保全）で移行する。
- **Phase 0 実データ確認結果と後方互換方針（正式完了）**:
  - **ルートコレクション（`users` / `chats`）の確認結果**: Firebase Console にて本番対象プロジェクト（`majong-online` / `(default)`）の Cloud Firestore を目視確認した結果、ルートコレクション一覧に `users` および `chats` は存在せず、親ドキュメント単位では **0件** であることを確認した。
  - **旧形式メッセージサブコレクション（`chats/{chatRoomId}/messages`）の確認状況（未確認）**: 親ドキュメントが存在しないサブコレクション配下の旧形式メッセージ有無については、コンソール上で個別展開しての中身確認を行っていないため **未確認** とする（コンソール仕様上はサブコレクションのみ残存時もルートに `chats` が表示されるが、直接展開による検証は未実施のため安全側で未確認として扱う）。
  - **後方互換設計の維持方針**: サブコレクション配下に旧データが残存している可能性および端末 `localStorage`（`mahjong_cloud_auth_v1`）に旧認証情報が残存している可能性を考慮し、後方互換設計（旧 `passCode` 移行・`legacyStats` 退避・平文削除、およびチャット Lazy Migration と旧 `messages` 非破壊保全）は安全策としてそのまま維持し、以上をもって Phase 0 を正式完了とした。

---

### Phase 1：【現在地・最優先】認証移行基盤・Rules・Cloud Functions の構築と Emulator 検証
確定した仕様に基づき、バックエンド基盤を構築して Firebase Emulator で検証する。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/recordOnlineMatchStats.test.js`, `firebase.json`
- **作業内容**:
  1. **Custom Token 認証・新規登録・既存移行関数の実装**:
     - 新規登録関数（単一トランザクションによるID重複確認・`auth_verifiers` / `users` / `profiles` 一括作成）とログイン・移行関数（ハッシュ検証・旧 `passCode` 移行・`legacyStats` 退避・Firestore上の平文削除）を分離して実装する。
     - クライアント移行フローとして、旧 `mahjong_cloud_auth_v1`（`{ userId, passCode }`）を利用した移行成功後にのみ旧 `localStorage` データを削除し（移行成功前の削除禁止）、以後平文 `passCode` を保存しない仕様を組み込む。
     - ハッシュ化、試行回数制限、共通エラー応答、App Check 連携を組み込む。
  2. **Ver.18.5 構造に適合した `firestore.rules` の作成**:
     - `mahjong_rooms/{code}` の `seatUids`・`memberUids` 整合性、および `lobby -> playing` 遷移時の `initialSeatUids == seatUids` 完全一致・UID重複排除（全6ペア検証）・実在ユーザー検証・対局開始後の `initialSeatUids` 変更禁止を定義する。
     - `seats/{seatIdx}`・`events`・`join_replies` の本人限定閲覧、`actions` の権限を定義する。
     - `users/{uid}`（`legacyStats` / `localStats`）、`profiles/{uid}.stats`（サーバー専用更新）、`chats/{chatRoomId}`（未存在時の `get` 許可、`create` 時の本人包含・ソート順 `p[0] < p[1]`・`~` 区切り `(p[0] + '~' + p[1]) == chatRoomId` 一致検証・相手実在検証、`update`/`delete` 禁止による `participants` 不変保証）、`feedbacks`（投稿専用）を定義する。
  3. **オンライン戦績集計 Cloud Functions (`recordOnlineMatchStats`) の実装**:
     - `status: 'playing' -> 'finished'` をトリガーに、`initialSeatUids` の非 `null` 要素数が2名以上の対局のみ集計する（人間1名＋CPUのみは除外）。
     - ホスト側のみで実行されていた戦績保存漏れを解消するため、`initialSeatUids` に記録された**参加した全人間プレイヤー（ホストおよび全ゲスト席、途中切断者を含む）**の最終席の点数・順位を記録する。
     - 点数保存則（確定した固定基準値：四麻 `sum(scores) + kyotaku === 100000`、三麻 `sum(scores) + kyotaku === 105000`、`kyotaku` は1000点単位の供託点数、マイナス点許容）と二重集計防止（`match_results/{code}`）を検証する。
  4. **Firebase Emulator での自動テスト実施（必須検証項目）**:
     - **新規登録の競合テスト**：同じ `userId` で複数の新規登録が同時に実行された際、Firestore Transaction によって一方だけが成功し、他方が重複エラーで拒否されることを検証する。
     - **既存アカウント移行 ＆ `localStorage` 安全削除テスト**：旧 `passCode` での移行成功時に `legacyStats` 退避・Firestore 平文削除が行われ、成功後にのみ `mahjong_cloud_auth_v1` が削除されること（失敗時は旧データが保持されること）を検証する。
     - **`initialSeatUids` 整合性テスト**：`lobby -> playing` 遷移時に `initialSeatUids != seatUids` の拒否、UID重複配列の拒否、架空UID混入の拒否、および `playing` 遷移後の `initialSeatUids` 書き換え拒否を検証する。
     - **全人間プレイヤー戦績一括集計テスト**：人間2〜4名参加の終局時にホストおよび全ゲスト席（途中切断者含む）の `profiles/{uid}.stats` が正しく一括更新され、人間1名＋CPUのみの場合は集計スキップされることを検証する。
     - **`chatRoomId` 衝突対策 ＆ Lazy Migration テスト**：
       - `["a_b", "c"]`（`chatRoomId: "a_b~c"`）と `["a", "b_c"]`（`chatRoomId: "a~b_c"`）が衝突せず別々のチャットルームとして正常作成・分離されること。
       - 未ソート配列 `["c", "a_b"]` での作成、旧 `_` 連結ID `"a_b_c"` での作成、および不一致 `chatRoomId` での作成がすべて拒否されること。
       - 未存在の `chats/{chatRoomId}` に対する `get` が許可され、既存在の他人チャットに対する `get` が拒否されること。
       - 親ドキュメント未存在時にサブコレクション `messages` へ直接アクセスすると拒否されること。
       - `participants` に存在しない架空UIDを指定した `create` が拒否されること。
       - 2ユーザー同時作成時の競合（1件のみ成功・2件目は `update` 禁止で拒否→再 `get` で取得可能）が正常動作すること。
       - 親ドキュメント作成失敗（移行失敗）後も、事前に投入した旧 `messages` データが欠損・改変されず保持されていること。
     - **その他既存仕様テスト**：他席 `seats/{otherSeat}` 閲覧拒否、点数保存則（四麻 `100000` / 三麻 `105000`）検証の全件パスを確認する。
- **完了条件**: Emulator 上で上記すべてのテストがパスしていること（本番デプロイ未実施）。

---

### Phase 2：【優先度：高】`index.html`（Ver.18.5）の新仕様適合改修
Emulator 検証済みのルール・Functions に合わせて `index.html` を最小限の差分で改修する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **「ログイン」／「新規登録」UI分離 ＆ Custom Token 対応、旧 `localStorage` 安全移行、未ログイン時のオンライン機能制限**:
     - 初回ログイン・既存アカウント移行時に旧 `mahjong_cloud_auth_v1`（`{ userId, passCode }`）を利用し、サーバー認証・移行および `signInWithCustomToken` 成功後にのみ `localStorage.removeItem('mahjong_cloud_auth_v1')` を実行する（失敗時は削除しない）。以後、平文 `passCode` は一切保存しない。
  2. **戦績保存・表示の3層分離対応**:
     - `legacyStats` 閲覧、CPU戦の `users/{uid}.localStats` 保存、オンライン戦の `profiles/{uid}.stats` 読み取り専用表示を実装し、クライアント側のオンライン戦績個別更新（`showFinalStandings()` 内のオンライン戦績保存）を廃止する。
  3. **ルーム座席管理（`seatUids` / `memberUids` / `initialSeatUids`）と終局（`finished`）更新の実装**:
     - 入室・離席・CPU代打切り替え時に `seatUids` と `memberUids` を更新し、対局開始時（`playing`）に `initialSeatUids` を `seatUids` と完全一致させて固定保存する。
     - `join_replies` の `uid` キー統一、`showFinalStandings()` での `status: 'finished'`・`scores`・`kyotaku` 書き込み（サーバー側一括集計のトリガー）を実装する。
  4. **フレンドチャット Lazy Migration 実装 ＆ ご意見箱閲覧UI削除**:
     - `participants = [myUid, targetUid].sort()` および `chatRoomId = participants[0] + '~' + participants[1]`（`~` 区切り）に統一し、チャット画面オープン時に `getDoc` で旧形式判定→親ドキュメント未存在時のみ `setDoc`（新規作成）で補完してから `messages` を購読する（失敗時は旧 `messages` を保持しエラー表示）。
     - `toggleFeedbackAdminView()`・`loadFeedbackListFromCloud()`・閲覧ボタンを削除する。
- **完了条件**: `作業用` ブランチ＋Emulator／検証環境で、全機能が正常動作すること。

---

### Phase 3：【優先度：中】本番デプロイ ＆ 既存データ移行確認
- **作業内容**:
  1. Firebase Blaze プランおよび予算アラートを確認したうえで、`firestore.rules` と Cloud Functions をデプロイする。
  2. テスト用アカウントで新規登録・既存アカウント移行（`legacyStats` 退避・`mahjong_cloud_auth_v1` 削除）・オンライン戦績一括集計・チャット Lazy Migration が正常に完了することを確認する。
  3. オーナー承認後、`作業用` ブランチを `main` ブランチへ反映する。

---

### Phase 4：【優先度：中〜低】実機（iPad / スマホ）UI・エッジケース改善
- iPad Safari・スマートフォン画面でのタップ領域・ボタン配置の微調整。
- 三人麻雀・四人麻雀の特殊局面（ダブロン・トリロン・途中流局・パオ精算）の動作確認。

---

### Phase 5：【将来拡張】ホスト権威モデルのセキュリティ高度化
- 悪意あるホストによる虚偽スコア送信を防ぐため、参加者全員の終局結果ハッシュ署名検証、またはサーバー側でのゲーム進行管理への移行を検討する。
