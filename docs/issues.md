# 発見した不具合・改善候補一覧（Ver.18.5 基準）

## 1. 本書の位置づけ
- **対象**: `index.html`（Ver.18.5）、`firestore.rules`、Cloud Functions
- **目的**: Ver.18.5 の実コードと確定した新セキュリティ設計の差分・既存バグ・確認結果を整理すること。

---

## 2. セキュリティ・認証に関する課題（重要度：高）

1. **独自ID・平文 `passCode` 認証からの移行と「ログイン／新規登録」UI分離（方針確定済み）**
   - **現状（Ver.18.5）**:
     - Firebase Authentication を使用せず、Firestore の `users/{userId}` に平文 `passCode` を保存してクライアント側で直接照合している。
     - ブラウザの `localStorage` キー `mahjong_cloud_auth_v1`（`CLOUD_AUTH_KEY`）にも `{ userId, passCode }` が平文（JSON）で保存されており、自動セッション復元等で参照されている。
     - ログインと新規登録が1ボタンで自動分岐する構造になっている。
   - **対応方針（確定）**:
     - UI上で「ログイン」と「新規登録」の導線を明確に分離する。
     - Cloud Functions で新規登録関数（`registerAccount`：トランザクションでのID重複確認・同時実行競合制御・`migrated: true` 付き初期作成）とログイン・移行関数（`loginAccount`：ハッシュ検証・旧アカウント移行＋Firestore上の平文 `passCode` 削除・未移行アカウントに対する試行回数制限・未存在ID/不一致/ロック中の同一エラー応答統一）を分離し、Firebase Custom Token（`request.auth.uid == userId`）を発行する。
     - **旧 `localStorage` 認証情報の安全移行と削除ルール**:
       - Firebase Auth 移行後の初回ログイン・既存アカウント移行時には、端末内の `mahjong_cloud_auth_v1`（`{ userId, passCode }`）を移行用認証情報として利用する。
       - **サーバー側での認証・アカウント移行処理および `signInWithCustomToken` がすべて成功した後にのみ**、旧 `localStorage` データ（`mahjong_cloud_auth_v1`）を削除する（**移行成功前は絶対に削除しない**）。
       - 移行完了後、および新規登録・通常ログイン以降は、`localStorage` を含むクライアントストレージへ平文 `passCode` を一切保存しない。
   - **将来のセキュリティ強化課題（保留事項）**:
     - ID単位のロックアウトに加え、IPハッシュ単位での大量試行制限（`rate_limits` コレクション等）は Phase 1 では保留とし、将来のセキュリティ強化課題として扱う。

2. **未ログインユーザー（仮UID `MJ...`）のオンライン利用制限（方針確定済み）**
   - **現状（Ver.18.5）**: クラウドアカウント未ログインでもローカル生成の仮UID（`MJ` + 英数字6桁）でネット対戦・フレンドチャットを利用できる。
   - **対応方針（確定）**: 匿名認証は導入せず、オンライン対戦・フレンド・チャット利用時は正式ログイン（ID・合言葉）を必須とし、未ログイン時はCPU戦等のローカル機能のみ利用可能とする。

3. **既存 `seats/{seatIdx}` 構造に対するアクセス制御の欠如（方針確定済み）**
   - **現状（Ver.18.5）**: ホストは各ゲスト専用の個別盤面JSONを `mahjong_rooms/{code}/seats/{seatIdx}` に分けて配信しているが、Security Rules 未整備のため別座席の `seats/{otherSeat}` や `actions`・`join_replies` を他人が読み書きできる状態にある。
   - **対応方針（確定）**: `seatUids`・`memberUids`・`initialSeatUids` を導入し、`seats/{seatIdx}`・`events`・`join_replies` のアクセスを正当な座席本人・対象ユーザーに限定する。`playing` 以降は `seatUids`・`memberUids`・`initialSeatUids` の変更を全面禁止し、CPU代打切り替えは `seatIsHuman` の更新で表現する。

