# Firebase連携構造・セキュリティ仕様書（Ver.18.5 適合・論点整理版）

## 1. 概要・基本方針
- **対象プロジェクト**: 三人麻雀 ＆ 四人麻雀 Webアプリケーション（`index.html` Ver.18.5 ベース）
- **使用サービス**: Firebase Authentication / Cloud Firestore / Cloud Functions (v2)
- **基本原則**:
  - 公開（Public）リポジトリのため、APIキー以外の秘密情報・サービスアカウント鍵は一切コミットしない。
  - Ver.18.5 の既存Firestore中継構造（`mahjong_rooms/{code}/seats/{seatIdx}` 等）を維持しつつ、Firestore Security Rules と Cloud Functions で不正操作・覗き見を防止する。
  - **インフラ要件**: Cloud Functions v2 の運用には Firebase **Blaze（従量課金）プラン** が必要（予算アラート設定を推奨）。

---

## 2. 認証方式・アカウント管理設計

### 2.1 Firebase Auth UID と独自ID（`userId`）の関係
- **基本前提**:
  - 正式アカウント（ID・合言葉ログイン済み）においては、Cloud Functions が `admin.auth().createCustomToken(userId)` でトークンを発行することで、**`request.auth.uid == userId`（一致）** として扱う前提を基本とする。
  - ただし、後述の「未ログインユーザーへの匿名認証（案A）」を採用する場合、匿名ログイン中は `request.auth.uid` がランダムな Firebase UID となり、正式アカウントの `userId` と形式が異なる（2種類のUIDが混在する）ため、匿名から正式アカウントへの紐付け・データ移行設計が必要となる。
  - **【未確定・オーナー判断待ち】** 匿名認証を採用するか否か確定後に、UID体系の最終仕様を確定する。

### 2.2 認証フロー（Custom Token 方式）
1. クライアントが `userId` と合言葉（`passCode`）を Cloud Functions（認証エンドポイント）へ送信する。
2. サーバー側で `userId` 形式（`^[a-zA-Z0-9_-]{3,16}$`）および `auth_verifiers/{userId}` のソルト付きハッシュ値を検証する。
3. 検証成功時、サーバー側で `admin.auth().createCustomToken(userId)` を実行し、Custom Token を返却する。
4. クライアントは `firebase.auth().signInWithCustomToken(token)` を実行し、`request.auth.uid` を確立する。

### 2.3 新規アカウント登録処理と既存アカウント移行の分離
既存アカウントの移行処理（`auth_verifiers/{userId}` 未存在時の旧 `users/{userId}.passCode` 照合）と、新規アカウント登録処理は明確に分離して実行する。

1. **ID重複・既存データ確認（乗っ取り防止）**:
   - Cloud Functions 内の単一 Firestore トランザクションで `auth_verifiers/{userId}` と旧 `users/{userId}` の両方を取得する。
   - どちらか一方でも既に存在する場合、新規登録は拒否し既存IDの上書き・乗っ取りを防止する。
2. **既存アカウント移行（該当IDが旧 `users/{userId}` にのみ存在する場合）**:
   - 旧 `users/{userId}.passCode` と入力合言葉を照合する。一致した場合のみ、`auth_verifiers/{userId}` を新規作成し、旧 `users/{userId}.stats` を `users/{userId}.legacyStats` へ退避したうえで、平文 `passCode` と旧 `stats` を削除する。
3. **新規アカウント登録（`auth_verifiers/{userId}`・`users/{userId}` ともに未存在の場合）**:
   - 単一 Firestore トランザクション内で以下を原子的に作成する：
     - `auth_verifiers/{userId}`：ソルト付きパスコードハッシュ、ソルト、連続失敗回数（`0`）、ロックアウト期限（`null`）、作成日時
     - `users/{userId}`：初期設定、`friends: []`、`localStats` 初期値、作成日時（平文 `passCode` は保存しない）
     - `profiles/{userId}`：`displayName`（初期値は `userId`）、`stats` 初期値（すべて `0`）、作成日時
   - トランザクション確定後、`admin.auth().createCustomToken(userId)` を発行する。
4. **途中失敗時のロールバック・再試行・競合防止**:
   - Firestore 側の3ドキュメント作成は単一トランザクションで実行するため、途中失敗時は自動ロールバックされ半端なデータは残らない。
   - トランザクション確定後にトークン発行や通信失敗が起きた場合は、クライアントから同じID・合言葉で再試行すると、作成済みの `auth_verifiers/{userId}` で通常ログイン検証が成功し Custom Token が再発行される（冪等性を担保）。
   - 同時リクエストによる競合は Firestore トランザクションの楽観的ロックにより排他制御される。

