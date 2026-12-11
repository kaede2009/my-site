# Firebase連携構造・セキュリティ仕様書（Ver.18.5 適合・確定設計版）

## 1. 概要・基本方針
- **対象プロジェクト**: 三人麻雀 ＆ 四人麻雀 Webアプリケーション（`index.html` Ver.18.5 ベース）
- **使用サービス**: Firebase Authentication / Cloud Firestore / Cloud Functions (v2)
- **基本原則**:
  - 公開（Public）リポジトリのため、APIキー以外の秘密情報・サービスアカウント鍵は一切コミットしない。
  - Ver.18.5 の既存Firestore中継構造（`mahjong_rooms/{code}/seats/{seatIdx}` 等）を維持しつつ、Firestore Security Rules と Cloud Functions で不正操作・覗き見を防止する。
  - **インフラ要件**: Cloud Functions v2 の運用には Firebase **Blaze（従量課金）プラン** が必要（予算アラート設定を推奨）。

---

## 2. 認証方式・アカウント管理設計（確定仕様）

### 2.1 Firebase Auth UID と独自ID（`userId`）の統一
- **オンライン利用時の正式ログイン必須化**:
  - Firebase匿名認証（`signInAnonymously`）は導入しない。
  - オンライン機能（ネット対戦・フレンド・フレンドチャット・ご意見送信）は**正式アカウント（ID・合言葉ログイン済み）を必須**とする。
  - 未ログインユーザー（ローカル仮UID `MJ...`）は、CPU戦・ルール確認・ローカル戦績閲覧などのオフライン機能のみ利用可能とする。
- **UID体系の統一**:
  - Cloud Functions が `admin.auth().createCustomToken(userId)` でトークンを発行することで、すべてのオンライン利用ユーザーにおいて **`request.auth.uid == userId`（完全一致）** の単一UID体系とする。

### 2.2 ログインと新規登録のUI・処理分離
- 現行の1ボタン自動判定（「ログイン / 新規登録」）を廃止し、UI上で**「ログイン」**と**「新規登録」**の導線・フォームを明確に分離する。
- サーバー側も新規登録関数（`registerAccount`）とログイン・移行関数（`loginAccount`）を明確に分離する。

### 2.3 新規アカウント登録フロー（`registerAccount`）
1. クライアントが「新規登録」フォームから `userId`（`^[a-zA-Z0-9_-]{3,16}$`）と合言葉（`passCode`）を Cloud Functions へ送信する。
2. サーバー側の単一 Firestore トランザクション内で `auth_verifiers/{userId}` と旧 `users/{userId}` の両方を取得し、**どちらも未存在であること**を確認する（どちらか一方でも存在する場合は登録を拒否し、既存IDの乗っ取り・上書きを防止）。
3. 同一トランザクション内で以下3ドキュメントを原子的に作成する：
   - `auth_verifiers/{userId}`：ソルト付きパスコードハッシュ、ソルト、連続失敗回数（`0`）、ロックアウト期限（`null`）、作成日時
   - `users/{userId}`：初期設定、`friends: []`、`localStats` 初期値、作成日時（平文 `passCode` は保存しない）
   - `profiles/{userId}`：`displayName`（初期値は `userId`）、`stats` 初期値（すべて `0`）、作成日時
4. トランザクション確定後、`admin.auth().createCustomToken(userId)` を発行してクライアントへ返却し、クライアント側で `signInWithCustomToken(token)` を実行する。
5. **同時実行時の競合制御と途中失敗時のリカバリ**:
   - 同じ `userId` に対して複数の新規登録リクエストが同時に実行された場合、Firestore トランザクションの排他制御により**先着の1件のみが成功**し、後続リクエストは重複エラーで確実に拒否される。
   - Firestore 作成の途中で障害が発生した場合はトランザクション全体が自動ロールバックされ、半端なデータは残らない。
   - トランザクション確定後の通信切断等でクライアントがトークンを受け取れなかった場合は、「ログイン」フォームから同じID・合言葉を入力することで作成済みの `auth_verifiers/{userId}` による検証が通り、Custom Token が発行される。