4. **ご意見箱（`feedbacks`）の一般ユーザー向け閲覧機能の削除（方針確定済み）**
   - **現状（Ver.18.5）**: `toggleFeedbackAdminView()` / `loadFeedbackListFromCloud()` により、一般ユーザーも全投稿一覧を取得・閲覧できる状態になっている。
   - **対応方針（確定）**: 既存の `feedbacks` データは管理者確認用に保持したまま、フロントエンドの一覧表示UI・取得処理を削除し、Rules で投稿（`create`）のみ許可・読み取り全面禁止とする。

---

## 3. 戦績データ・集計ロジックに関する課題（重要度：高）

1. **旧 `users/{uid}.stats` のCPU戦・オンライン戦混在問題（方針確定済み）**
   - **現状（Ver.18.5）**: CPU戦とオンライン戦の結果が区別なく `users/{uid}.stats` に合算されており、過去データから両者を正確に分離できない。
   - **対応方針（確定）**: 既存データは `users/{uid}.legacyStats` に読み取り専用アーカイブとして保存し、今後は CPU戦を `users/{uid}.localStats`、オンライン戦を `profiles/{uid}.stats`（Cloud Functions 専用更新）へ分離する。

2. **ゲスト側の終局戦績保存漏れバグ ＆ `initialSeatUids` による全人間プレイヤー一括集計（Ver.18.5 実コード照合結果反映）**
   - **現状（Ver.18.5 実コード確認結果）**:
     - 終局処理 `showFinalStandings()` 内の `recordMatchStanding(myRank, scores[0])` がホスト端末（座席 `0`）でのみ実行され、ゲスト端末へは表示用の `modalData` のみが送信されるため、ゲスト側（`mySeat > 0`）の通算対局数・順位内訳・最高持ち点が一切記録されない。
     - **Ver.18.5 `index.html` との互換性問題（Phase 1 コード照合で特定）**:
       1. `startNetMatchAsHost()` では `status: 'playing'` への更新を行っているが、`initialSeatUids`・`seatUids` の保存が未実装である。
       2. `showFinalStandings()` では画面表示とローカル戦績記録のみを行っており、Firestore の `mahjong_rooms/{code}` に対する `status: 'finished'`、最終 `scores`、供託点数 `kyotaku` の保存が未実装である。
       3. このため、Phase 1 でバックエンド（`firestore.rules` / Cloud Functions `recordOnlineMatchStats`）を構築しただけでは `playing -> finished` トリガーが発生せず、**Phase 2 における `index.html` の上記2箇所の最小限改修が完了して初めてオンライン戦績集計全体が完成する**。
   - **対応方針（確定）**:
     - Phase 1 では CPU混在対局（人間1名〜`playerCount`名、CPU席 `null`）を許容しつつ、`initialSeatUids`（不変）と `seatIsHuman`（途中切断時 `false` 更新）を分離したバックエンド基盤と Emulator テストを先行完了させる。
     - Phase 2 で `index.html` の `startNetMatchAsHost()`（`initialSeatUids` / `seatUids` 保存）と `showFinalStandings()`（ホストによる `status: 'finished'`・最終 `scores`・`kyotaku` 保存、およびクライアント側オンライン戦績個別保存の廃止）を実装する。

3. **点数保存則の固定基準確定・同点順位仕様・終局ステータス（`finished`）遷移（コード調査確定）**
   - **調査結果と対応方針（確定）**:
     - 初期持ち点変更オプションは存在せず、**四麻 25,000点（総和 `100,000`）・三麻 35,000点（総和 `105,000`）の完全固定値**であることが確定した。
     - オーラス流局等で供託を残したまま終局するケースでも、`sum(scores) + kyotaku === 100000`（三麻 `105000`）の点数保存則は成立する。
     - **同点順位の仕様（コード照合確定）**: `index.html` の現行コードでは得点のみで降順ソートしており、JavaScript の安定ソート仕様により元の座席順（`0 -> 1 -> 2 -> 3`）が維持される挙動（明示的な `dealerIdx` 優先ではない）であるため、Cloud Functions 側も同一仕様（`b.score - a.score || a.seatIdx - b.seatIdx`）に統一した。