### 2.4 認証セキュリティ要件
- **ハッシュ化保存**: パスコードはサーバー側でソルト付きハッシュ化し、クライアントからアクセス不可の `auth_verifiers/{userId}` に保存する。
- **試行回数制限・レート制限**: `auth_verifiers/{userId}` の失敗カウンタおよび IP/App Check 単位のレート制限により総当たり攻撃を防止する。
- **アカウント列挙防止**: 認証失敗時はIDの存在有無を推測できない共通エラーメッセージ・均一応答時間を返す。
- **不正利用防止**: App Check 連携により、正規アプリ以外からの Custom Token 発行リクエストを遮断する。

### 2.5 【未確定・オーナー判断待ち】認証・ログイン仕様の選択肢
- **論点A：未ログインユーザー（ローカル仮UID `MJ...`）のオンライン利用**
  - **案A（Firebase匿名認証を導入）**: アプリ起動時に `signInAnonymously()` を実行し、仮UIDの代わりに匿名 Firebase Auth UID を割り当てる。オンライン機能はそのまま使えるが、匿名ユーザーを `initialHumanUids` や `profiles/{uid}.stats`（オンライン戦績）の集計対象に含めるか、また後で正式ログインした際のデータ引き継ぎ方法が論点となる。
  - **案B（オンライン利用時に正式ログインを必須化）**: ID・合言葉ログイン済みユーザーのみオンライン対局・フレンドチャットを利用可能とし、未ログインユーザーはCPU戦などのローカル機能のみ利用可能とする。
- **論点B：新規登録とログインのUI導線**
  - **案A（現行の1ボタン方式を維持）**: 「クラウドにログイン / 新規登録」の1ボタンを維持し、サーバー側で未登録IDなら新規登録・登録済みIDなら合言葉照合を行う（誤入力した未使用IDで意図せず新規アカウントが作られる懸念がある）。
  - **案B（ログインと新規登録を分離）**: UI上で「ログイン」と「新規登録」の導線を明確に分離する（登録時のID重複エラー表示とアカウント列挙防止の両立設計が必要）。

---

## 3. Firestore コレクション構成と権限一覧

