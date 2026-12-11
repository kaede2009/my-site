# 発見した不具合・改善候補一覧（Ver.18.5 基準）

## 1. 本書の位置づけ
- **対象**: `index.html`（Ver.18.5、約5,500行）、`firestore.rules`、Cloud Functions
- **目的**: Ver.18.5 の実コードと新セキュリティ設計の差分・既存バグを整理し、段階的改修の基準とすること。

---

## 2. セキュリティ・認証に関する課題（重要度：高）

1. **独自ID・平文 `passCode` 認証からの移行**
   - **現状（Ver.18.5）**: Firebase Authentication を使用せず、`users/{userId}` に平文の `passCode` を保存してクライアント側で直接照合している。
   - **課題**: 未認証状態で `users` を読み取れる必要があり、第三者によるパスワード窃取・なりすましが可能。
   - **対応方針**: ログインUI（ID＋合言葉）を維持したまま、Cloud Functions でハッシュ検証＋Firebase Custom Token を発行し、`signInWithCustomToken()` へ移行する。移行時に平文 `passCode` を削除する。

2. **既存 `seats/{seatIdx}` 構造に対するアクセス制御の欠如**
   - **現状（Ver.18.5）**: ホストは各ゲスト専用の個別盤面JSONを `mahjong_rooms/{code}/seats/{seatIdx}` に分けて配信しているが、Security Rules 未整備のため別座席の `seats/{otherSeat}` や `actions`・`join_replies` を他人が読み書きできる状態にある。
   - **対応方針**: `seatUids` と `memberUids` を導入し、`seats/{seatIdx}` および `events` は「ホストまたは `seatUids[seatIdx] == request.auth.uid` の本人」のみ閲覧可能に制限する。

3. **ご意見箱（`feedbacks`）の一般ユーザー向け閲覧機能の削除**
   - **現状（Ver.18.5）**: `toggleFeedbackAdminView()` / `loadFeedbackListFromCloud()` により、一般ユーザーも全投稿一覧を取得・閲覧できる状態になっている。
   - **対応方針**: 既存の `feedbacks` データは管理者確認用に保持したまま、フロントエンドの一覧表示UI・取得処理を削除し、Rules で投稿（`create`）のみ許可・読み取り全面禁止とする。

---

## 3. 戦績データ・集計ロジックに関する課題（重要度：高）

1. **旧 `users/{uid}.stats` のCPU戦・オンライン戦混在問題**
   - **現状（Ver.18.5）**: CPU戦とオンライン戦の結果が区別なく `users/{uid}.stats` に合算されており、過去データから両者を正確に分離できない。
   - **対応方針**: 既存データは `users/{uid}.legacyStats` にアーカイブ保存し、今後は CPU戦を `users/{uid}.localStats`、オンライン戦を `profiles/{uid}.stats`（Cloud Functions 専用更新）へ分離する。

2. **ゲスト参加時のオンライン戦績記録漏れバグ**
   - **現状（Ver.18.5）**: `showFinalStandings()` でホスト（`idx === 0`）のみ `recordMatchStanding()` を実行しており、ゲスト参加プレイヤーの対局数・順位・最高持ち点が記録されていない。
   - **対応方針**: 終局時に `mahjong_rooms/{code}.status` を `'finished'` へ遷移させ、Cloud Functions 側でホスト・ゲスト双方の戦績を一括集計する。

3. **終局ステータス（`finished`）未送信とトビ終了・供託の整合性**
   - **現状（Ver.18.5）**: ルーム状態は `lobby -> playing -> closed` のみで、`finished` への更新処理がない。また、トビ終了（持ち点 `0` 未満）および点数単位の供託（`kyotaku`）を前提とした検証が必要。
   - **対応方針**: `showFinalStandings()` 時に `status: 'finished'`、`scores`、`kyotaku`、`roundResult` を更新し、サーバー側で `sum(scores) + kyotaku == 100000`（四麻）／ `105000`（三麻）およびマイナス点許容で検証する。

4. **ホスト権威モデルにおけるスコア改ざん耐性の限界（将来課題）**
   - **課題**: ホスト端末が盤面進行と最終点数を算出する現行構造上、悪意あるホストによる点数保存則を満たした虚偽スコア送信は完全には防げない。将来課題（Phase 5）として記録する。

---

## 4. チャット・通信同期に関する課題（重要度：中）

1. **フレンドチャット親ドキュメント（`chats/{chatRoomId}`）の `participants` 未作成**
   - **現状（Ver.18.5）**: `chats/{chatRoomId}/messages/{msgId}` に直接メッセージを追加しており、親ドキュメント `chats/{chatRoomId}` の `participants` フィールドを作成する処理がない。
   - **対応方針**: チャット画面オープン時・送信時に親ドキュメント `chats/{chatRoomId}`（`participants: [uid1, uid2]`）を確実に作成・検証し、Rules で参加者2名以外のアクセスを遮断する。また、UIDに `_` が含まれ得るため `chatRoomId` の `_` 分割によるUID復元は行わない。

2. **未ログインユーザー（ローカル仮UID `MJ...`）のオンライン操作扱い**
   - **現状（Ver.18.5）**: クラウドアカウント未ログインでもローカル生成の仮UIDで部屋作成・入室・チャットが可能だが、Firebase Auth 必須化後は `request.auth.uid` が必要になる。
   - **対応方針**: 匿名認証（`signInAnonymously`）を併用するか、オンライン機能利用時にID・合言葉ログインを必須とするかを確定して実装する。

3. **途中切断・CPU代打切り替え時の戦績・座席整合性**
   - **現状（Ver.18.5）**: `replaceDisconnectedGuestWithCpu()` で切断ゲストをCPUへ切り替える際、座席配列と進行状態の同期を誤るとルール違反になる。
   - **対応方針**: 座席更新処理を共通関数化し、`seatUids`・`memberUids`・`seatIsHuman`・`seatNames` を常に1回の `update` で同時更新する。
