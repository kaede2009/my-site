# Firebase連携構造・セキュリティ仕様書（Ver.18.5 適合版）

## 1. 概要・基本方針
- **対象プロジェクト**: 三人麻雀 ＆ 四人麻雀 Webアプリケーション（`index.html` Ver.18.5 ベース）
- **使用サービス**: Firebase Authentication / Cloud Firestore / Cloud Functions (v2)
- **基本原則**:
  - 公開（Public）リポジトリのため、APIキー以外の秘密情報・サービスアカウント鍵は一切コミットしない。
  - Ver.18.5 の既存Firestore中継構造（`mahjong_rooms/{code}/seats/{seatIdx}` 等）を維持しつつ、Firestore Security Rules と Cloud Functions の二重検証で不正操作・覗き見を防止する。
  - **インフラ要件**: Cloud Functions v2 の運用には Firebase **Blaze（従量課金）プラン** が必要（予算アラート設定を推奨）。

---

## 2. 認証方式（ID・合言葉 UI 維持 ＋ Custom Token 方式）

### 2.1 認証フロー
既存の「アカウントID ＋ 合言葉（パスワード）」入力画面を維持したまま、Firestore への平文 `passCode` 保存を廃止する。
1. クライアントがID・合言葉を Cloud Functions（認証エンドポイント）へ送信する。
2. サーバー側でID形式（`^[a-zA-Z0-9_-]{3,16}$`）および `auth_verifiers/{userId}` のソルト付きハッシュ値を検証する。
3. 検証成功時、サーバー側で `admin.auth().createCustomToken(userId)` を実行し、Custom Token を返却する。
4. クライアントは `firebase.auth().signInWithCustomToken(token)` を実行し、`request.auth.uid` を確立する。
5. 以降のすべての Firestore アクセスは `request.auth.uid` を基準に Security Rules で制御する。

### 2.2 認証セキュリティ要件・既存アカウント移行
- **ハッシュ化保存**: パスコードはサーバー側でソルト付きハッシュ化し、クライアントからアクセス不可の `auth_verifiers/{userId}` に保存する。
- **ブルートフォース対策**: `auth_verifiers/{userId}` に連続失敗回数・ロックアウト期限を記録し、試行回数制限（レート制限）を設ける。
- **アカウント列挙防止**: 存在しないIDとパスコード不一致のエラー応答・処理時間を均一化し、第三者によるID存在推測を防ぐ（新規登録とログインの導線分離については確認事項参照）。
- **Custom Token 発行の不正利用防止**: App Check 連携およびリクエスト頻度制限を適用する。
- **既存アカウント移行手順**:
  1. 初回ログイン時に `auth_verifiers/{userId}` が未作成の場合、サーバー側で旧 `users/{userId}.passCode` と照合する。
  2. 一致した場合、`auth_verifiers/{userId}` へハッシュを保存し、旧 `users/{userId}.stats` を `users/{userId}.legacyStats` へ退避したうえで、平文 `passCode` と旧 `stats` フィールドを削除する。

---

## 3. Firestore コレクション構成と権限一覧

