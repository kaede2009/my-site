# Firebase連携構造・セキュリティ仕様書（Ver.18.5 適合版）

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
- **決定事項（未ログインユーザーのオンライン利用制限）**:
  - Firebase匿名認証（`signInAnonymously`）は**導入しない**。
  - オンライン機能（ネット対戦・フレンド・フレンドチャット・ご意見送信）は**正式アカウント（ID・合言葉ログイン済み）を必須**とする。
  - 未ログインユーザー（ローカル仮UID `MJ...`）は、CPU戦・ルール確認・ローカル戦績閲覧などのオフライン機能のみ利用可能とする。
- **UID体系の統一**:
  - Cloud Functions が `admin.auth().createCustomToken(userId)` でトークンを発行することで、すべてのオンライン利用ユーザーにおいて **`request.auth.uid == userId`（完全一致）** の単一UID体系とする。

### 2.2 ログインと新規登録のUI・処理分離
- **決定事項（UI導線の分離）**:
  - 現行の1ボタン自動判定（「ログイン / 新規登録」）を廃止し、UI上で**「ログイン」**と**「新規登録」**の導線・フォームを明確に分離する。
  - これにより、ログイン時のIDタイプミスによる意図しない新規アカウント作成を防止する。

### 2.3 新規アカウント登録フロー（`registerAccount`）
1. クライアントが「新規登録」フォームから `userId`（`^[a-zA-Z0-9_-]{3,16}$`）と合言葉（`passCode`）を Cloud Functions へ送信する。
2. サーバー側の単一 Firestore トランザクション内で `auth_verifiers/{userId}` と旧 `users/{userId}` の両方を取得し、**どちらも未存在であること**を確認する（どちらか一方でも存在する場合は登録を拒否し、既存IDの乗っ取り・上書きを防止）。
3. 同一トランザクション内で以下3ドキュメントを原子的に作成する：
   - `auth_verifiers/{userId}`：ソルト付きパスコードハッシュ、ソルト、連続失敗回数（`0`）、ロックアウト期限（`null`）、作成日時
   - `users/{userId}`：初期設定、`friends: []`、`localStats` 初期値、作成日時（平文 `passCode` は保存しない）
   - `profiles/{userId}`：`displayName`（初期値は `userId`）、`stats` 初期値（すべて `0`）、作成日時
4. トランザクション確定後、`admin.auth().createCustomToken(userId)` を発行してクライアントへ返却し、クライアント側で `signInWithCustomToken(token)` を実行する。
5. **途中失敗時のロールバック・再試行**:
   - Firestore 作成は単一トランザクションのため、途中失敗時は自動ロールバックされ不整合データは残らない。
   - トランザクション確定後に通信失敗等でトークンを受け取れなかった場合は、「ログイン」導線から同じID・合言葉を入力することで作成済みの `auth_verifiers/{userId}` による検証が通り、Custom Token が発行される。

### 2.4 ログインおよび既存アカウント移行フロー（`loginAccount`）
1. クライアントが「ログイン」フォームから `userId` と合言葉を Cloud Functions へ送信する。
2. サーバー側で `auth_verifiers/{userId}` を確認する：
   - **既に `auth_verifiers/{userId}` が存在する場合（通常ログイン）**：ソルト付きハッシュを検証する。
   - **`auth_verifiers/{userId}` が未存在で、旧 `users/{userId}` が存在する場合（既存アカウント移行）**：旧 `users/{userId}.passCode` と照合する。一致した場合のみ、`auth_verifiers/{userId}` を新規作成し、旧 `users/{userId}.stats` を `users/{userId}.legacyStats` へ退避したうえで、平文 `passCode` と旧 `stats` フィールドを削除する。
3. 検証成功時、`admin.auth().createCustomToken(userId)` を発行し、クライアントで `signInWithCustomToken(token)` を実行する。

