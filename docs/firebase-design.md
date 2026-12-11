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
1. **旧 `localStorage` 認証情報の扱い（Ver.18.5 移行仕様）**:
   - Ver.18.5 ではブラウザの `localStorage` キー `mahjong_cloud_auth_v1`（`CLOUD_AUTH_KEY`）に `{ userId, passCode }` が平文（JSON）で保存されている。
   - Firebase Auth 移行後の初回ログイン・既存アカウント移行時には、端末内に残存する `mahjong_cloud_auth_v1` の `{ userId, passCode }` を移行用認証情報として利用（自動入力または移行リクエスト送信に利用）する。
   - **旧データの削除タイミングと保持保証**:
     - `mahjong_cloud_auth_v1` は、**サーバー側での認証・アカウント移行処理および `signInWithCustomToken(token)` がすべて成功した後にのみ** `localStorage.removeItem('mahjong_cloud_auth_v1')` で削除する。
     - ネットワーク障害・パスコード不一致・サーバーエラー等により**移行が成功する前は、旧 `localStorage` データを絶対に削除してはならない**。
     - 移行完了後、および新規登録・通常ログイン以降は、`localStorage` を含むクライアントストレージへ平文 `passCode` を一切保存しない。
2. **サーバー側検証・移行処理（`loginAccount`）**:
   - クライアントから送信された `userId` と合言葉について、サーバー側で `auth_verifiers/{userId}` を確認する：
     - **既に `auth_verifiers/{userId}` が存在する場合（通常ログイン）**：ソルト付きハッシュを検証する。
     - **`auth_verifiers/{userId}` が未存在で、旧 `users/{userId}` が存在する場合（既存アカウント移行）**：旧 `users/{userId}.passCode` と照合する。一致した場合のみ、`auth_verifiers/{userId}` を新規作成し、旧 `users/{userId}.stats` を `users/{userId}.legacyStats` へ退避したうえで、Firestore 上の平文 `passCode` と旧 `stats` フィールドを削除する。
   - 検証成功時、`admin.auth().createCustomToken(userId)` を発行し、クライアントで `signInWithCustomToken(token)` を実行する。

