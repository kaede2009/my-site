# 今後の開発優先順位・ロードマップ（Ver.18.5 適合版）

## 1. 開発の基本方針
- **作業ブランチの徹底**: すべての調査・修正・検証は `作業用` ブランチで行い、`main` ブランチはオーナーの最終承認後にのみ反映する。
- **既存実装の尊重**: Ver.18.5 の既存 Firestore リレー方式（`mahjong_rooms/{code}/seats/{seatIdx}`）・4桁部屋コード・カットイン・チャット・CPU代打機能を壊さず、セキュリティと整合性を段階的に強化する。
- **検証優先**: 本番環境へのデプロイおよびルール適用は、Firebase Emulator での自動テスト完了後にのみ実施する。

---

## 2. フェーズ別 開発優先順位

### Phase 0：【現在地・実装着手前】オーナー判断事項の確定 ＆ 仕様確認
コード変更・Emulator構築の前に、未確定の設計選択肢（認証方式・UI導線・途中切断戦績・旧チャット移行）およびコード確認項目（初期持ち点オプション有無・旧メッセージ構造）を確定し、3ドキュメントに反映する。

---

### Phase 1：【最優先】認証移行基盤・Rules・Cloud Functions の構築と Emulator 検証
確定した仕様に基づき、バックエンド基盤を構築して Firebase Emulator で検証する。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/recordOnlineMatchStats.test.js`, `firebase.json`
- **作業内容**:
  1. **Custom Token 認証・新規登録・既存移行関数の実装**:
     - 新規登録（トランザクションによるID重複確認・`auth_verifiers` / `users` / `profiles` 一括作成）と既存アカウント移行（旧 `passCode` 検証・`legacyStats` 退避・平文削除）を分離して実装する。
     - ハッシュ化、試行回数制限、共通エラー応答、App Check 連携を組み込む。
  2. **Ver.18.5 構造に適合した `firestore.rules` の作成**:
     - `mahjong_rooms/{code}` の `seatUids` / `memberUids` 整合性、`seats/{seatIdx}`・`events`・`join_replies` の本人限定閲覧、`actions` の権限を定義する。
     - `users/{uid}`（`legacyStats` / `localStats`）、`profiles/{uid}.stats`（サーバー専用更新）、`chats/{chatRoomId}`（`create` のみ許可・`update`/`delete` 禁止による `participants` 不変保証）、`feedbacks`（投稿専用）を定義する。
  3. **オンライン戦績集計 Cloud Functions (`recordOnlineMatchStats`) の実装**:
     - `status: 'playing' -> 'finished'` をトリガーに、人間2名以上（`initialHumanUids.length >= 2`）の対局のみ集計する（人間1名＋CPUのみは除外）。
     - 点数保存則（四麻 `sum(scores) + kyotaku == 100000` / 三麻 `105000`、`kyotaku` は1000点単位の供託点数、マイナス点許容）と二重集計防止（`match_results/{code}`）を検証する。
     - オーナー決定済みのルールに従い、途中切断プレイヤーの戦績を処理する。
  4. **Firebase Emulator での自動テスト実施**:
     - Rules テストおよび Functions テストを Emulator 上で実行し、全件パスを確認する。
- **完了条件**: Emulator 上で新規登録・既存移行・権限制御・点数保存則検証・戦績集計のテストがすべてパスしていること（本番デプロイ未実施）。

---

### Phase 2：【優先度：高】`index.html`（Ver.18.5）の新仕様適合改修
Emulator 検証済みのルール・Functions に合わせて `index.html` を最小限の差分で改修する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **ログイン・新規登録処理の Custom Token 対応**（オーナー決定済みのUI導線・匿名認証方針に従う）。
  2. **戦績保存・表示の3層分離対応**（`legacyStats` 閲覧、`users/{uid}.localStats` 保存、`profiles/{uid}.stats` 読み取り専用表示）。
  3. **ルーム座席管理（`seatUids` / `memberUids` / `initialHumanUids`）と終局（`finished`）更新の実装**（`join_replies` の `uid` キー統一、`showFinalStandings()` での `status: 'finished'`・`scores`・`kyotaku` 書き込み）。
  4. **フレンドチャット親ドキュメント新規作成分離（`getDoc` → 未存在時のみ `setDoc`）＆ ご意見箱閲覧UI削除**（`toggleFeedbackAdminView()`・`loadFeedbackListFromCloud()`・閲覧ボタン削除）。
- **完了条件**: `作業用` ブランチ＋Emulator／検証環境で、全機能が正常動作すること。

---

### Phase 3：【優先度：中】本番デプロイ ＆ 既存データ移行確認
- **作業内容**:
  1. Firebase Blaze プランおよび予算アラートを確認したうえで、`firestore.rules` と Cloud Functions をデプロイする（事前一括移行を採用した場合は旧チャット移行スクリプトも実行）。
  2. テスト用アカウントで新規登録および旧 `passCode` → ハッシュ移行・旧 `stats` → `legacyStats` 退避が正常に完了することを確認する。
  3. オーナー承認後、`作業用` ブランチを `main` ブランチへ反映する。

---

### Phase 4：【優先度：中〜低】実機（iPad / スマホ）UI・エッジケース改善
- iPad Safari・スマートフォン画面でのタップ領域・ボタン配置の微調整。
- 三人麻雀・四人麻雀の特殊局面（ダブロン・トリロン・途中流局・パオ精算）の動作確認。

---

### Phase 5：【将来拡張】ホスト権威モデルのセキュリティ高度化
- 悪意あるホストによる虚偽スコア送信を防ぐため、参加者全員の終局結果ハッシュ署名検証、またはサーバー側でのゲーム進行管理への移行を検討する。