| パス | 用途 | クライアント閲覧 (`read`) | クライアント書込 (`write`) | 備考 |
|---|---|---|---|---|
| `users/{uid}` | 本人専用データ（設定・フレンド・旧戦績・CPU戦績） | 本人のみ (`get`のみ、`list`禁止) | 本人のみ（`legacyStats` は初回移行後変更不可、削除不可） | 平文 `passCode` およびオンライン用 `stats` の保存禁止 |
| `profiles/{uid}` | 公開プロフィール・オンライン対局戦績 | ログイン済みユーザー（`get`のみ、`list`禁止） | 本人のみ `displayName` 等を更新可 | `stats` の更新は Cloud Functions (Admin SDK) 専用 |
| `mahjong_rooms/{code}` | オンライン対局ルーム公開状態・座席管理 | ログイン済みユーザー（`get`のみ、`list`禁止） | ホストのみ作成・更新可 | 4桁部屋コード。非公開手牌・山牌・`stateJson` の保存禁止 |
| `mahjong_rooms/{code}/seats/{seatIdx}` | 各ゲスト専用の個別盤面状態（`stateJson`） | ホストまたは該当座席の人間プレイヤー (`seatUids[seatIdx] == auth.uid`) | ホストのみ (`create`/`update`/`delete`) | 他席のプレイヤーは閲覧不可 |
| `mahjong_rooms/{code}/seats/{seatIdx}/events/{eventId}` | カットイン・ロビー・対局中チャット通知 | ホストまたは該当座席の人間プレイヤー | ホストが作成、対象座席プレイヤーまたはホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/actions/{actionId}` | 入室要求・打牌・鳴き・和了アクション | ホストのみ | ログイン済みユーザー（入室要求）または着席メンバーが作成可、ホストが削除可 | `update` 不可 |
| `mahjong_rooms/{code}/join_replies/{targetUid}` | 入室可否・割り当て座席の応答 | 対象ユーザー (`targetUid == auth.uid`) またはホスト | ホストが作成・更新、対象ユーザーまたはホストが削除可 | 従来のランダム `clientId` から `uid` キーへ移行 |
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `participants` に含まれる2名のみ（未存在時の存在確認 `get` のみ許可） | 新規作成時は認証済み本人が `participants`（2名）に含まれる場合のみ可 | `participants` の後からの変更・削除は禁止 |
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
  - 人間プレイヤーが着席している席にはその `uid` を設定し、空き席・CPU席（`CPU_1`〜`CPU_3`）には `null` を設定する。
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
- **禁止**: `finished` から `playing` や `lobby` への巻き戻しは禁止。再戦時は新しい部屋を作成する。

---

## 5. 戦績データの3層分離設計

| 保存先 | 対象データ | 更新主体 | 保持項目 |
|---|---|---|---|
| `users/{uid}.legacyStats` | 移行前の旧 `users/{uid}.stats`（CPU・オンライン混在） | 初回移行処理のみ（以降は読み取り専用アーカイブ） | `matches`, `ranks`, `highScore`, `yakumanLog`, `bestHand` |
| `users/{uid}.localStats` | 今後のソロプレイ（CPU戦）戦績 | 本人クライアント | `matches`, `ranks`, `highScore`, `yakumanCount`, `yakumanLog`, `bestHand`, `updatedAt` |
| `profiles/{uid}.stats` | 今後のオンライン対局戦績（ホスト・ゲスト共通） | **Cloud Functions 専用**（クライアント更新禁止） | `gamesPlayed`, `firstPlaceCount`, `totalScore`, `ranks`, `highScore`, `updatedAt` |

---

## 6. Cloud Functions (`recordOnlineMatchStats`) 集計仕様

- **トリガー**: `mahjong_rooms/{code}` の `onDocumentUpdated`（リージョン: `asia-northeast1`）
- **実行条件**: `before.status === 'playing'` かつ `after.status === 'finished'`
- **検証・集計ロジック**:
  1. **対局対象判定**: `initialHumanUids`（対局開始時の人間プレイヤー）の人数を確認する。
     - **人間1名＋CPUのみ**の場合：オンライン戦績の集計対象外とし、`match_results/{code}` にスキップ記録を残して終了する。
     - **人間2名以上**の場合：オンライン戦績の集計対象とする。
  2. **点数保存則の検証**（Ver.18.5 の点数単位管理に準拠）:
     - `scores` の各要素は有限整数（トビ終了によるマイナス点を許容：`[-500000, 500000]`）、`kyotaku` は `0` 以上の `1000` の倍数。
     - **四人麻雀**: `sum(scores) + kyotaku === 100000`
     - **三人麻雀**: `sum(scores) + kyotaku === 105000`
  3. **二重集計防止**: `match_results/{code}` をトランザクション内で確認・作成し、イベント再配信による重複加算を防ぐ。
  4. **順位・スコア加算**: ホストだけでなくゲストを含めた対象人間プレイヤー全員の順位（1位〜4位）・対局数・累計スコア・最高持ち点を `profiles/{uid}.stats` にトランザクション加算する。
- **既知の設計課題（将来対応）**:
  - 現行のホスト権威進行モデルでは、悪意あるホストが点棒保存則を満たす虚偽スコアを送信するリスクを完全には排除できないため、将来課題（Phase 5）として「参加者全員の終局結果ハッシュ合意」または「サーバー進行化」を残す。

---

## 7. フレンドチャット（`chats`）仕様
- `chatRoomId` は2名のUIDを辞書順ソートして `_` で連結する（例：`[uidA, uidB].sort().join('_')`）。
- **重要制約**: UID自体に `_` が含まれる可能性があるため、`chatRoomId` を `_` で分割してUIDを復元する実装は禁止する。参加者判定は常に親ドキュメント `chats/{chatRoomId}` の `participants` 配列（長さ2の文字列配列）で行う。
- チャット画面を開いた際、親ドキュメントが存在しなければ `participants: [myUid, targetUid]` を含む親ドキュメントを作成する（同時作成競合に備え `set(..., { merge: true })` 等を使用し、`participants` の不変性を Rules で保証する）。