### 2.5 認証セキュリティ要件
- **ハッシュ化保存**: パスコードはサーバー側でソルト付きハッシュ化し、クライアントからアクセス不可の `auth_verifiers/{userId}` に保存する。
- **平文保存の禁止**: 移行完了後の Firestore（`users/{userId}`）およびクライアント側ストレージ（`localStorage` 等）のいずれにも平文 `passCode` を保存しない。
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
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `participants` に含まれる2名のみ（未存在確認用 `get` のみ許可） | **`create` のみ**認証済み本人がソート済み `participants`（2名）に含まれ、`~` 連結IDが一致する場合可 | **`update`・`delete` は全面禁止**（`participants` 不変） |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | 親 `chats/{chatRoomId}` の `participants` 2名のみ | `participants` 2名のみ作成可（`senderUid == auth.uid` 必須） | `update`・`delete` 不可 |
| `feedbacks/{feedbackId}` | ご意見・バグ報告 | **全面禁止** | ログイン済みユーザーのみ作成可 | 閲覧・管理は Firebase コンソール専用（クライアント側の管理一覧取得処理は廃止） |
| `auth_verifiers/{userId}` | パスコードハッシュ・試行回数管理 | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |
| `match_results/{code}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 4. オンライン対局（`mahjong_rooms`）の座席管理と整合性検証

### 4.1 `seatUids`・`memberUids`・`initialSeatUids` の役割
1. **`seatUids`（現在の着席状態・アクセス制御用／長さ4の配列）**:
   - 各座席（`0`〜`3`）に**現在着席している人間プレイヤーのUID**を保持する。空き席およびCPU席（初期CPUおよび途中切断によりCPU代打へ切り替わった席を含む）は `null` とする。
   - Security Rules における `seats/{seatIdx}`・`events` の閲覧権限判定にはこの `seatUids` を使用する。
2. **`memberUids`（現在の参加人間UID集合）**:
   - `seatUids` に含まれる非 `null` のUID集合と常に一致させる。
3. **`initialSeatUids`（対局開始時の座席とUID対応・戦績集計用／長さ4の配列）**:
   - ルーム状態が `lobby` → `playing` へ遷移する瞬間に確定し、**対局開始時点の各座席（`0`〜`3`）とUIDの対応**を保存する。
   - 記述例：`["UID_A", "UID_B", "UID_C", null]`
   - 対局中にゲストが切断して `seatUids[idx]` が `null`（CPU代打）に変わっても、`initialSeatUids[idx]` には元のプレイヤーUIDが保持されるため、対局終了時に元の人間プレイヤーを特定して成績を記録できる。

### 4.2 `initialSeatUids` の整合性と Security Rules 検証方法
Firestore Security Rules の `mahjong_rooms/{code}` において、以下の検証を強制する。

1. **ロビー中（`status == 'lobby'`）の制約**:
   - `lobby` 作成時・待機中は `initialSeatUids` を `null`（または未設定）とし、対局開始前の事前設定・改ざんを防ぐ。
2. **`lobby → playing` 遷移時の一致・妥当性検証（`allow update`）**:
   - `resource.data.status == 'lobby' && request.resource.data.status == 'playing'` の遷移において、以下をすべて必須条件とする：
     - **完全一致保証**: `request.resource.data.initialSeatUids == request.resource.data.seatUids`
     - **配列構造・形式検証**: `initialSeatUids is list && initialSeatUids.size() == 4` であり、各要素 `0..3` が `null` または `is string && matches('^[a-zA-Z0-9_-]{3,16}$')` であること。
     - **ホスト座席一致**: `initialSeatUids[0] == resource.data.hostUid`（`hostUid` 不変）。
     - **UID重複排除（全6ペア比較）**: 長さ4配列の全ペア `(0,1), (0,2), (0,3), (1,2), (1,3), (2,3)` について、`a == null || b == null || a != b` を検証し、同一UIDの重複着席を Rules レベルで完全に禁止する。
     - **実在ユーザー検証（不正UID排除）**: 非 `null` の各席のUIDについて `exists(/databases/$(database)/documents/profiles/$(uid))` を検証し、架空のデタラメなUID文字列の混入を防ぐ。
     - **対局人数との整合**: `resource.data.playerCount == 3` の場合は `initialSeatUids[3] == null` であること。
3. **対局開始後（`resource.data.status != 'lobby'`）の不変保証**:
   - `playing` 中、`playing → finished` 遷移時、および `closed` 遷移時を含むすべての更新において、`request.resource.data.initialSeatUids == resource.data.initialSeatUids` を必須条件とし、**対局開始後はホストであっても `initialSeatUids` を一切変更できない**ことを保証する。

### 4.3 ルーム直下に公開してよいデータ・禁止データ
- **公開許可フィールド**: `roomCode`, `status`, `hostUid`, `playerCount`, `gameMode`, `seatUids`, `memberUids`, `initialSeatUids`, `seatNames`, `seatIsHuman`, `seatProfilesJson`（公開戦績・名前のみ）, `hostHeartbeat`, `scores`, `kyotaku`, `roundResult`（終局時）, `createdAt`, `updatedAt`, `finishedAt`, `closedAt`
- **保存禁止フィールド**: 他プレイヤーの手牌（`hands`, `myHand`, `playerHands`）、山牌（`wall`, `deck`）、裏ドラ表示牌（`uraInds`）、および個別盤面JSON（`stateJson`）。これらは必ず対象プレイヤー限定の `seats/{seatIdx}` にのみ書き込む。

### 4.4 ステータス遷移 (`status`)
- `lobby` → `playing`（ホストのみ。この遷移時に `initialSeatUids` を `seatUids` と完全一致させて確定保存）
- `playing` → `finished`（ホストのみ。終局確定時に `scores`・`kyotaku`・`roundResult` を同時に記録）
- `lobby` / `playing` / `finished` → `closed`（ホストのみ）
- **禁止**: `finished` から `playing` や `lobby` への巻き戻しは禁止。

---

## 5. 戦績データの3層分離と集計仕様

### 5.1 戦績データ構造と Ver.18.5 課題の解消
| 保存先 | 対象データ | 更新主体 | 保持項目 |
|---|---|---|---|
| `users/{uid}.legacyStats` | 移行前の旧 `users/{uid}.stats`（CPU・オンライン混在アーカイブ） | 初回移行処理のみ（以降は変更・削除不可） | `matches`, `ranks`, `highScore`, `yakumanLog`, `bestHand` |
| `users/{uid}.localStats` | 今後のソロプレイ（CPU戦）戦績 | 本人クライアント | `matches`, `ranks`, `highScore`, `yakumanCount`, `yakumanLog`, `bestHand`, `updatedAt` |
| `profiles/{uid}.stats` | 今後のオンライン対局戦績（ホスト・ゲスト共通） | **Cloud Functions 専用**（クライアント更新禁止） | `gamesPlayed`, `firstPlaceCount`, `totalScore`, `ranks`, `highScore`, `updatedAt` |

- **Ver.18.5 におけるゲスト側終局戦績の保存漏れと解決方針**:
  - Ver.18.5 の `showFinalStandings()` では `recordMatchStanding(myRank, scores[0])` がホスト端末（座席 `0`）でのみ実行され、ゲスト端末へは表示用の `modalData` のみが送信されるため、ゲスト側（`mySeat > 0`）の通算対局数・順位内訳・最高持ち点が記録されない不具合がある。
  - Phase 1 ではクライアント側でのオンライン戦績更新を廃止し、対局終了時に Cloud Functions（`recordOnlineMatchStats`）が `initialSeatUids` を参照して**参加した全人間プレイヤー（ホストおよび全ゲスト席）の戦績をサーバー側で一括集計・更新**することでこの問題を根本解決する。

### 5.2 `kyotaku` の単位と点数保存則（確定仕様）
- **Ver.18.5 実装確認済みの `kyotaku` 仕様**:
  - `kyotaku` は供託本数ではなく、**「供託点数そのもの（1000点単位の整数）」**として保持・精算される（リーチ時に `scores[seat] -= 1000; kyotaku += 1000;`、和了時に `scores[winner] += totalPts + kyotaku;`）。
  - データ形式：`0` 以上の整数（`kyotaku % 1000 === 0`）。
- **点数保存則の検証仕様（Phase 0 コード調査確定）**:
  - Ver.18.5 の全コード（`startSoloMatch` / `startNetMatchAsHost` 等）を確認した結果、初期持ち点を変更するオプションは存在せず、**四麻 25,000点・三麻 35,000点の完全固定値**であることが確定した。
  - `scores` の各要素は有限整数とし、**トビ終了によるマイナス点（箱下）を許容**する（範囲: `[-500000, 500000]`）。
  - 端数処理はすべて `Math.ceil(x / 100) * 100` で統一されており、ダブロン・トリプルロン・パオ（責任払い）を含め総点数は常に厳密に保存される。
  - Cloud Functions では以下の固定不変条件で検証する：
    - **四人麻雀（`playerCount === 4`）**: `scores[0] + scores[1] + scores[2] + scores[3] + kyotaku === 100000`
    - **三人麻雀（`playerCount === 3`）**: `scores[0] + scores[1] + scores[2] + kyotaku === 105000`

### 5.3 Cloud Functions (`recordOnlineMatchStats`) 集計ルール
- **トリガー**: `mahjong_rooms/{code}` の `onDocumentUpdated`（`before.status === 'playing'` かつ `after.status === 'finished'`）
- **集計対象および途中切断プレイヤーの扱い（確定仕様）**:
  - `initialSeatUids` に含まれる非 `null` の人間プレイヤー数を確認する。
  - **人間1名＋CPUのみ**（非 `null` 要素数が `1` 以下）の場合：オンライン戦績の集計対象外とし、`match_results/{code}` にスキップ記録を残して終了する。
  - **人間2名以上**（非 `null` 要素数が `2` 以上）の場合：集計対象とし、`initialSeatUids` に含まれる**全人間プレイヤー（ホストおよび全ゲスト席）**の `profiles/{uid}.stats` をトランザクション内で一括更新する。
  - **途中切断時の成績記録**：対局中にゲストが切断して `seatUids[idx]` が `null`（CPU代打）へ切り替わった場合でも、`initialSeatUids[idx]` に記録された元の人間プレイヤーのUIDを参照し、該当座席（`idx`）の最終点数（`scores[idx]`）と順位を `profiles/{uid}.stats` に記録する。
  - `match_results/{code}` をトランザクション内で確認・作成し、二重集計を防止する。
- **既知の将来課題**: ホスト権威モデルにおける虚偽スコア送信防止は Phase 5 の将来課題として残す。

---

## 6. フレンドチャット（`chats`）仕様と Lazy Migration（確定設計）

### 6.1 採用方針：Lazy Migration ＆ `chatRoomId` 衝突対策（`~` 区切り統一）
- 旧形式のチャット履歴（親ドキュメント `chats/{chatRoomId}` が未存在で、配下の `chats/{chatRoomId}/messages` にのみデータが存在する状態）については、**Lazy Migration（ユーザーが該当チャットを開いたタイミングで新形式へ移行する方式）**を採用する。
- **`chatRoomId` の生成方法と `participants` のソート順（衝突防止仕様）**:
  - `userId` にアンダースコア（`_`）が許可されている（`^[a-zA-Z0-9_-]{3,16}$`）ため、`_` で連結すると異なるUIDペアが同じ文字列に衝突する（例：`["a_b", "c"]` と `["a", "b_c"]` がどちらも `"a_b_c"` になる）。
  - これを防ぐため、**`participants` を辞書順昇順（`[uidA, uidB].sort()`）に統一したうえで、UIDに使用できない区切り文字 `~`（チルダ）で連結**して `chatRoomId` を生成する。
  - 生成例：
    - `["a_b", "c"]` → `participants: ["a_b", "c"]` / `chatRoomId: "a_b~c"`
    - `["a", "b_c"]` → `participants: ["a", "b_c"]` / `chatRoomId: "a~b_c"`

### 6.2 Security Rules 検証と「正しい相手とのチャット」保証設計
1. **未存在ドキュメントへの `get` 許可可否（Firestore Security Rules 仕様）**:
   - Firestore Security Rules では、単一ドキュメントに対する `getDoc()` 呼び出し時に対象ドキュメントが存在しない場合、`resource == null` として評価される（`list` クエリでは許可されない）。
   - したがって、`chats/{chatRoomId}` に以下のルールを設定することで、**未存在ドキュメントへの存在確認 `getDoc` は許可しつつ、既に存在する他人のチャット部屋への `getDoc` は確実に拒否**できる。

```javascript
function isValidChatCreate(chatRoomId) {
  let p = request.resource.data.participants;
  return request.auth != null
    && p is list
    && p.size() == 2
    && p[0] is string
    && p[1] is string
    && p[0].matches('^[a-zA-Z0-9_-]{3,16}$')
    && p[1].matches('^[a-zA-Z0-9_-]{3,16}$')
    && p[0] < p[1]
    && request.auth.uid in p
    && (p[0] + '~' + p[1]) == chatRoomId
    && exists(/databases/$(database)/documents/profiles/$(p[0]))
    && exists(/databases/$(database)/documents/profiles/$(p[1]));
}

