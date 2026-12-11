# 今後の開発優先順位・ロードマップ（Ver.18.5 移行版）

## 1. 開発の基本方針
- **作業ブランチの徹底**: すべての実装・検証は `作業用` ブランチで行い、本番用 `main` ブランチはテスト完了・オーナー承認後にのみ反映する。
- **現行Ver.18.5構造の尊重**: 既存の Firestore 中継方式（`mahjong_rooms/{roomCode}/seats/{seatIdx}`）・`hostHeartbeat`・4桁部屋コード・CPU代打・カットイン演出を維持し、不要な全面書き換え（`player_secrets` への再設計等）は行わない。
- **検証優先のデプロイ**: Firebase Emulator 上で Security Rules および Cloud Functions の自動テストをすべてパスさせてから本番環境へ反映する。

---

## 2. フェーズ別 開発優先順位

### Phase 1：【最優先】認証基盤・Firestore Rules・Cloud Functions v2 の構築と Emulator 検証
フロントエンド改修と並行して安全に切り替えられるよう、バックエンド基盤と既存アカウント移行処理を先に構築・検証する。
- **前提確認**: Firebase Blaze プランの有効化と予算アラート設定（Cloud Functions v2 利用のため）。
- **対象ファイル**: `firestore.rules`, `firestore.rules.test.js`, `functions/index.js`, `functions/test/*.test.js`, `firebase.json`
- **作業内容**:
  1. **認証・Custom Token 発行 Functions (`authenticateWithPasscode`) の実装**:
     - ID・パスコード検証、ハッシュ化保存（`auth_verifiers/{uid}`）、レート制限・アカウント存在推測防止を実装する。
     - 既存アカウントの初回ログイン時移行（平文 `passCode` 削除 ＋ `users/{uid}.stats` の `legacyStats` 退避）を実装する。
  2. **Firestore Security Rules (`firestore.rules`) の実装**:
     - `seats/{seatIdx}`・`events`・`join_replies` の座席本人限定アクセス制御（`seatUids` / `memberUids` 整合性検証）。
     - `users/{uid}`（`legacyStats` 保護・`localStats` 本人更新）と `profiles/{uid}`（`stats` クライアント書込禁止）の分離。
     - `chats/{chatRoomId}` の `participants` 検証と `feedbacks` の投稿専用化（読み取り全面禁止）。
  3. **オンライン戦績集計 Functions (`recordOnlineMatchStats`) の実装**:
     - `mahjong_rooms/{roomCode}` の `playing` → `finished` 遷移をトリガーに、人間2名以上の対局のみ集計（人間1名＋CPUのみは除外）。
     - トビ終了（マイナス点）許容および点数保存則（4麻 `100000`点 / 3麻 `105000`点、`sum(scores) + kyotaku`）の検証、二重集計防止ロックを実装。
  4. **Firebase Emulator での自動テスト実行**:
     - Rules テスト・Functions テスト（認証移行・正常集計・トビ終了・CPUのみ除外・不正アクセス拒否）を全件パスさせる。
- **完了条件**: Emulator 上の自動テストがすべて成功し、仕様上の不備がないこと。

---

### Phase 2：【優先度：高】`index.html`（Ver.18.5）の新認証・新ルール適合改修
Emulator 検証済みのルール・Functions に合わせて `index.html` を最小差分で改修する。
- **対象ファイル**: `index.html`
- **作業内容**:
  1. **ログイン・認証処理の切り替え**:
     - `loginOrRegisterCloudAccount()` および自動復元処理を Cloud Functions 呼び出し ＋ `signInWithCustomToken()` へ変更し、平文 `passCode` の保存・送信を削除する。
  2. **戦績表示・保存の分離対応**:
     - CPU戦（`solo`）の保存・リセット先を `users/{uid}.localStats` に変更する。
     - オンライン戦績は `profiles/{uid}.stats` から読み取って表示し、戦績画面で旧戦績（`legacyStats`）も閲覧できるようにする。
  3. **オンラインルームの `seatUids` / `memberUids` 対応と終局遷移**:
     - `createNetRoom()`・入室処理・離席/CPU代打処理で `hostUid`・`seatUids`・`memberUids` を常に原子的に同期する。
     - `showFinalStandings()` 実行時に `status: 'finished'` と最終スコア・供託をルームドキュメントへ書き込み、全人間プレイヤーの戦績集計を発火させる。
  4. **チャット親ドキュメント補完とフィードバック一覧削除**:
     - `openFriendChat()` で `chats/{chatRoomId}` の親ドキュメント（`participants: [myUid, targetUid]`）を安全に作成・補完する。
     - `toggleFeedbackAdminView()`・`loadFeedbackListFromCloud()` および「📋 報告一覧を見る」ボタンを削除する。
- **完了条件**: Emulator 環境に接続した `index.html` で、新規登録・既存アカウント移行・CPU戦・オンライン戦・フレンドチャット・ご意見投稿がすべて正常動作すること。

---

### Phase 3：【優先度：中】結合テスト・本番環境への段階デプロイ
- **作業内容**:
  1. Netlify（`作業用` ブランチ）および承認済みドメイン設定を確認する。
  2. Firebase 本番環境へ `firestore.rules` と Cloud Functions v2 をデプロイする。
  3. 実機（iPad / スマホ複数台）で既存アカウント移行・オンライン対局終局・戦績加算・チャットを確認する。
  4. 問題がないことを確認後、`作業用` ブランチを `main` ブランチへマージする。
- **完了条件**: 本番環境で既存ユーザーのデータを損なうことなく新セキュリティ仕様が稼働していること。

---

### Phase 4：【優先度：低〜中】UI/UX 改善と将来的なセキュリティ高度化
- **UI/UX 調整**: iPad・スマホ画面での鳴きボタン・チャット・結果モーダルの視認性微調整。
- **将来課題（セキュリティ強化）**: ホスト端末信頼モデルの改善（参加者全員の終局合意ハッシュ検証やサーバー側進行検証の検討）。
