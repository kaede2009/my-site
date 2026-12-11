# 今後の開発優先順位・ロードマップ（Ver.18.5 適合版）

## 1. 開発の基本方針
- **作業ブランチの徹底**: すべての調査・修正・検証は `作業用` ブランチで行い、`main` ブランチはオーナーの最終承認後にのみ反映する。
- **既存実装の尊重**: Ver.18.5 の既存 Firestore リレー方式（`mahjong_rooms/{code}/seats/{seatIdx}`）・4桁部屋コード・カットイン・チャット・CPU代打機能を壊さず、セキュリティと整合性を段階的に強化する。
- **検証優先**: 本番環境へのデプロイおよびルール適用は、Firebase Emulator での自動テスト完了後にのみ実施する。

---

## 2. フェーズ別 開発優先順位

### Phase 0：【現在地・実装着手前】残存コード確認 ＆ 初期持ち点仕様の確定
実装・Emulatorテストの前に、未確定事項（初期持ち点オプション）と旧データ構造の確認を完了する。
- **確定済み方針（反映完了）**:
  - 未ログインユーザーはローカル機能のみ（オンライン利用時は正式ログイン必須・匿名認証なし）。
  - 「ログイン」と「新規登録」のUI導線・サーバー処理を分離。
  - `initialSeatUids`（対局開始時固定配列）と `seatUids`（現在の着席配列）を分離し、途中切断時も `initialSeatUids` 基準で最終席の成績を記録。
  - 旧チャット履歴は **Lazy Migration**（チャット画面オープン時に旧形式判定→親ドキュメントのみ作成、重複防止・失敗時旧データ保全）で移行。
- **残りの確定待ち項目**:
  1. **【未確定・確認待ち】初期持ち点オプションの有無と点数保存則の計算式**:
     - Ver.18.5 のルーム作成画面・対局開始処理で初期持ち点を変更できる選択肢があるか確認し、固定値前提ではなくルームの初期持ち点設定値（例：`initialScore * playerCount`）に応じて総和を検証する仕様を確定する。
  2. **【コード・データ確認】旧 `chats/{chatRoomId}/messages` の実構造確認**:
     - 既存のメッセージドキュメントが持つフィールド名（送信者UID・本文・時刻等）を確認し、Lazy Migration 後の表示・Rules と整合させる。

---

### Phase 1：【最優先】認証移行基盤・Rules・Cloud Functions の構築と Emulator 検証
確定した仕様に基づき、バックエンド基盤を構築して Firebase Emulator で検証する。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/recordOnlineMatchStats.test.js`, `firebase.json`
- **作業内容**:
  1. **Custom Token 認証・新規登録・既存移行関数の実装**:
     - 新規登録関数（単一トランザクションによるID重複確認・`auth_verifiers` / `users` / `profiles` 一括作成）とログイン関数（ハッシュ検証・旧 `passCode` 移行・`legacyStats` 退避・平文削除）を分離して実装する。
     - ハッシュ化、試行回数制限、共通エラー応答、App Check 連携を組み込む。
  2. **Ver.18.5 構造に適合した `firestore.rules` の作成**:
     - `mahjong_rooms/{code}` の `seatUids`・`memberUids`・`initialSeatUids` 整合性（`playing` 遷移後の `initialSeatUids` 変更禁止を含む）、`seats/{seatIdx}`・`events`・`join_replies` の本人限定閲覧、`actions` の権限を定義する。
     - `users/{uid}`（`legacyStats` / `localStats`）、`profiles/{uid}.stats`（サーバー専用更新）、`chats/{chatRoomId}`（Lazy Migration 用の `create` のみ許可・`update`/`delete` 禁止による `participants` 不変保証）、`feedbacks`（投稿専用）を定義する。
  3. **オンライン戦績集計 Cloud Functions (`recordOnlineMatchStats`) の実装**:
     - `status: 'playing' -> 'finished'` をトリガーに、`initialSeatUids` の非 `null` 要素数が2名以上の対局のみ集計する（人間1名＋CPUのみは除外）。
     - 途中切断プレイヤーを含め、`initialSeatUids` に記録された元の人間プレイヤー全員の最終席の点数・順位を `profiles/{uid}.stats` に記録する。
     - 点数保存則（Phase 0 で確定した初期持ち点設定に応じた総和検証、`kyotaku` は1000点単位の供託点数、マイナス点許容）と二重集計防止（`match_results/{code}`）を検証する。
  4. **Firebase Emulator での自動テスト実施**:
     - **新規登録の競合テスト**：同じ `userId` に対して複数の新規登録が同時に実行された際、Firestore トランザクションによって一方だけが成功し、他方が重複エラーで拒否されることを検証する。
     - その他、既存移行・権限制御（`seatUids` による他席閲覧拒否、`initialSeatUids` 改ざん拒否、`chats` 重複作成・改ざん拒否）・点数保存則検証・途中切断戦績集計のテストを実行し、全件パスを確認する。
- **完了条件**: Emulator 上で上記すべてのテストがパスしていること（本番デプロイ未実施）。

---

### Phase 2：【優先度：高】`index.html`（Ver.18.5）の新仕様適合改修
Emulator 検証済みのルール・Functions に合わせて `index.html` を最小限の差分で改修する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **「ログイン」／「新規登録」UI分離 ＆ Custom Token 対応、未ログイン時のオンライン機能制限**。
  2. **戦績保存・表示の3層分離対応**（`legacyStats` 閲覧、`users/{uid}.localStats` 保存、`profiles/{uid}.stats` 読み取り専用表示）。
  3. **ルーム座席管理（`seatUids` / `memberUids` / `initialSeatUids`）と終局（`finished`）更新の実装**:
     - 入室・離席・CPU代打切り替え時に `seatUids` と `memberUids` を更新し、対局開始時（`playing`）に `initialSeatUids` を固定保存する。
     - `join_replies` の `uid` キー統一、`showFinalStandings()` での `status: 'finished'`・`scores`・`kyotaku` 書き込みを実装する。
  4. **フレンドチャット Lazy Migration 実装 ＆ ご意見箱閲覧UI削除**:
     - チャット画面オープン時に `getDoc` で旧形式判定を行い、親ドキュメント未存在時のみ `setDoc`（新規作成）で `participants` を補完する（失敗時は旧 `messages` を保持しエラー表示）。
     - `toggleFeedbackAdminView()`・`loadFeedbackListFromCloud()`・閲覧ボタンを削除する。
- **完了条件**: `作業用` ブランチ＋Emulator／検証環境で、全機能が正常動作すること。

---

### Phase 3：【優先度：中】本番デプロイ ＆ 既存データ移行確認
- **作業内容**:
  1. Firebase Blaze プランおよび予算アラートを確認したうえで、`firestore.rules` と Cloud Functions をデプロイする。
  2. テスト用アカウントで新規登録・既存アカウント移行（`legacyStats` 退避）・オンライン戦績集計・チャット Lazy Migration が正常に完了することを確認する。
  3. オーナー承認後、`作業用` ブランチを `main` ブランチへ反映する。

---

### Phase 4：【優先度：中〜低】実機（iPad / スマホ）UI・エッジケース改善
- iPad Safari・スマートフォン画面でのタップ領域・ボタン配置の微調整。
- 三人麻雀・四人麻雀の特殊局面（ダブロン・トリロン・途中流局・パオ精算）の動作確認。

---

### Phase 5：【将来拡張】ホスト権威モデルのセキュリティ高度化
- 悪意あるホストによる虚偽スコア送信を防ぐため、参加者全員の終局結果ハッシュ署名検証、またはサーバー側でのゲーム進行管理への移行を検討する。
