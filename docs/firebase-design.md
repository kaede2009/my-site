# Firebase連携構造・セキュリティ仕様書（Ver.18.5 移行版）

## 1. 概要・基本方針
- **対象プロジェクト**: 三人麻雀 ＆ 四人麻雀 Webアプリケーション（`index.html` Ver.18.5 ベース）
- **使用サービス**: Firebase Authentication / Cloud Firestore / Cloud Functions (v2)
- **運用プラン前提**: Cloud Functions v2（認証・Custom Token発行・オンライン戦績集計）を利用するため、Firebase プロジェクトは **Blaze プラン** を前提とする（予算アラート設定を推奨）。
- **基本原則**:
  - 公開（Public）リポジトリのため、APIキー以外の秘密情報・パスワード・サービスアカウント鍵は一切コミットしない。
  - 既存の `mahjong_rooms/{roomCode}/seats/{seatIdx}` 中継構造を維持し、大規模な全面書き換えを避けつつ Firestore Security Rules と Cloud Functions の二重検証で不正操作・覗き見を防ぐ。
  - すべてのクライアント操作は Firebase Authentication（`request.auth.uid`）を基準に権限を制御する。

---

## 2. Firestore コレクション構成と権限一覧

| パス | 用途 | クライアント閲覧 (`read`) | クライアント書込 (`write`) | 備考 |
|---|---|---|---|---|
| `users/{uid}` | 本人専用データ（設定・フレンド・`legacyStats`・`localStats`） | 本人のみ (`get`のみ、`list`禁止) | 本人のみ（作成・更新可、削除不可） | 平文 `passCode` やオンライン用 `stats` の保存禁止。`legacyStats` は退避後変更禁止 |
| `profiles/{uid}` | 公開プロフィール・オンライン対局戦績 | 認証済みユーザー（`get`のみ、`list`禁止） | 本人のみ `displayName` 等を更新可 | `stats` の更新は Cloud Functions (Admin SDK) 専用 |
| `mahjong_rooms/{roomCode}` | オンライン対局ルーム公開メタ情報・進行状態 | 認証済みユーザー（`lobby` または参加者 `memberUids`） | ホストのみ（`lobby` / `playing` / `finished` / `closed` 管理） | 手牌・山牌・裏ドラ等の非公開情報は一切保存禁止 |
| `mahjong_rooms/{roomCode}/seats/{seatIdx}` | 各座席プレイヤー専用の個別盤面・手牌状態（`stateJson`） | **該当座席の着席プレイヤー本人のみ** (`seatUids[seatIdx] == request.auth.uid`) | **ホストのみ** (`hostUid == request.auth.uid`) | 他座席プレイヤーおよびホスト以外の閲覧禁止 |
| `mahjong_rooms/{roomCode}/seats/{seatIdx}/events/{eventId}` | ホストから該当座席への単発通知（カットイン・チャット・ロビー更新） | **該当座席の着席プレイヤー本人のみ** | 作成：ホストのみ / 削除：該当座席プレイヤー本人（受信後クリーンアップ） | 更新不可 |
| `mahjong_rooms/{roomCode}/join_requests/{uid}` | ゲストからの入室申請（`lobby` 中のみ） | 本人およびホスト | 作成・削除：本人のみ（`uid == request.auth.uid`） | 既存 `actions` 経由の `joinRequest` から分離、または `lobby` 限定で受付 |
| `mahjong_rooms/{roomCode}/join_replies/{uid}` | ホストからの入室可否応答（`welcome` / `full`） | **対象プレイヤー本人のみ** (`uid == request.auth.uid`) | 作成：ホストのみ / 削除：対象プレイヤー本人 | 更新不可 |
| `mahjong_rooms/{roomCode}/actions/{actionId}` | 対局中の打牌・鳴き・和了・離席アクション | **ホストのみ** | 作成：着席中の人間メンバーのみ (`request.auth.uid in memberUids`) / 削除：ホストのみ | 更新不可 |
| `chats/{chatRoomId}` | フレンド1対1チャット親ドキュメント（参加者管理） | `participants` に含まれる2名のみ | 作成：認証済みユーザーが自身を含む2名で作成可 / 更新：`participants` 不変の場合のみ | `chatRoomId` の `_` 分割によるUID復元は禁止 |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | 親 `chats/{chatRoomId}` の `participants` に含まれる2名のみ | 作成：`participants` に含まれる2名のみ（`senderUid == request.auth.uid`） | 更新・削除不可 |
| `feedbacks/{feedbackId}` | バグ報告・ご意見投稿 | **全面禁止**（開発者が Firebase Console で閲覧） | 作成：認証済みユーザーのみ可 | 一般ユーザー向けの閲覧・一覧取得は禁止 |
| `auth_verifiers/{uid}` | パスコードハッシュ・認証試行回数・ロック情報 | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |
| `match_results/{roomCode}_{matchSeq}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 3. 認証方式・Custom Token 発行・アカウント移行仕様

### 3.1 認証フロー（UI維持・サーバー検証方式）
従来の「アカウントID ＋ パスコード（合言葉）」の入力画面を維持しつつ、平文保存を廃止して Firebase Authentication と統合する。
1. クライアントがIDとパスコードを入力し、Cloud Functions v2（`authenticateWithPasscode`）を呼び出す。
2. サーバー側で `auth_verifiers/{uid}` のソルト付きハッシュ（scrypt / bcrypt 等）と照合する。
3. 検証成功時、サーバー側で `admin.auth().createCustomToken(uid)` を発行してクライアントへ返す。
4. クライアントは `firebase.auth().signInWithCustomToken(token)` を実行し、以降の Firestore アクセスを `request.auth.uid` で認証する。

### 3.2 セキュリティ対策
- **ハッシュ化保存**: パスコードは平文で保存せず、必ずソルト付きハッシュとしてサーバー専用コレクション `auth_verifiers/{uid}` に保存する。
- **レート制限・総当たり防止**: `auth_verifiers/{uid}`（およびIP単位）に失敗回数とロック期限を記録し、連続失敗時は一時ロックおよび指数バックオフを適用する。
- **アカウント存在推測の防止**: 「IDが存在しない場合」と「パスコードが一致しない場合」で同一の汎用エラーメッセージ・応答形式を返し、第三者によるID列挙を防ぐ。
- **トークン発行の不正利用防止**: Firebase App Check の導入および Cloud Functions 側の入力形式バリデーション（ID文字種・長さ・パスコード長）を必須とする。

### 3.3 既存アカウントからの移行手順
1. 既存の `users/{uid}` に平文 `passCode` が残っているアカウントについて、初回ログイン時に Cloud Functions が平文一致を検証する。
2. 一致した場合、サーバー側トランザクションで以下を同時に実行する：
   - `auth_verifiers/{uid}` にハッシュ化パスコードを新規作成。
   - `users/{uid}.passCode` を削除（`FieldValue.delete()`）。
   - `users/{uid}.stats` が存在する場合、`users/{uid}.legacyStats` へ退避コピーして旧 `stats` を削除。
3. 移行完了後、新規の Custom Token を発行してログインを完了させる。

---

## 4. 戦績データの分離設計（3層構造）

過去の戦績にはCPU戦とオンライン戦が混在しているため、既存データをそのままCPU戦戦績へ混ぜず、以下の3領域に分離する。

1. **旧戦績アーカイブ (`users/{uid}.legacyStats`)**
   - 移行前の `users/{uid}.stats` をそのまま保管する領域。
   - 移行完了後はクライアントからの新規加算・上書きを禁止し、閲覧専用データとして保持する。
2. **CPU戦専用戦績 (`users/{uid}.localStats`)**
   - 移行後の1人プレイ（CPU対戦）の戦績を保存。本人がクライアントから保存・リセット可能。
   - 保持項目: `matches`, `ranks`（4要素配列）, `highScore`, `yakumanLog`, `bestHand`, `updatedAt`
3. **オンライン対局専用戦績 (`profiles/{uid}.stats`)**
   - 移行後のオンライン対局（人間2名以上）の戦績を保存。クライアントからの直接書き込み・リセットは完全禁止（Cloud Functions 専用）。
   - 保持項目: `gamesPlayed`（対局数）, `firstPlaceCount`（1位回数）, `rankCounts`（1〜4位回数配列）, `totalScore`（累計持ち点差分または累計点）, `highScore`（最高持ち点）
   - **ゲスト記録漏れの解消**: 終局時にホストだけでなく着席していた全人間プレイヤーの順位・持ち点を集計対象とする。

---

## 5. オンライン対局の構造と整合性ルール

### 5.1 座席管理（`seatUids` と `memberUids`）
`mahjong_rooms/{roomCode}` に以下の座席管理フィールドを導入する（3人麻雀はインデックス `0..2`、4人麻雀は `0..3`）。
- `hostUid`: ルーム作成者の `request.auth.uid`。
- `seatUids`: 座席ごとの人間プレイヤーUID配列（例：`[hostUid, guestUid1, null, null]`）。CPU席は必ず `null` とする。
- `memberUids`: 現在着席中の人間プレイヤーUID配列（`seatUids` から `null` を除いた集合と完全一致させる）。
- **整合性制約**:
  - `seatUids[0]` は常に `hostUid` と一致すること。
  - `seatUids` 内に同一UIDが重複して着席することを禁止する。
  - `memberUids` と `seatUids` の非null要素集合は常に一致させる。
  - 座席の着席・離席・CPU代打切替時は、`seatUids`・`memberUids`・`seatNames`・`seatIsHuman` を1回の原子的更新（トランザクションまたは単一 `update`）で同時に更新する。

### 5.2 ルーム直下（`mahjong_rooms/{roomCode}`）に公開してよい情報
- **公開許可フィールド**: `roomCode`, `status` (`lobby` / `playing` / `finished` / `closed`), `hostUid`, `playerCount`, `gameMode`, `seatUids`, `memberUids`, `seatNames`, `seatIsHuman`, `seatProfilesJson`（公開プロフィール情報のみ）, `hostHeartbeat`, `createdAt`, `updatedAt`, `closedAt`, `matchResult`（終局確定時の最終スコア・供託）
- **公開禁止フィールド**: 各プレイヤーの手牌、ツモ牌、山牌（`wall`）、裏ドラ表示牌（`uraInds`）、各席固有の待ち・フリテン・鳴き候補情報（これらは必ず `seats/{seatIdx}` 内の個別 `stateJson` にのみ格納する）。

### 5.3 ステータス遷移と点数保存則の検証
- **ステータス遷移**:
  - `lobby` から `playing` への遷移はホストのみ許可。
  - `playing` から `finished` への遷移はホストのみ許可（終局確定処理 `showFinalStandings` 時に実行）。
  - `finished` から `playing` や `lobby` への巻き戻しは禁止（再戦時は新しい `roomCode` で新規ルームを作成する）。
- **点数保存則とトビ終了の許容**:
  - トビ（箱下）終了により個人の持ち点（`scores[i]`）が **マイナス値になることは許容** する（整数値・許容範囲 `-500000` 以上 `500000` 以下）。
  - Ver.18.5 の実装通り、`kyotaku` はリーチ棒1本あたり `1000` として加算された金額（0以上の1000の倍数）で管理されるため、終局時の点数保存則は以下の式で検証する：
    * **4人麻雀**: `scores[0] + scores[1] + scores[2] + scores[3] + kyotaku == 100000`
    * **3人麻雀**: `scores[0] + scores[1] + scores[2] + kyotaku == 105000`

### 5.4 CPUを含む対局の集計基準（Cloud Functions `recordOnlineMatchStats`）
- **人間1名 ＋ CPUのみ** で開始・終了したルームは、オンライン対局戦績（`profiles/{uid}.stats`）の **集計対象外** とする。
- **人間2名以上** が参加した対局のみをオンライン戦績の集計対象とする。
- **途中切断時の扱い**: 対局開始時の人間参加記録（`initialHumanSeatUids`）と終局時の `seatUids` を比較し、途中切断してCPU代打になった座席は集計から除外（またはペナルティ扱い）とする（詳細は確認事項に基づき確定）。
- ※なお、現行アーキテクチャはホスト端末が進行計算を行うため、悪意あるホストによるスコア改ざんリスク完全排除（サーバー権威化・全員合意ハッシュ検証）は将来課題として位置づける。

---

## 6. フレンドチャット・フィードバック仕様

### 6.1 フレンドチャット（`chats/{chatRoomId}`）
- ユーザーのアカウントIDにはアンダースコア（`_`）が含まれる可能性があるため、**`chatRoomId` を `_` で分割してUIDを復元する処理は禁止**する。
- チャット画面を開いた際、親ドキュメント `chats/{chatRoomId}` が存在しない場合は、`participants: [myUid, targetUid]`（重複なし2要素配列）を設定して作成する（同時作成競合に備え `set(..., { merge: true })` またはトランザクションを使用）。
- Security Rules では以下を検証する：
  - 作成時：`request.auth.uid in request.resource.data.participants` かつ `request.resource.data.participants.size() == 2` であり、ドキュメントIDが2名のUIDを `_` で連結した正規表現（昇順連結）に一致すること。
  - 更新時：`request.resource.data.participants == resource.data.participants`（参加者の後からの変更禁止）。
  - メッセージ読み書き：`get(/databases/$(database)/documents/chats/$(chatRoomId)).data.participants` に `request.auth.uid` が含まれる場合のみ許可。

### 6.2 フィードバック機能（`feedbacks`）
- 認証済みユーザーによる新規投稿（`create`）のみ許可し、文字数上限（400文字以内）および必須フィールド型を検証する。
- 一般ユーザー向けの「報告一覧を見る」UIおよび `feedbacks` の `read`（`get` / `list`）・`update`・`delete` はすべて禁止する（既存データは削除せず保持し、開発者が Firebase Console から閲覧する）。