4. **ホスト権威モデルにおけるスコア改ざん耐性の限界（将来課題）**
   - **課題**: ホスト端末が最終点数を算出する構造上、悪意あるホストによる点数保存則を満たした虚偽スコア送信は完全には防げないため、将来課題（Phase 5）として残す。

---

## 4. チャット・通信同期に関する課題（重要度：中）

1. **フレンドチャット親ドキュメント（`chats/{chatRoomId}`）の Lazy Migration、`chatRoomId` 衝突対策、および旧データ構造の整理（Phase 0 完了・方針確定済み）**
   - **現状（Ver.18.5）**: `chats/{chatRoomId}/messages/{msgId}` に直接メッセージを追加しており、親ドキュメント `chats/{chatRoomId}` が存在しない。またアカウントIDに `_` が許可されている（`^[a-zA-Z0-9_-]{3,16}$`）ため、UIDを `_` で連結すると `["a_b", "c"]` と `["a", "b_c"]` がどちらも `"a_b_c"` となり衝突する。
   - **コード調査で確定した現行構造**:
     1. **`messages/{msgId}` の保存フィールド**: `senderUid`（string）、`senderName`（string）、`text`（string）、`createdAt`（Timestamp）、`inviteRoomCode`（string, 任意・4桁部屋番号）。
     2. **旧 `chatRoomId` 生成式**: `[uidA, uidB].sort().join('_')` で生成されている。
     3. **仮UID混在**: 未ログイン時の仮UID（`MJ` + 英数字6桁）が `senderUid` に入った過去メッセージが存在する。
     4. **`users/{uid}.friends` の構造**: UID文字列配列ではなく、戦績キャッシュを含む**オブジェクト配列**（`[{ uid, name, matches, ranks, highScore, bestHand, updatedAt }, ...]`）で保存されている。
   - **対応方針（確定）**:
     - `participants` を辞書順昇順（`[uidA, uidB].sort()`）で統一したうえで、UIDに使用できない区切り文字 `~`（チルダ）で連結して `chatRoomId` を生成する（`"a_b~c"` と `"a~b_c"` に分離）。
     - **Lazy Migration** を採用し、チャット画面を開いた際に親ドキュメント未存在（旧形式）を判定した場合のみ、ソート済み `participants` を持つ親ドキュメントを新規作成（`create`）する。Rules 側では未存在時の `get` 許可、ソート済み `participants`（`p[0] < p[1]`）と `(p[0] + '~' + p[1]) == chatRoomId` の一致検証、双方の `profiles` 実在確認、`update`/`delete` 禁止を強制し、失敗時も旧 `messages`（例：`chats/alice_bob/messages`）を移動・削除せず非破壊で保全する。
   - **Phase 0 実データ確認結果と後方互換方針（完了）**:
     - **ルートコレクション（`users` / `chats`）**: Firebase Console にて対象プロジェクト（`majong-online` / `(default)`）の Firestore を確認した結果、ルートコレクション一覧に `users` および `chats` は存在せず、親ドキュメント単位で **0件** であることを確認した。
     - **旧形式メッセージサブコレクション（`chats/{chatRoomId}/messages`）**: コンソール上で個別展開しての中身確認を行っていないため **未確認** とする（安全側で未確認扱い）。
     - **後方互換設計の維持**: サブコレクション配下の旧データ残存可能性および端末 `localStorage`（`mahjong_cloud_auth_v1`）の旧認証情報残存可能性を考慮し、後方互換設計（旧認証情報移行およびチャット Lazy Migration・旧 `messages` 非破壊保全）は安全策として設計通りに維持する。