| パス | 用途 | クライアント閲覧 (`read`) | クライアント書込 (`write`) | 備考 |
|---|---|---|---|---|
| `users/{uid}` | 本人専用データ（設定・フレンド・旧戦績・CPU戦績） | 本人のみ (`get`のみ、`list`禁止) | 本人のみ（`legacyStats` は初回移行後変更・削除不可） | 平文 `passCode` およびオンライン用 `stats` の保存禁止 |
| `profiles/{uid}` | 公開プロフィール・オンライン対局戦績 | ログイン済みユーザー（`get`のみ、`list`禁止） | 本人のみ `displayName` 等を更新可 | `stats` の更新は Cloud Functions (Admin SDK) 専用 |
| `mahjong_rooms/{code}` | オンライン対局ルーム公開状態・座席管理 | ログイン済みユーザー（`get`のみ、`list`禁止） | ホストのみ作成・更新可 | 4桁部屋コード。非公開手牌・山牌・`stateJson` の保存禁止 |
| `mahjong_rooms/{code}/seats/{seatIdx}` | 各ゲスト専用の個別盤面状態（`stateJson`） | ホストまたは該当座席の人間プレイヤー (`seatUids[seatIdx] == auth.uid`) | ホストのみ (`create`/`update`/`delete`) | 他席のプレイヤーは閲覧不可 |
| `mahjong_rooms/{code}/seats/{seatIdx}/events/{eventId}` | カットイン・ロビー・対局中チャット通知 | ホストまたは該当座席の人間プレイヤー | ホストが作成、対象座席プレイヤーまたはホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/actions/{actionId}` | 入室要求・打牌・鳴き・和了アクション | ホストのみ | 認証済みユーザー（入室要求）または着席メンバーが作成可、ホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/join_replies/{targetUid}` | 入室可否・割り当て座席の応答 | 対象ユーザー (`targetUid == auth.uid`) またはホスト | ホストが作成・更新、対象ユーザーまたはホストが削除可 | `uid` キーで管理 |
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `participants` に含まれる2名のみ（未存在確認用 `get` のみ許可） | **`create` のみ**認証済み本人が `participants`（2名）に含まれる場合可 | **`update`・`delete` は全面禁止**（`participants` 不変） |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | 親 `chats/{chatRoomId}` の `participants` 2名のみ | `participants` 2名のみ作成可（`senderUid == auth.uid` 必須） | `update`・`delete` 不可 |
| `feedbacks/{feedbackId}` | ご意見・バグ報告 | **全面禁止** | 認証済みユーザーのみ作成可 | 閲覧・管理は Firebase コンソール専用 |
| `auth_verifiers/{userId}` | パスコードハッシュ・試行回数管理 | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |
| `match_results/{code}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 4. オンライン対局（`mahjong_rooms`）の座席管理と公開範囲

### 4.1 `seatUids` と `memberUids` の整合性ルール
- ルームドキュメント直下に `hostUid`（文字列）、`seatUids`（長さ4の配列）、`memberUids`（着席中の人間UID配列）、`initialHumanUids`（対局開始時の人間UID配列）を保持する。
- **座席対応**:
  - `seatUids[0]` は常に `hostUid` と一致させる。
  - 人間プレイヤーの座席にはその `uid` を設定し、空き席・CPU席には `null` を設定する（CPU席にUIDは設定しない）。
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

## 5. 戦績データの3層分離と集計仕様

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
- **CPUを含む対局の判定**:
  - 人間1名＋CPUのみの対局（`initialHumanUids.length < 2`）はオンライン戦績の集計対象外とする。
  - 人間2名以上の対局（`initialHumanUids.length >= 2`）を集計対象とし、ホストだけでなくゲストの成績もトランザクションで記録する。
- **【未確定・オーナー判断待ち】途中切断プレイヤーの戦績扱い**:
  - 案①：最終的な席の成績を記録（`initialHumanUids` 基準でCPU代打後の最終点数・順位を記録）
  - 案②：切断者を最下位扱い（ペナルティ順位を付与）
  - 案③：切断者を集計対象から除外（最終 `seatUids` 基準で残った人間プレイヤーのみ記録）
  - 別途 `disconnectCount`（途中離脱数）を記録するかどうかも含め、オーナー判断待ちとする。
- **既知の将来課題**: ホスト権威モデルにおける虚偽スコア送信防止は Phase 5 の将来課題として残す。

---

## 6. フレンドチャット（`chats`）仕様と Security Rules 整合性

### 6.1 親ドキュメント作成と `participants` 不変性の両立
- `set(..., { merge: true })` はドキュメント未存在時は `create`、既存在時は `update` として評価されるため、無条件の `merge: true` は使用せず、クライアント処理と Security Rules を以下のように分離する。
  - **Security Rules**:
    - `allow create`: 認証済み本人が `request.resource.data.participants`（長さ2・重複なし・文字列配列）に含まれており、他フィールドが想定スキーマ通りである場合のみ許可する（他人のUID同士の部屋作成を防止）。
    - `allow update, delete`: **全面禁止（`if false`）** とし、`participants` の後からの変更・削除を不可能にする。
  - **クライアント処理（新規作成と既存確認の分離）**:
    1. チャット開始時にまず `getDoc(chatRef)` で親ドキュメントの存在を確認する。
    2. 存在しない場合のみ、`setDoc(chatRef, { participants: [myUid, targetUid], createdAt: serverTimestamp() })`（`merge` なし・新規作成専用）を実行する。
    3. 2人が同時にチャットを開いて片方が先に作成済みとなり `permission-denied` が返った場合は、再度 `getDoc(chatRef)` で作成済み親ドキュメントを取得して正常続行する。
- **UID分割禁止**: UID自体に `_` が含まれ得るため（`^[a-zA-Z0-9_-]{3,16}$`）、`chatRoomId` を `_` で分割してUIDを復元する処理は禁止し、必ず `participants` 配列を正とする。

### 6.2 【未確定・オーナー判断待ち】旧チャット履歴（親ドキュメント未存在データ）の移行
- **案A（Lazy Migration）**: 既存チャットを開いた際（および送信時）に親ドキュメントが存在しなければ作成する。ただし、親ドキュメント作成前に過去 `messages` を読むには一時的な移行ルールまたは作成先行処理が必要。
- **案B（事前一括移行）**: 新 Security Rules 適用前に管理者スクリプトで既存チャットを走査して親ドキュメントを一括作成する。
