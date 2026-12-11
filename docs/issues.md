# 発見した不具合・改善候補一覧（Ver.18.5 基準）

## 1. 本書の位置づけ
- **対象**: `index.html`（Ver.18.5）、`firestore.rules`、Cloud Functions
- **目的**: Ver.18.5 の実コードと確定した新セキュリティ設計の差分・残存確認事項・既存バグを整理すること。

---

## 2. セキュリティ・認証に関する課題（重要度：高）

1. **独自ID・平文 `passCode` 認証からの移行と「ログイン／新規登録」UI分離（方針確定済み）**
   - **現状（Ver.18.5）**: Firebase Authentication を使用せず、`users/{userId}` に平文 `passCode` を保存してクライアント側で直接照合している。また、ログインと新規登録が1ボタンで自動分岐する構造になっている。
   - **対応方針（確定）**:
     - UI上で「ログイン」と「新規登録」の導線を明確に分離する。
     - Cloud Functions で新規登録関数（トランザクションでのID重複確認・同時実行競合制御・初期作成）とログイン関数（ハッシュ検証・旧アカウント移行＋平文削除）を分離し、Firebase Custom Token（`request.auth.uid == userId`）を発行する。

2. **未ログインユーザー（仮UID `MJ...`）のオンライン利用制限（方針確定済み）**
   - **現状（Ver.18.5）**: クラウドアカウント未ログインでもローカル生成の仮UIDでネット対戦・フレンドチャットを利用できる。
   - **対応方針（確定）**: 匿名認証は導入せず、オンライン対戦・フレンド・チャット利用時は正式ログイン（ID・合言葉）を必須とし、未ログイン時はCPU戦等のローカル機能のみ利用可能とする。

3. **既存 `seats/{seatIdx}` 構造に対するアクセス制御と `initialSeatUids` 整合性保証（方針確定済み）**
   - **現状（Ver.18.5）**: ホストは各ゲスト専用の個別盤面JSONを `mahjong_rooms/{code}/seats/{seatIdx}` に分けて配信しているが、Security Rules 未整備のため別座席の `seats/{otherSeat}` や `actions`・`join_replies` を他人が読み書きできる状態にある。
   - **対応方針（確定）**: `seatUids`・`memberUids`・`initialSeatUids` を導入し、Security Rules で `lobby -> playing` 遷移時の `initialSeatUids == seatUids` 完全一致、重複・不正UID拒否、対局開始後の `initialSeatUids` 変更禁止を強制する。

4. **ご意見箱（`feedbacks`）の一般ユーザー向け閲覧機能の削除（方針確定済み）**
   - **現状（Ver.18.5）**: `toggleFeedbackAdminView()` / `loadFeedbackListFromCloud()` により、一般ユーザーも全投稿一覧を取得・閲覧できる状態になっている。
   - **対応方針（確定）**: 既存の `feedbacks` データは管理者確認用に保持したまま、フロントエンドの一覧表示UI・取得処理を削除し、Rules で投稿（`create`）のみ許可・読み取り全面禁止とする。

---

## 3. 戦績データ・集計ロジックに関する課題（重要度：高）

1. **旧 `users/{uid}.stats` のCPU戦・オンライン戦混在問題（方針確定済み）**
   - **現状（Ver.18.5）**: CPU戦とオンライン戦の結果が区別なく `users/{uid}.stats` に合算されており、過去データから両者を正確に分離できない。
   - **対応方針（確定）**: 既存データは `users/{uid}.legacyStats` に読み取り専用アーカイブとして保存し、今後は CPU戦を `users/{uid}.localStats`、オンライン戦を `profiles/{uid}.stats`（Cloud Functions 専用更新）へ分離する。

2. **ゲスト参加時のオンライン戦績記録漏れバグ ＆ `initialSeatUids` による途中切断プレイヤーの成績記録（方針確定済み）**
   - **現状（Ver.18.5）**: `showFinalStandings()` でホスト（`idx === 0`）のみ `recordMatchStanding()` を実行しており、ゲストの対局数・順位・最高持ち点が記録されていない。また、ゲスト切断後にCPU代打へ切り替わると元のプレイヤーUIDが失われる。
   - **対応方針（確定）**: 対局開始時（`playing` 遷移時）に `initialSeatUids`（長さ4配列、例：`["UID_A", "UID_B", "UID_C", null]`）を保存して対局中不変とし、終局時（`status: 'finished'`）に Cloud Functions 側で `initialSeatUids` を参照して元の人間プレイヤー全員（2名以上の対局）の最終席の点数・順位を記録する。

3. **初期持ち点オプションの有無確認と点数保存則の動的計算（【未確定・確認待ち】）**
   - **現状（Ver.18.5）**: ルーム状態は `lobby -> playing -> closed` のみで `finished` 更新処理がない。`kyotaku` は供託点数そのもの（1000点単位の整数）で保存されている。
   - **未確定課題**: ルーム作成時に初期持ち点を変更できるオプションが存在するかが未確認のため、固定値（四麻 `100000` / 三麻 `105000`）を前提とせず、ルーム設定値（例：`initialScore`）に応じて総和基準値（`initialScore * playerCount`）を動的に計算・検証できる設計にすべきかコード確認のうえ決定する。

4. **ホスト権威モデルにおけるスコア改ざん耐性の限界（将来課題）**
   - **課題**: ホスト端末が最終点数を算出する構造上、悪意あるホストによる点数保存則を満たした虚偽スコア送信は完全には防げないため、将来課題（Phase 5）として残す。

---

## 4. チャット・通信同期に関する課題（重要度：中）

1. **フレンドチャット親ドキュメント（`chats/{chatRoomId}`）の Lazy Migration 実装と旧 `messages` 実構造調査（移行方式確定・実データ確認待ち）**
   - **現状（Ver.18.5）**: `chats/{chatRoomId}/messages/{msgId}` に直接メッセージを追加しており、親ドキュメント `chats/{chatRoomId}` が存在しない。またアカウントIDに `_` が許可されているため、`chatRoomId` の `_` 分割によるUID復元は不可。
   - **対応方針（確定）**: **Lazy Migration** を採用する。Security Rules で `allow get` に `resource == null` を許可して未存在親ドキュメントの確認を可能にし、未存在時のみ `create` で `participants: [myUid, targetUid]`（`chatRoomId` との文字列連結一致・相手実在検証付き）を作成する。失敗時は既存 `messages` を一切破壊・削除せず保持する。
   - **残存確認事項（実コード・実DB確認待ち）**:
     1. 旧 `chats/{chatRoomId}/messages` ドキュメント内の実際のフィールド名・型（送信者UID・本文・タイムスタンプ・その他メタ情報）。
     2. チャット相手がフレンド登録済みユーザーに限定される仕様か（Rules で `friends` 配列照合を入れるべきか）。