match /chats/{chatRoomId} {
  allow get: if request.auth != null && (
    resource == null ||
    request.auth.uid in resource.data.participants
  );
  allow list: if false;
  allow create: if isValidChatCreate(chatRoomId);
  allow update, delete: if false;
}
```

2. **「正しい相手とのチャット」およびID整合性の保証ポイント**:
   - **ソート順強制（`p[0] < p[1]`）**：`participants` 配列自体を辞書順昇順に固定することで、クライアントごとの順序揺れや重複ドキュメント作成を防ぐ。
   - **`~` 連結による逆方向一致検証（`(p[0] + '~' + p[1]) == chatRoomId`）**：UID分割を行わず、`participants` の2要素を `~` で連結した文字列とパスパラメータ `chatRoomId` の完全一致を検証する（`"a_b~c"` と `"a~b_c"` を厳密に区別）。
   - **相手ユーザーの実在確認**：双方の `profiles/{uid}` が実在することを `exists()` で検証する。
   - **`users/{uid}.friends` の構造（コード調査確定）**：Ver.18.5 では `users/{uid}.friends` が UID 文字列の配列ではなく、戦績キャッシュを含む**オブジェクトの配列**（`[{ uid, name, matches, ranks, highScore, bestHand, updatedAt }, ...]`）として保存されている。Firestore Rules では配列内オブジェクトの特定キーを `in` で直接判定できないため、`exists(/databases/$(database)/documents/profiles/$(uid))` による実在検証を基本とし、必要に応じて `users/{uid}.friendUids`（文字列配列）を併設する。

### 6.3 移行判定・重複防止・失敗時の旧データ保全
1. **旧形式判定と重複移行防止**:
   - チャット画面を開いた際、ソート済み `participants = [myUid, targetUid].sort()` および `chatRoomId = participants[0] + '~' + participants[1]` を生成し、`getDoc(doc(db, 'chats', chatRoomId))` で親ドキュメントの存在を確認する。
   - 既に `participants` 付きの親ドキュメントが存在する場合は「移行済み（新形式）」と判定し、作成処理をスキップしてメッセージ購読へ進む。
   - 親ドキュメントが存在しない場合のみ「旧形式（未移行）」と判定し、`setDoc(doc(db, 'chats', chatRoomId), { participants: participants, migratedAt: serverTimestamp(), createdAt: serverTimestamp() })`（`merge` なし・新規作成専用）を実行する。
2. **同時作成時の競合処理**:
   - 2人が同時にチャットを開いて片方が先に作成完了した場合、もう片方の `setDoc` は `allow update: if false` により `permission-denied` となる。クライアントはこれを捕捉して再度 `getDoc` を実行し、相手が作成した親ドキュメントを取得して正常続行する。
3. **移行失敗時の旧データ保全（非破壊保証）**:
   - 移行処理は親ドキュメント `chats/{chatRoomId}` の新規作成（`create`）のみを行い、配下の既存 `chats/{chatRoomId}/messages` に対する削除・上書き・移動は一切行わない。
   - ネットワーク障害等で親ドキュメント作成に失敗しても**旧履歴は一切失われず保持**され、画面には再試行案内を表示する。

### 6.4 `messages` サブコレクションおよび旧 `chatRoomId` の仕様（確定）
- **Ver.18.5 コード調査で確定した実構造**:
  1. **`chats/{chatRoomId}/messages/{msgId}` の保存フィールド**:
     - `senderUid`（string）：送信者のユーザーID（旧実装では未ログイン仮UID `MJ` + 英数字6桁が入るケースあり）
     - `senderName`（string）：送信時の表示名
     - `text`（string）：メッセージ本文
     - `createdAt`（Timestamp）：`serverTimestamp()`
     - `inviteRoomCode`（string, 任意）：部屋招待時のみ付与される4桁部屋番号
  2. **旧 `chatRoomId` 生成式と新 `~` 連結ルームの扱い**:
     - Ver.18.5 では `[uidA, uidB].sort().join('_')` で `chatRoomId` を生成していた。
     - 新 Rules 適用後は、新規作成・送信はすべて `~` 連結（`p[0] + '~' + p[1]`）に統一する。
  3. **新規メッセージ作成（`create`）時の Security Rules 検証**:
     - 親 `chats/{chatRoomId}` の `participants` に `request.auth.uid` が含まれていること。
     - `request.resource.data.senderUid == request.auth.uid` であること。
     - `senderName`（string, 1〜16文字）、`text`（string, 1〜200文字）、`createdAt`（timestamp）が正しい型・サイズであり、`inviteRoomCode` が含まれる場合は4桁数字（`^[0-9]{4}$`）であること。
- **Phase 0 実データ確認結果と後方互換方針（完了）**:
  - **ルートコレクション（`users` / `chats`）の確認結果**: Firebase Console にて本番対象プロジェクト（`majong-online` / `(default)`）の Cloud Firestore を目視確認した結果、ルートコレクション一覧に `users` および `chats` は存在せず、親ドキュメント単位では **0件** であることを確認した。
  - **旧形式メッセージサブコレクション（`chats/{chatRoomId}/messages`）の確認状況（未確認）**: 親ドキュメントが存在しないサブコレクション配下の旧形式メッセージ有無については、コンソール上で個別展開しての直接確認を行っていないため **未確認** とする（コンソール仕様上はサブコレクションのみ残存している場合でもルートに `chats` コレクション名が表示されるが、直接展開による検証は未実施のため安全側で未確認として扱う）。
  - **後方互換設計の維持方針**: サブコレクション配下に旧データが残存している可能性および端末側 `localStorage`（`mahjong_cloud_auth_v1`）に旧認証情報が残存している可能性を考慮し、後方互換設計（旧 `passCode` 移行・`legacyStats` 退避・平文削除、およびチャット Lazy Migration と旧 `messages` 非破壊保全）は安全策としてそのまま維持する。以上をもって Phase 0 を完了とする。