### 2.5 認証セキュリティ要件
- **ハッシュ化保存**: パスコードはサーバー側でソルト付きハッシュ化し、クライアントからアクセス不可の `auth_verifiers/{userId}` に保存する。
- **試行回数制限・レート制限**: `auth_verifiers/{userId}` の連続失敗回数ロックアウトおよび IP / App Check 単位のレート制限を適用する。
- **アカウント列挙防止**: ログイン失敗時はID未存在・パスコード不一致を区別しない共通エラーメッセージと均一応答時間を返す。新規登録時のID重複チェック悪用に対してもレート制限と App Check を必須とする。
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

### 4.1 `seatUids` と `memberUids` の整合性ルール
- ルームドキュメント直下に `hostUid`（文字列）、`seatUids`（長さ4の配列）、`memberUids`（着席中の人間UID配列）、`initialHumanUids`（対局開始時の人間UID配列）を保持する。
- **座席対応**:
  - `seatUids[0]` は常に `hostUid` と一致させる。
  - 人間プレイヤーの座席にはその `userId`（`== request.auth.uid`）を設定し、空き席・CPU席には `null` を設定する（CPU席にUIDは設定しない）。
  - 同一UIDの重複着席（`seatUids` 内での重複）を禁止する。
  - `memberUids` は `seatUids` に含まれる非 `null` のUID集合と常に一致させる。
- **原子的更新**: 入室承認・離席・CPU代打切り替え時は、ホストが単一の `update`（またはトランザクション）で `seatUids`・`memberUids`・`seatIsHuman`・`seatNames` を同時に整合させて更新する。

### 4.2 ルーム直下に公開してよいデータ・禁止データ
- **公開許可フィールド**: `roomCode`, `status`, `hostUid`, `playerCount`, `gameMode`, `seatUids`, `memberUids`, `initialHumanUids`, `seatNames`, `seatIsHuman`, `seatProfilesJson`（公開戦績・名前のみ）, `hostHeartbeat`, `scores`, `kyotaku`, `roundResult`（終局時）, `createdAt`, `updatedAt`, `finishedAt`, `closedAt`
- **保存禁止フィールド**: 他プレイヤーの手牌（`hands`, `myHand`, `playerHands`）、山牌（`wall`, `deck`）、裏ドラ表示牌（`uraInds`）、および個別盤面JSON（`stateJson`）。これらは必ず対象プレイヤー限定の `seats/{seatIdx}` にのみ書き込む。

### 4.3 ステータス遷移 (`status`)
- `lobby` → `playing`（ホストのみ。`initialHumanUids` に開始時の人間UID一覧を記録）
- `playing` → `finished`（ホストのみ。終局確定時に `scores`・`kyotaku`・`roundResult` を同時に記録）
- `lobby` / `playing` / `finished` → `closed`（ホストのみ）
- **禁止**: `finished` から `playing` や `lobby` への巻き戻しは禁止。

---

## 5. 戦績データの3層分離と集計仕様（確定仕様）

### 5.1 戦績データ構造
| 保存先 | 対象データ | 更新主体 | 保持項目 |
|---|---|---|---|
| `users/{uid}.legacyStats` | 移行前の旧 `users/{uid}.stats`（CPU・オンライン混在アーカイブ） | 初回移行処理のみ（以降は変更・削除不可） | `matches`, `ranks`, `highScore`, `yakumanLog`, `bestHand` |
| `users/{uid}.localStats` | 今後のソロプレイ（CPU戦）戦績 | 本人クライアント | `matches`, `ranks`, `highScore`, `yakumanCount`, `yakumanLog`, `bestHand`, `updatedAt` |
| `profiles/{uid}.stats` | 今後のオンライン対局戦績（ホスト・ゲスト共通） | **Cloud Functions 専用**（クライアント更新禁止） | `gamesPlayed`, `firstPlaceCount`, `totalScore`, `ranks`, `highScore`, `updatedAt` |

### 5.2 `kyotaku` の単位と点数保存則
- **Ver.18.5 実装確認済みのデータ仕様**:
  - `kyotaku` は供託本数ではなく、**「供託点数そのもの（1000点単位の整数）」**として保持・精算される（リーチ時に `scores[seat] -= 1000; kyotaku += 1000;`、和了時に `scores[winner] += totalPts + kyotaku;`）。
  - データ形式：`0` 以上の整数（`kyotaku % 1000 === 0`）。
