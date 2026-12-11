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
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `resource == null`（未存在確認 `get` のみ）または `participants` 2名（`list`禁止） | **`create` のみ**本人含む2名・`chatRoomId` 一致・相手実在時のみ可 | **`update`・`delete` は全面禁止**（`participants` 不変） |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | 親 `chats/{chatRoomId}` の `participants` 2名のみ | `participants` 2名のみ作成可（`senderUid == auth.uid` 必須） | `update`・`delete` 不可 |
| `feedbacks/{feedbackId}` | ご意見・バグ報告 | **全面禁止** | ログイン済みユーザーのみ作成可 | 閲覧・管理は Firebase コンソール専用 |
| `auth_verifiers/{userId}` | パスコードハッシュ・試行回数管理 | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |
| `match_results/{code}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 4. オンライン対局（`mahjong_rooms`）の座席管理と整合性検証

### 4.1 `seatUids`・`memberUids`・`initialSeatUids` の役割
1. **`seatUids`（現在の着席状態・アクセス制御用／長さ4の配列）**:
   - 各座席（インデックス `0`〜`3`）に**現在着席している人間プレイヤーのUID**を保持する。空き席およびCPU席（初期CPUおよび途中切断によりCPU代打へ切り替わった席を含む）は `null` とする。
   - Security Rules における `seats/{seatIdx}`・`events` の閲覧権限判定に使用する。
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

### 4.2 `initialSeatUids` の整合性検証（Security Rules 仕様）
Firestore Security Rules において、以下の条件をすべて強制する。

1. **`lobby` → `playing` 遷移時の完全一致保証**:
   - `resource.data.status == 'lobby' && request.resource.data.status == 'playing'` の更新時、以下を必須条件とする：
     - `request.resource.data.initialSeatUids == request.resource.data.seatUids`（遷移時点の `seatUids` と完全一致）
     - `request.resource.data.initialSeatUids is list && request.resource.data.initialSeatUids.size() == 4`
     - `request.resource.data.initialSeatUids[0] == resource.data.hostUid`（0番席はホスト本人）
2. **UIDの重複禁止・不正UID混入防止**:
   - `seatUids` および `initialSeatUids` の各要素 `s`（インデックス `0`〜`3`）は、`s == null` または以下のすべてを満たす有効な登録済みユーザーUIDであること：
     - `s is string && s.matches('^[a-zA-Z0-9_-]{3,16}$')`（ID形式制約）
     - `exists(/databases/$(database)/documents/profiles/$(s))`（存在するアカウントのUIDであること）
   - **重複禁止**：非 `null` 要素の重複を禁止する（`(seatUids.removeAll([null])).toSet().size() == (seatUids.removeAll([null])).size()`）。
   - `memberUids` との一致：`(request.resource.data.seatUids.removeAll([null])).toSet() == request.resource.data.memberUids.toSet()`。
3. **対局開始後の変更不可保証**:
   - `resource.data.status != 'lobby'`（`playing`・`finished`・`closed`）におけるすべての `update` で、`request.resource.data.initialSeatUids == resource.data.initialSeatUids` を必須とし、対局開始後の書き換え・削除・要素改変を全面禁止する。

### 4.3 ルーム直下に公開してよいデータ・禁止データ
- **公開許可フィールド**: `roomCode`, `status`, `hostUid`, `playerCount`, `gameMode`, `seatUids`, `memberUids`, `initialSeatUids`, `seatNames`, `seatIsHuman`, `seatProfilesJson`（公開戦績・名前のみ）, `hostHeartbeat`, `scores`, `kyotaku`, `roundResult`（終局時）, `createdAt`, `updatedAt`, `finishedAt`, `closedAt`
- **保存禁止フィールド**: 他プレイヤーの手牌（`hands`, `myHand`, `playerHands`）、山牌（`wall`, `deck`）、裏ドラ表示牌（`uraInds`）、および個別盤面JSON（`stateJson`）。これらは必ず対象プレイヤー限定の `seats/{seatIdx}` にのみ書き込む。

### 4.4 ステータス遷移 (`status`)
- `lobby` → `playing`（ホストのみ。`initialSeatUids` を確定保存）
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

## 6. フレンドチャット（`chats`）仕様と Lazy Migration（Security Rules 検証反映版）

### 6.1 採用方針：Lazy Migration（チャット画面オープン時の段階移行）
旧形式のチャット履歴（親ドキュメント `chats/{chatRoomId}` が未存在で、配下の `chats/{chatRoomId}/messages` にのみデータが存在する状態）については、**Lazy Migration（ユーザーが該当チャットを開いたタイミングで新形式へ移行する方式）**を採用する。

### 6.2 Security Rules における未存在親ドキュメント `get` 許可と正当な相手保証
1. **親ドキュメントが存在しない場合の `get` 許可方法**:
   - Firestore Security Rules では、存在しないドキュメントに対する単一ドキュメント読み取り（`getDoc`）時に `resource == null` と評価される（一覧取得 `list` では `resource` が未定義となるため拒否される）。
   - したがって、以下のルールにより「未存在ドキュメントの存在確認（`getDoc`）」と「既存ドキュメントの参加者限定読み取り」を両立する：
     ```javascript
     match /chats/{chatRoomId} {
       allow get: if request.auth != null
                  && (resource == null || request.auth.uid in resource.data.participants);
       allow list: if false;
     ```
2. **「自分のUIDが含まれる」だけでなく「正しい相手とのチャット」であることを保証する検証**:
   - アカウントIDに `_` が含まれ得るため `chatRoomId` の `split('_')` は禁止するが、逆に `participants` 配列の2要素（`p0`, `p1`）を `_` で文字列連結した結果と `chatRoomId` が一致するかを検証することは安全に実行できる。
   - `allow create` において以下のすべてを必須条件とする：
     - `request.resource.data.participants is list && request.resource.data.participants.size() == 2`
     - `p0 = request.resource.data.participants[0]`, `p1 = request.resource.data.participants[1]` としたとき、`p0 is string && p1 is string && p0 != p1`
     - `request.auth.uid in request.resource.data.participants`（自分が参加者の1人であること）
     - **`chatRoomId == p0 + '_' + p1 || chatRoomId == p1 + '_' + p0`**（ドキュメントIDと参加者ペアが1対1で対応しており、別の部屋IDに無関係な第三者を紐づけるなりすまし作成を防止）
     - **`exists(/databases/$(database)/documents/profiles/$(p0)) && exists(/databases/$(database)/documents/profiles/$(p1))`**（相手UIDが実在するアカウントであること）
   - ※ 【確認待ち】Ver.18.5 の仕様上、フレンド登録済みの相手のみチャット可能とする場合は、上記に加えて相手UIDが自身の `users/$(request.auth.uid).data.friends` に含まれるかの検証追加を検討する。
3. **`participants` の不変性保証**:
   - `allow update, delete: if false;` とし、作成後の `participants` 書き換え・削除を全面禁止する。

### 6.3 移行判定・重複防止・失敗時の旧データ保全ルール
1. **旧形式判定と重複移行防止（冪等性）**:
   - チャット画面を開いた際、まず `getDoc(doc(db, 'chats', chatRoomId))` を実行する。
   - **ドキュメントが存在し `participants` 配列を持つ場合**：移行済みと判定し、作成処理をスキップして `messages` 購読へ進む（重複移行防止）。
   - **ドキュメントが存在しない（`!snap.exists()`）場合**：旧形式と判定し、`setDoc(doc(db, 'chats', chatRoomId), { participants: [myUid, targetUid], migratedAt: serverTimestamp(), createdAt: serverTimestamp() })`（`merge` なし・新規作成専用）を実行する。
   - **同時作成時の競合処理**：2人が同時にチャットを開いて片方が先に作成完了し、もう片方に `permission-denied`（既存在ドキュメントへの `create` 拒否）が返った場合は、失敗とせず再度 `getDoc` で作成済み親ドキュメントを取得して正常続行する。
2. **移行失敗時の旧データ保全（非破壊保証）**:
   - 親ドキュメントの `create` のみを実行し、配下の既存サブコレクション `chats/{chatRoomId}/messages` に対する削除・上書き・移動は一切行わない。
   - 通信エラーや権限エラーで親ドキュメント作成に失敗した場合は、`messages` の購読を開始せずエラー表示と再試行ボタンを提示する。既存履歴は Firestore 上にそのまま保全され、次回オープン時に再試行される。

### 6.4 旧 `messages` ドキュメント構造と新仕様の比較（【実コード・実データ確認待ち】）
旧 `chats/{chatRoomId}/messages/{msgId}` の実フィールド構造は**実コード・実DB未確認のため推測せず確認待ち**とし、実コード確認後に以下の比較表を埋めて Rules と描画処理を確定する。

| 項目 | 新仕様の想定フィールド・型 | Ver.18.5 旧 `messages` の実構造 | 互換性・移行時の対応方針 |
|---|---|---|---|
| **送信者UID** | `senderUid`（`string`、`request.auth.uid` と一致必須） | **【確認待ち】**（`senderUid` / `uid` / `from` 等の実キー名未確認） | 旧データと新データでキー名が異なる場合、読み取り描画側は両方のキー名に対応（フォールバック）し、新規作成時は新仕様キーに統一する |
| **メッセージ本文** | `text`（`string`、1文字以上〜上限文字数以内） | **【確認待ち】**（`text` / `message` / `body` 等の実キー名未確認） | 同上（旧データ破壊・書き換えは行わず描画側で吸収） |
| **送信日時** | `createdAt`（`timestamp`、`serverTimestamp()`） | **【確認待ち】**（Firestore `Timestamp` / Unixミリ秒数値 / ISO文字列のいずれか未確認） | 並び替え・時刻表示時に型に応じて安全に変換表示する |
| **その他メタ情報** | 送信者表示名など（必要に応じて定義） | **【確認待ち】**（`senderName` 等の有無未確認） | 実コード確認後に Rules の許可フィールド一覧へ反映する |
