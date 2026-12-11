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
    - `initialSeatUids`（`lobby -> playing` 遷移時に `seatUids` と完全一致させて確定・以降不変）と `seatUids`（現在の着席配列）・`seatIsHuman`（CPU代打状態）を分離し、終局時（`status: 'finished'`）に Cloud Functions 側で `initialSeatUids` に含まれる**全人間プレイヤー（ホストおよび全ゲスト席、途中切断者を含む／人間2名以上の対局）**の戦績を一括集計する。
  - **初期持ち点・点数保存則・同点順位の確定**:
    - 初期持ち点変更オプションは存在せず、**四麻 25,000点（総和 `100,000`）・三麻 35,000点（総和 `105,000`）の完全固定値**として確定（供託残し終局時も `sum(scores) + kyotaku` で保存則成立）。
    - 同点順位は `index.html` の現行仕様に合わせ、得点降順・同点は元の座席順（`0 -> 1 -> 2 -> 3`）維持（明示的な `dealerIdx` 優先ではない）で統一。
  - **フレンドチャット（`chats`）と `friends` の構造確定**:
    - ソート済み `participants`（`p[0] < p[1]`）を `~` 区切りで連結した `chatRoomId`（衝突対策済み）に統一し、**Lazy Migration**（チャット画面オープン時に旧形式判定→親ドキュメントのみ作成、重複防止・失敗時旧データ保全）で移行する。
- **Phase 0 実データ確認結果と後方互換方針（正式完了）**:
  - Firebase Console にて本番対象プロジェクト（`majong-online` / `(default)`）の Cloud Firestore を目視確認した結果、ルートコレクション一覧に `users` および `chats` は存在せず、親ドキュメント単位では **0件** であることを確認した（サブコレクション `chats/{chatRoomId}/messages` の個別展開は未確認のため安全側で未確認扱いとし、後方互換設計を維持して Phase 0 を正式完了とした）。

---