- **点数保存則の検証式（標準初期持ち点の場合）**:
  - `scores` の各要素は有限整数とし、**トビ終了によるマイナス点（箱下）を許容**する（範囲: `[-500000, 500000]`）。
  - **四人麻雀（初期持ち点 25,000点×4）**: `sum(scores) + kyotaku === 100000`
  - **三人麻雀（初期持ち点 35,000点×3）**: `sum(scores) + kyotaku === 105000`
  - ※ ルーム作成時に初期持ち点変更オプションが存在するかどうかは未確認のため、確定後に初期持ち点設定値に応じた総和検証へ拡張する。

### 5.3 Cloud Functions (`recordOnlineMatchStats`) 集計ルール
- **トリガー**: `mahjong_rooms/{code}` の `onDocumentUpdated`（`before.status === 'playing'` かつ `after.status === 'finished'`）
- **CPUを含む対局および途中切断プレイヤーの扱い（決定事項：案①採用）**:
  - 人間1名＋CPUのみの対局（`initialHumanUids.length < 2`）はオンライン戦績の集計対象外とする。
  - 人間2名以上の対局（`initialHumanUids.length >= 2`）を集計対象とする。
  - **途中切断プレイヤーの扱い（案①：最終的な席の成績を記録）**：対局開始時の人間プレイヤー（`initialHumanUids`）を基準とし、途中でゲストが切断してCPU代打に切り替わった場合も、終局時のその座席の最終点数・順位を本人の `profiles/{uid}.stats` に記録する（ホスト・ゲスト共通）。
  - `match_results/{code}` をトランザクション内で確認・作成し、二重集計を防止する。
- **既知の将来課題**: ホスト権威モデルにおける虚偽スコア送信防止は Phase 5 の将来課題として残す。

---

## 6. フレンドチャット（`chats`）仕様と Security Rules 整合性

### 6.1 親ドキュメント作成と `participants` 不変性の両立
- `set(..., { merge: true })` は既存ドキュメントに対して `update` として評価されるため使用せず、クライアント処理と Security Rules を分離する。
  - **Security Rules**:
    - `allow create`: 認証済み本人が `request.resource.data.participants`（長さ2・重複なし・文字列配列）に含まれており、他フィールドが想定スキーマ通りである場合のみ許可する（他人のUID同士の部屋作成を防止）。
    - `allow update, delete`: **全面禁止（`if false`）** とし、`participants` の後からの変更・削除を不可能にする。
  - **クライアント処理（新規作成と既存確認の分離）**:
    1. チャット開始時にまず `getDoc(chatRef)` で親ドキュメントの存在を確認する。
    2. 存在しない場合のみ、`setDoc(chatRef, { participants: [myUid, targetUid], createdAt: serverTimestamp() })`（`merge` なし・新規作成専用）を実行する。
    3. 2人が同時にチャットを開いて片方が先に作成済みとなり `permission-denied` が返った場合は、再度 `getDoc(chatRef)` で作成済み親ドキュメントを取得して正常続行する。
- **UID分割禁止**: UID自体に `_` が含まれ得るため（`^[a-zA-Z0-9_-]{3,16}$`）、`chatRoomId` を `_` で分割してUIDを復元する処理は禁止し、必ず `participants` 配列を正とする。

### 6.2 【保留・未確定（オーナー判断待ち）】旧チャット履歴（親ドキュメント未存在データ）の移行
既存の親ドキュメントなし `chats/{chatRoomId}/messages` の移行方法は現在**保留**であり、以下の2案からオーナー決定待ちとする。
- **案A（Lazy Migration）**: 既存チャットを開いた際（および送信時）に親ドキュメントが存在しなければ作成する。親ドキュメント作成前に過去 `messages` を読むには、画面オープン時に「まず親ドキュメントを `create` してから `messages` を購読する」順序制御が必須。
- **案B（事前一括移行）**: 新 Security Rules 適用前に管理者スクリプトで既存チャットを走査して親ドキュメントを一括作成する。