### 2.4 ログインおよび既存アカウント移行フロー（`loginAccount`）
1. クライアントが「ログイン」フォームから `userId` と合言葉を Cloud Functions へ送信する。
2. サーバー側で `auth_verifiers/{userId}` を確認する：
   - **既に `auth_verifiers/{userId}` が存在する場合（通常ログイン）**：ソルト付きハッシュを検証する。
   - **`auth_verifiers/{userId}` が未存在で、旧 `users/{userId}` が存在する場合（既存アカウント移行）**：旧 `users/{userId}.passCode` と照合する。一致した場合のみ、`auth_verifiers/{userId}` を新規作成し、旧 `users/{userId}.stats` を `users/{userId}.legacyStats` へ退避したうえで、平文 `passCode` と旧 `stats` フィールドを削除する。
3. 検証成功時、`admin.auth().createCustomToken(userId)` を発行し、クライアントで `signInWithCustomToken(token)` を実行する。

### 2.5 認証セキュリティ要件
- **ハッシュ化保存**: パスコードはサーバー側でソルト付きハッシュ化し、クライアントからアクセス不可の `auth_verifiers/{userId}` に保存する。
- **試行回数制限・レート制限**: `auth_verifiers/{userId}` の連続失敗回数ロックアウトおよび IP / App Check 単位のレート制限を適用する。
- **アカウント列挙防止**: ログイン失敗時はID未存在・パスコード不一致を区別しない共通エラーメッセージと均一応答時間を返す。新規登録時のID重複エラー悪用に対してもレート制限と App Check を必須とする。
- **不正利用防止**: App Check 連携により、正規アプリ以外からの Custom Token 発行リクエストを遮断する。

---

## 3. Firestore コレクション構成と権限一覧

