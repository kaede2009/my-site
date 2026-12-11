# 今後の開発優先順位・ロードマップ（Ver.18.5 適合版）

## 1. 開発の基本方針
- **作業ブランチの徹底**: すべての調査・修正・検証は `作業用` ブランチで行い、`main` ブランチはオーナーの最終承認後にのみ反映する。
- **既存実装の尊重**: Ver.18.5 の既存 Firestore リレー方式（`mahjong_rooms/{code}/seats/{seatIdx}`）・4桁部屋コード・カットイン・チャット・CPU代打機能を壊さず、セキュリティと整合性を段階的に強化する。
- **検証優先**: 本番環境へのデプロイおよびルール適用は、Firebase Emulator での自動テスト完了後にのみ実施する。

---

## 2. フェーズ別 開発優先順位

### Phase 1：【最優先】認証移行基盤・Rules・Cloud Functions の構築と Emulator 検証
フロントエンド改修の前に、Custom Token 認証・セキュリティルール・オンライン戦績集計のバックエンド基盤を構築し、ローカル Emulator で検証する。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/recordOnlineMatchStats.test.js`, `firebase.json`
- **作業内容**:
  1. **Custom Token 認証＆既存アカウント移行関数の実装**:
     - ID・合言葉を検証して Firebase Custom Token を発行する Cloud Functions を実装する。
     - 初回ログイン時に旧 `users/{uid}.passCode` を検証し、`auth_verifiers/{uid}` へハッシュ移行＋旧 `stats` を `legacyStats` へ退避＋平文 `passCode` 削除を行う移行ロジックを組み込む。
  2. **Ver.18.5 構造に適合した `firestore.rules` の作成**:
     - `mahjong_rooms/{code}` の `seatUids` / `memberUids` 整合性、`seats/{seatIdx}`・`events`・`join_replies` の本人限定閲覧、`actions` の権限を定義する。
     - `users/{uid}`（`legacyStats` / `localStats`）、`profiles/{uid}.stats`（サーバー専用更新）、`chats/{chatRoomId}`（`participants` 2名限定）、`feedbacks`（投稿専用）のルールを定義する。
  3. **オンライン戦績集計 Cloud Functions (`recordOnlineMatchStats`) の実装**:
     - `status: 'playing' -> 'finished'` をトリガーに、人間2名以上の対局のみ集計する（人間1名＋CPUのみは除外）。
     - 点棒保存則（四麻 `sum(scores) + kyotaku == 100000` / 三麻 `105000`、マイナス点許容）と二重集計防止（`match_results/{code}`）を実装する。
  4. **Firebase Emulator での自動テスト実施**:
     - Firestore Rules テストおよび Cloud Functions テストを Emulator 上で実行し、全件パスを確認する。
- **完了条件**: Emulator 上で認証移行・権限制御・戦績集計のテストがすべてパスしていること（この段階では本番デプロイ未実施）。

---

### Phase 2：【優先度：高】`index.html`（Ver.18.5）の新仕様適合改修
Emulator 検証済みのルール・Functions に合わせて `index.html` を最小限の差分で改修する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **ログイン処理の Custom Token 対応**:
     - `loginOrRegisterCloudAccount()` および自動セッション復元を Cloud Functions 経由の `signInWithCustomToken()` に切り替える。
  2. **戦績保存・表示の3層分離対応**:
     - 旧戦績の閲覧枠（`legacyStats`）、CPU戦の保存・リセット先（`users/{uid}.localStats`）、オンライン戦の読み取り専用表示（`profiles/{uid}.stats`）を分離する。
  3. **ルーム座席管理（`seatUids` / `memberUids`）と終局（`finished`）更新の実装**:
     - 部屋作成・入室承認・離席・CPU代打切り替え時に `seatUids`・`memberUids`・`seatIsHuman`・`seatNames` を同時に整合更新する。
     - `join_replies` のドキュメントIDを `clientId` から `uid` へ統一する。
     - `showFinalStandings()` 時に `status: 'finished'`、`scores`、`kyotaku`、`roundResult` を Firestore へ書き込み、Cloud Functions による全参加者戦績集計を発火させる。
  4. **フレンドチャット親ドキュメント補完 ＆ ご意見箱閲覧UI削除**:
     - `openFriendChat()` / `sendFriendChatMsg()` で親ドキュメント `chats/{chatRoomId}`（`participants`）が存在しない場合に自動作成する。
     - `toggleFeedbackAdminView()` と `loadFeedbackListFromCloud()` および「📋 報告一覧を見る」ボタンを削除する。
- **完了条件**: `作業用` ブランチ＋Emulator／検証環境で、ログイン・CPU戦・オンライン戦（ホスト／ゲスト双方）・チャット・フィードバック投稿がすべて正常動作すること。

---

### Phase 3：【優先度：中】本番デプロイ ＆ 既存データ移行確認
- **作業内容**:
  1. Firebase Blaze プランおよび予算アラートを確認したうえで、`firestore.rules` と Cloud Functions をデプロイする。
  2. テスト用アカウントで旧 `passCode` → ハッシュ移行、および旧 `stats` → `legacyStats` 退避が正常に完了することを確認する。
  3. オーナー承認後、`作業用` ブランチを `main` ブランチへ反映する。

---

### Phase 4：【優先度：中〜低】実機（iPad / スマホ）UI・エッジケース改善
- iPad Safari・スマートフォン画面でのタップ領域・ボタン配置の微調整。
- 三人麻雀・四人麻雀の特殊局面（ダブロン・トリロン・途中流局・パオ精算）の動作確認。

---

### Phase 5：【将来拡張】ホスト権威モデルのセキュリティ高度化
- 悪意あるホストによる虚偽スコア送信を防ぐため、参加者全員の終局結果ハッシュ署名検証、またはサーバー側でのゲーム進行管理への移行を検討する。