### Phase 1：【現在地・バックエンド基盤構築】認証移行基盤・Rules・Cloud Functions の構築と Emulator 検証
確定した仕様に基づき、バックエンド基盤を構築して Firebase Emulator で検証する（**注：オンライン戦績集計全体の完成には、Phase 2 での `index.html` 接続実装が必要**）。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/recordOnlineMatchStats.test.js`, `firebase.json`, `package.json`
- **作業内容**:
  1. **Custom Token 認証・新規登録・既存移行関数の実装**:
     - `registerAccount`：単一トランザクションによるID重複確認・`auth_verifiers`（`migrated: true` 明示） / `users` / `profiles` 一括作成・同時登録競合制御。
     - `loginAccount`：ソルト付き `scrypt` 検証・既存レコード（`migrated: undefined`）互換・旧 `passCode` 移行・`legacyStats` 退避・Firestore上の平文削除・未移行アカウントを含む連続5回失敗ロックアウト（15分）・未存在ID/不一致/ロック中の同一エラー応答統一（案A）。
  2. **Ver.18.5 構造に適合した `firestore.rules` の作成**:
     - `mahjong_rooms/{code}` の CPU混在許容（人間1〜`playerCount`名、CPU席 `null`、`allSeatProfilesExist` による人間席のみの `profiles` 存在検証）、`lobby -> playing` 遷移時の `initialSeatUids == seatUids` 完全一致・UID重複排除・開始後の `seatUids`/`memberUids`/`initialSeatUids` 不変保護（CPU代打は `seatIsHuman` で更新）、状態別更新フィールド制限、四麻 `100,000` 点 / 三麻 `105,000` 点の点数保存則検証。
     - `seats/{seatIdx}`・`events`・`join_replies` の本人限定閲覧、`actions` の状態・ロール・アクション種別・形式検証。
     - `users/{uid}`（`legacyStats` 改ざん・`deleteField()` 削除禁止）、`profiles/{uid}`（公開フィールド制限・`stats` サーバー専用更新）、`chats/{chatRoomId}`（未存在時の `get` 許可、`~` 区切りID・ソート順、`update`/`delete` 禁止、メッセージの許可フィールド制限）、`feedbacks`（投稿専用・許可フィールド制限）。
  3. **オンライン戦績集計 Cloud Functions (`recordOnlineMatchStats`) の実装**:
     - `status: 'playing' -> 'finished'` をトリガーに、`initialSeatUids` の有効UID数が2名以上の対局のみ集計する（人間1名＋CPUのみは `match_results/{code}` にスキップ記録を残して除外）。
     - 途中切断者を含む参加全人間プレイヤーの `profiles/{uid}.stats` をトランザクションで一括更新（`profiles/{uid}` 未存在時は自動作成）。
     - 点数保存則（四麻 `scores` 長さ4・合計 `100,000` 点、三麻 `scores` 長さ3または長さ4かつ4席目 `0`・合計 `105,000` 点、`kyotaku` は1000点単位の非負整数）と二重集計防止（`match_results/{code}`）を検証する。
  4. **Firebase Emulator での自動テスト実施（単体テスト ＋ トリガー統合テスト）**:
     - `firestore.rules.test.js`：CPU混在対局（人間1名＋CPU・人間2名＋CPU・人間全員）、不正座席・不正合計点数拒否、`legacyStats` `deleteField()` 拒否、`actions` 不正投稿拒否、旧 `chats/alice_bob/messages` 非破壊保全と `chats/alice~bob` Lazy Migration の全件パス。
     - `functions/test/recordOnlineMatchStats.test.js`：単体テスト（疑似イベント）と、Functions Emulator + Firestore Emulator 連携による実際の `playing -> finished` ドキュメント更新トリガー統合テストの全件パス。
- **完了条件**: ローカル Emulator 上で上記すべてのテストがパスしていること（バックエンド側の準備完了）。

---

### Phase 2：【次期最優先】`index.html`（Ver.18.5）の新仕様適合改修（フロントエンド接続）
Phase 0/1 の実コード照合で特定した `index.html` との互換性ギャップを解消し、フロントエンドをバックエンド基盤へ接続する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **「ログイン」／「新規登録」UI分離 ＆ Custom Token 対応、旧 `localStorage` 安全移行、未ログイン時のオンライン機能制限**:
     - 初回ログイン・既存アカウント移行時に旧 `mahjong_cloud_auth_v1`（`{ userId, passCode }`）を利用し、サーバー認証・移行および `signInWithCustomToken` 成功後にのみ `localStorage.removeItem('mahjong_cloud_auth_v1')` を実行する（失敗時は削除しない）。以後、平文 `passCode` は一切保存しない。
  2. **戦績保存・表示の3層分離対応**:
     - `legacyStats` 閲覧、CPU戦の `users/{uid}.localStats` 保存、オンライン戦の `profiles/{uid}.stats` 読み取り専用表示を実装し、クライアント側のオンライン戦績個別更新（`showFinalStandings()` 内のオンライン戦績保存）を廃止する。
  3. **ルーム座席管理（`seatUids` / `memberUids` / `initialSeatUids`）と終局（`finished`）更新の実装（重要・オンライン集計トリガー接続）**:
     - ロビー入退室時に `seatUids` と `memberUids` を更新し、**`startNetMatchAsHost()` の `status: 'playing'` 更新時に `initialSeatUids: [...seatUids]`（および `seatUids`, `memberUids`, `seatIsHuman`, `seatNames`）を保存**する。
     - 対局中のゲスト切断・CPU代打切り替え時は `seatIsHuman[seatIdx] = false` のみを更新し、`seatUids` / `initialSeatUids` は変更しない。
     - **`showFinalStandings()` のホスト側終局処理で、`status: 'finished'`・最終 `scores`・供託点数 `kyotaku`（1000点単位の整数）・`roundResult`・`finishedAt` を一度だけ書き込み**、Cloud Functions の `recordOnlineMatchStats` トリガーを発火させる。
     - `join_replies` の `uid` キー統一と詳細フィールド確定（あわせて `firestore.rules` の `join_replies` 許可キーを確定）。
  4. **フレンドチャット Lazy Migration 実装 ＆ ご意見箱閲覧UI削除**:
     - `participants = [myUid, targetUid].sort()` および `chatRoomId = participants[0] + '~' + participants[1]`（`~` 区切り）に統一し、チャット画面オープン時に `getDoc` で旧形式判定→親ドキュメント未存在時のみ `setDoc`（新規作成）で補完してから `messages` を購読する（失敗時は旧 `messages` を保持しエラー表示）。
     - `toggleFeedbackAdminView()`・`loadFeedbackListFromCloud()`・閲覧ボタンを削除する。
- **完了条件**: `作業用` ブランチ＋Emulator／検証環境で、フロントエンドからバックエンドまで一気通貫で全機能が正常動作すること。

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

### Phase 5：【将来拡張】セキュリティ高度化（レート制限 ＆ ホスト権威モデル改善）
- IPハッシュ単位での大量試行制限（`rate_limits` コレクション導入等）の実装。
- 悪意あるホストによる虚偽スコア送信を防ぐため、参加者全員の終局結果ハッシュ署名検証、またはサーバー側でのゲーム進行管理への移行を検討する。