| パス | 用途 | クライアント閲覧 (`read`) | クライアント書込 (`write`) | 備考 |
|---|---|---|---|---|
| `users/{uid}` | 本人専用データ（設定・フレンド・旧戦績・CPU戦績） | 本人のみ (`get`のみ、`list`禁止) | 本人のみ（`legacyStats` は初回移行後変更・削除不可） | 平文 `passCode` およびオンライン用 `stats` の保存禁止 |
| `profiles/{uid}` | 公開プロフィール・オンライン対局戦績 | ログイン済みユーザー（`get`のみ、`list`禁止） | 本人のみ `displayName` 等を更新可 | `stats` の更新は Cloud Functions (Admin SDK) 専用 |
| `mahjong_rooms/{code}` | オンライン対局ルーム公開状態・座席管理 | ログイン済みユーザー（`get`のみ、`list`禁止） | ホストのみ作成・更新可 | 4桁部屋コード。非公開手牌・山牌・`stateJson` の保存禁止 |
| `mahjong_rooms/{code}/seats/{seatIdx}` | 各ゲスト専用の個別盤面状態（`stateJson`） | ホストまたは該当座席の人間プレイヤー (`seatUids[seatIdx] == auth.uid`) | ホストのみ (`create`/`update`/`delete`) | 他席のプレイヤーは閲覧不可 |
| `mahjong_rooms/{code}/seats/{seatIdx}/events/{eventId}` | カットイン・ロビー・対局中チャット通知 | ホストまたは該当座席の人間プレイヤー | ホストが作成、対象座席プレイヤーまたはホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/actions/{actionId}` | 入室要求・打牌・鳴き・和了アクション | ホストのみ | ログイン済みユーザー（入室要求）または着席メンバーが作成可、ホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/join_replies/{targetUid}` | 入室可否・割り当て座席の応答 | 対象ユーザー (`targetUid == auth.uid`) またはホスト | ホストが作成・更新、対象ユーザーまたはホストが削除可 | `uid` キーで管理 |
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `participants` に含まれる2名のみ（未存在確認用 `get` のみ許可） | **`create` のみ**認証済み本人が `participants`（2名）に含まれる場合可 | **`update`・`delete` は全面禁止**（`participants` 不変） |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | 親 `chats/{chatRoomId}` の `participants` 2名のみ | `participants` 2名のみ作成可（`senderUid == auth.uid` 必須） | `update`・`delete` 不可 |
| `feedbacks/{feedbackId}` | ご意見・バグ報告 | **全面禁止** | ログイン済みユーザーのみ作成可 | 閲覧・管理は Firebase コンソール専用 |
| `auth_verifiers/{userId}` | パスコードハッシュ・試行回数管理 | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |
| `match_results/{code}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 4. オンライン対局（`mahjong_rooms`）の座席管理と公開範囲

### 4.1 `seatUids`・`memberUids`・`initialSeatUids` の役割と整合性ルール
ルームドキュメント直下に以下の座席管理フィールドを保持する。

1. **`seatUids`（現在の着席状態・アクセス制御用／長さ4の配列）**:
   - 各座席（インデックス `0`〜`3`）に**現在着席している人間プレイヤーのUID**を保持する。空き席およびCPU席（初期CPUおよび途中切断によりCPU代打へ切り替わった席を含む）は `null` とする。
   - `seatUids[0]` は常に `hostUid` と一致させる。
   - 同一UIDの重複着席を禁止する。
   - Security Rules における `seats/{seatIdx}`・`events` の閲覧権限判定にはこの `seatUids` を使用する（切断してCPU代打に切り替わった座席のリアルタイム盤面は以降のアクセス対象から外れる）。
2. **`memberUids`（現在の参加人間UID集合）**:
   - `seatUids` に含まれる非 `null` のUID集合と常に一致させる（ホストによる原子的更新で維持）。
3. **`initialSeatUids`（対局開始時の座席とUID対応・戦績集計用／長さ4の配列）**:
   - ホストがルーム状態を `lobby` から `playing` へ遷移させる瞬間に確定し、**対局開始時点の各座席（`0`〜`3`）とUIDの対応**を保存する。
   - 記述例：
     ```json
     "initialSeatUids": [
       "UID_A",
       "UID_B",
       "UID_C",
       null
     ]
     ```
   - **対局中は一切変更しない**（`playing` 状態への遷移時に設定された後、Security Rules で `initialSeatUids` の書き換えを禁止する）。
   - 対局中にゲストが切断して `seatUids[idx]` が `null`（CPU代打）に変わっても、`initialSeatUids[idx]` には元のプレイヤーUIDが保持されるため、対局終了時に元の人間プレイヤーを特定して成績を記録できる。

### 4.2 ルーム直下に公開してよいデータ・禁止データ
- **公開許可フィールド**: `roomCode`, `status`, `hostUid`, `playerCount`, `gameMode`, `seatUids`, `memberUids`, `initialSeatUids`, `seatNames`, `seatIsHuman`, `seatProfilesJson`（公開戦績・名前のみ）, `hostHeartbeat`, `scores`, `kyotaku`, `roundResult`（終局時）, `createdAt`, `updatedAt`, `finishedAt`, `closedAt`
- **保存禁止フィールド**: 他プレイヤーの手牌（`hands`, `myHand`, `playerHands`）、山牌（`wall`, `deck`）、裏ドラ表示牌（`uraInds`）、および個別盤面JSON（`stateJson`）。これらは必ず対象プレイヤー限定の `seats/{seatIdx}` にのみ書き込む。

### 4.3 ステータス遷移 (`status`)
- `lobby` → `playing`（ホストのみ。この遷移時に `initialSeatUids` を確定保存し、以降は変更不可とする）
- `playing` → `finished`（ホストのみ。終局確定時に `scores`・`kyotaku`・`roundResult` を同時に記録）
- `lobby` / `playing` / `finished` → `closed`（ホストのみ）
- **禁止**: `finished` から `playing` や `lobby` への巻き戻しは禁止。

---

## 5. 戦績データの3層分離と集計仕様

### 5.1 戦績データ構造
| 保存先 | 対象データ | 更新主体 | 保持項目 |
|---|---|---|---|
| `users/{uid}.legacyStats` | 移行前の旧 `users/{uid}.stats`（CPU・オンライン混在アーカイブ） | 初回移行処理のみ（以降は変更・削除不可） | `matches`, `ranks`, `highScore`, `yakumanLog`, `bestHand` |
| `users/{uid}.localStats` | 今後のソロプレイ（CPU戦）戦績 | 本人クライアント | `matches`, `ranks`, `highScore`, `yakumanCount`, `yakumanLog`, `bestHand`, `updatedAt` |
| `profiles/{uid}.stats` | 今後のオンライン対局戦績（ホスト・ゲスト共通） | **Cloud Functions 専用**（クライアント更新禁止） | `gamesPlayed`, `firstPlaceCount`, `totalScore`, `ranks`, `highScore`, `updatedAt` |

### 5.2 `kyotaku` の単位と点数保存則（初期持ち点設定は【未確定】）
- **Ver.18.5 実装確認済みの `kyotaku` 仕様**:
  - `kyotaku` は供託本数ではなく、**「供託点数そのもの（1000点単位の整数）」**として保持・精算される（リーチ時に `scores[seat] -= 1000; kyotaku += 1000;`、和了時に `scores[winner] += totalPts + kyotaku;`）。
  - データ形式：`0` 以上の整数（`kyotaku % 1000 === 0`）。
- **点数保存則の検証設計（初期持ち点オプション【未確定】への配慮）**:
  - `scores` の各要素は有限整数とし、**トビ終了によるマイナス点（箱下）を許容**する（範囲: `[-500000, 500000]`）。
  - 現時点では固定値（四麻 `100000`・三麻 `105000`）のみをハードコードする前提にはせず、ルーム作成時に初期持ち点を変更できる選択肢があるかを実コードで確認する。
  - 初期持ち点設定が存在する場合は、ルーム保存値（例：`initialScore`）から総和基準値（`initialScore * playerCount`）を動的に算出し、`sum(scores) + kyotaku === expectedTotalScore` で検証する設計とする（オプションが存在しない場合のみ標準値：四麻 `100000` / 三麻 `105000` を基準とする）。

### 5.3 Cloud Functions (`recordOnlineMatchStats`) 集計ルール
- **トリガー**: `mahjong_rooms/{code}` の `onDocumentUpdated`（`before.status === 'playing'` かつ `after.status === 'finished'`）
- **集計対象および途中切断プレイヤーの扱い（確定仕様）**:
  - `initialSeatUids` に含まれる非 `null` の人間プレイヤー数を確認する。
  - **人間1名＋CPUのみ**（非 `null` 要素数が `1` 以下）の場合：オンライン戦績の集計対象外とし、`match_results/{code}` にスキップ記録を残して終了する。
  - **人間2名以上**（非 `null` 要素数が `2` 以上）の場合：集計対象とする。
  - **途中切断時の成績記録**：対局中にゲストが切断して `seatUids[idx]` が `null`（CPU代打）へ切り替わった場合でも、`initialSeatUids[idx]` に記録された元の人間プレイヤーのUIDを参照し、該当座席（`idx`）の最終点数（`scores[idx]`）と順位を `profiles/{uid}.stats` に記録する。
  - `match_results/{code}` をトランザクション内で確認・作成し、二重集計を防止する。
- **既知の将来課題**: ホスト権威モデルにおける虚偽スコア送信防止は Phase 5 の将来課題として残す。

---

## 6. フレンドチャット（`chats`）仕様と Lazy Migration（確定設計）

### 6.1 採用方針：Lazy Migration（チャット画面オープン時の段階移行）
旧形式のチャット履歴（親ドキュメント `chats/{chatRoomId}` が未存在で、配下の `chats/{chatRoomId}/messages` にのみデータが存在する状態）については、**Lazy Migration（ユーザーが該当チャットを開いたタイミングで新形式へ移行する方式）**を採用する。

### 6.2 移行判定・重複防止・旧データ保全ルール
1. **UID分割の禁止**:
   - アカウントIDに `_` が含まれ得るため（`^[a-zA-Z0-9_-]{3,16}$`）、`chatRoomId` を `_` で分割してUIDを推測・復元する実装は行わない。
   - 親ドキュメントに設定する `participants` は、必ず**現在ログイン中の自分のUID（`myUid`）**と、**チャット画面を開いた相手ユーザーのUID（`targetUid`）**のペア（`[myUid, targetUid]`）から生成する。
2. **旧形式判定と重複移行防止（冪等性）**:
   - チャット画面を開いた際、まず `getDoc(doc(db, 'chats', chatRoomId))` で親ドキュメントの存在および `participants` 配列の有無を確認する。
   - **既に親ドキュメント（`participants` 付き）が存在する場合**：移行済み（新形式）と判定し、移行処理はスキップしてそのままメッセージ購読へ進む（重複移行の防止）。
   - **親ドキュメントが存在しない場合**：旧形式（未移行）と判定し、`setDoc(doc(db, 'chats', chatRoomId), { participants: [myUid, targetUid], migratedAt: serverTimestamp(), createdAt: serverTimestamp() })`（`merge` なし・新規作成専用）を実行して親ドキュメントを作成する。
   - 2人が同時にチャットを開いて片方が先に作成完了した場合は、`permission-denied` を捕捉したうえで再度 `getDoc` を実行し、作成済みドキュメントを確認して正常続行する。
3. **移行失敗時の旧データ保全（非破壊保証）**:
   - 移行処理は「親ドキュメント `chats/{chatRoomId}` の新規作成（`create`）」のみを行い、配下の既存サブコレクション `chats/{chatRoomId}/messages` に対する削除・上書き・移動は一切行わない。
   - そのため、ネットワークエラーや権限エラー等で親ドキュメントの作成に失敗した場合でも、**既存のチャット履歴（`messages`）は一切失われずそのまま保持される**。
   - 失敗時はメッセージ購読を開始せずエラー表示・再試行導線を提示し、次回チャットを開いた際に再度 Lazy Migration が試行される。
4. **旧 `messages` 実データ構造の確認前提**:
   - 移行後に既存メッセージを表示する際、旧 `messages` ドキュメント内のフィールド名（送信者UID・本文・タイムスタンプ等）が新 Rules と互換性があるか実データ・実コードで確認したうえで実装する。

### 6.3 Security Rules との整合性
- **`chats/{chatRoomId}`**:
  - `allow get`: 認証済み本人が `resource == null`（未存在確認時）または `request.auth.uid in resource.data.participants` の場合のみ許可（`list` は禁止）。
  - `allow create`: 認証済み本人が `request.resource.data.participants`（長さ2・重複なし・文字列配列）に含まれており、他フィールドが想定スキーマ通りである場合のみ許可。
  - `allow update, delete`: **全面禁止（`if false`）** とし、`participants` の後からの改ざん・削除を防止。
- **`chats/{chatRoomId}/messages/{msgId}`**:
  - `allow read`: 親ドキュメント `chats/{chatRoomId}` の `participants` に `request.auth.uid` が含まれる場合のみ許可。
  - `allow create`: 親ドキュメントの `participants` に `request.auth.uid` が含まれ、かつ `request.resource.data.senderUid == request.auth.uid` である場合のみ許可（`update`・`delete` 禁止）。
