# Firebase連携構造・セキュリティ仕様書

## 1. 概要・基本方針
- **対象プロジェクト**: 三人麻雀 & 四人麻雀 Webアプリケーション（`index.html`）
- **使用サービス**: Firebase Authentication / Cloud Firestore / Cloud Functions (v2)
- **基本原則**:
  - 本リポジトリは公開（Public）のため、APIキー以外の秘密情報・パスワード・サービスアカウント鍵は一切コミットしない。
  - クライアント（ブラウザ）からの不正なデータ改ざん・他プレイヤーの手牌覗き見を Firestore Security Rules と Cloud Functions の二重検証で防ぐ。
  - 既存の対局・フレンド・チャット機能を壊さないよう、仕様変更時は必ず本書および `firestore.rules` と整合性を保つ。

---

## 2. Firestore コレクション構成と権限一覧

| パス | 用途 | クライアント閲覧 (`read`) | クライアント書込 (`write`) | 備考 |
|---|---|---|---|---|
| `users/{uid}` | 本人専用データ（設定・フレンド・CPU戦戦績） | 本人のみ (`get`のみ、`list`禁止) | 本人のみ（作成・更新可、削除不可） | オンライン用 `stats` や平文 `passCode` は保存禁止 |
| `profiles/{uid}` | 公開プロフィール・オンライン対局戦績 | ログイン済みユーザー（`get`のみ、`list`禁止） | 本人のみ `displayName` 等を更新可 | `stats` の更新は Cloud Functions (Admin SDK) 専用 |
| `mahjong_rooms/{roomId}` | オンライン対局ルーム状態・公開盤面 | ロビー公開部屋または参加者 | ホスト（進行管理）・ゲスト（ロビー着席/準備のみ） | `finished -> playing` への巻き戻し禁止 |
| `mahjong_rooms/{roomId}/messages/{msgId}` | 対局ルーム内チャット | 着席中のメンバーのみ | 着席中のメンバーのみ作成可 | 更新・削除不可 |
| `mahjong_rooms/{roomId}/player_secrets/{uid}` | 各プレイヤーの非公開手牌・ツモ牌 | **対象プレイヤー本人のみ** (`get`のみ) | **ホストのみ**（対局中） | ホストであっても他人のドキュメントは閲覧不可 |
| `mahjong_rooms/{roomId}/actions/{actionId}` | ゲストからの打牌・鳴き・和了アクション | ホストのみ | 対局中の着席メンバーのみ作成可 | 更新不可、ホスト処理後に削除可 |
| `chats/{chatRoomId}` | フレンド1対1チャットメタ情報 | `participants` に含まれる2名のみ | `participants` に含まれる2名のみ | `chatRoomId` は `{uid小}_{uid大}` の形式固定 |
| `chats/{chatRoomId}/messages/{msgId}` | フレンド1対1チャットメッセージ | `participants` に含まれる2名のみ | `participants` に含まれる2名のみ作成可 | 部屋招待ID（`inviteRoomId`）付与可、更新・削除不可 |
| `feedbacks/{feedbackId}` | ご意見・バグ報告 | **全面禁止** | ログイン済みユーザーのみ作成可 | 閲覧・更新・削除は管理コンソールのみ |
| `auth_verifiers/{verifierId}` | 認証検証用データ | **全面禁止** | **全面禁止** | サーバー専用 |
| `match_results/{roomId}` | オンライン戦績の二重集計防止ロック | **全面禁止** | **全面禁止** | Cloud Functions (Admin SDK) 専用 |

---

## 3. 戦績データの分離設計（CPU戦 vs オンライン対局）

ローカルCPU戦とオンライン対局の戦績が混ざったり、クライアントからオンライン戦績を改ざんされたりするのを防ぐため、保存先を完全に分離している。

1. **CPU戦・ローカル練習用戦績 (`users/{uid}.localStats`)**
   - 本人がクライアントから保存・リセット可能。
   - 保持項目: `matches`, `ranks`（4要素配列）, `highScore`, `yakumanCount`, `yakumanLog`, `bestHand`, `updatedAt`
2. **オンライン対局用戦績 (`profiles/{uid}.stats`)**
   - クライアントからの直接変更は Rules で完全禁止（初期作成時の `0` 初期化のみ許可）。
   - 保持項目: `gamesPlayed`（対局数）, `firstPlaceCount`（1位回数）, `totalScore`（累計スコア）
   - 対局終了時に Cloud Functions が自動計算して加算する。

---

## 4. オンライン対局のルーム進行と秘密情報保護

### 4.1 ステータス遷移 (`mahjong_rooms.status`)
- `lobby` → `playing`（ホストのみ・全席着席かつ全員 `ready == true` が必須）
- `playing` → `finished`（ホストのみ・全席着席・`publicBoard.phase == 'finished'`・`roundResult != null`・点棒総和一致が必須）
- `lobby` / `playing` / `finished` → `closed`（ホストのみ）
- **禁止事項**: `finished` から `playing` や `lobby` への巻き戻しは Rules・Functions 双方で禁止。

### 4.2 公開盤面 (`publicBoard`) の禁止キー
全員が参照する `publicBoard` に非公開情報が混入しないよう、以下のキーは Rules で厳格に拒否される。
- 禁止キー: `playerHands`, `hands`, `wall`, `deck`, `uraInds`, `uraDora`, `secrets`, `privateHands`, `drawnTile`, `seed`, `revealedHands`
- 各プレイヤーの手牌・ツモ牌は必ず `mahjong_rooms/{roomId}/player_secrets/{uid}` に分離して書き込むこと。

### 4.3 座席 (`seats`) と `memberUids` の整合性
- 座席キーは 3人麻雀なら `'0'..'2'`、4人麻雀なら `'0'..'3'`。`'0'` は常に `hostUid` と一致する。
- CPU識別子は `'CPU_1'`, `'CPU_2'`, `'CPU_3'` のみ許可。
- 同一UIDの重複着席は禁止。`memberUids` は着席中の人間UID集合と常に完全一致させる。

---

## 5. Cloud Functions (`recordOnlineMatchStats`) 仕様

- **トリガー**: `mahjong_rooms/{roomId}` の `onDocumentUpdated`（リージョン: `asia-northeast1`）
- **実行条件**: `before.status === 'playing'` かつ `after.status === 'finished'`
- **主な検証・処理内容**:
  1. `playerCount`（3または4）、`hostUid`、座席の不変性、UID重複なし、`memberUids` 一致を検証。
  2. `scores` が有限整数かつ許容範囲内（`-500000` 〜 `500000`）、`kyotaku` が非負整数であり、点棒総和（4麻: `100000`点、3麻: `105000`点）に一致することを検証。
  3. `match_results/{roomId}` をトランザクション内で確認し、イベント再配信による二重集計を防止。
  4. CPU（`CPU_1`〜`CPU_3`）を除外し、人間プレイヤーのみ順位を算出して `profiles/{uid}.stats` を加算更新（プロフィール未作成時は初期作成）。
  5. 既存 `profiles/{uid}.stats` に不正値（非整数・負数・`firstPlaceCount > gamesPlayed` 等）がある場合は上書きせずエラーログを出力して中断する。
- **運用要件**: Cloud Functions v2 のデプロイには Firebase **Blaze プラン**が必要。

---

## 6. フロントエンド（`index.html`）実装時のAI向け注意事項
- `users/{uid}` に `stats` や `passCode` を書き込まないこと（Rules で拒否される）。
- オンライン対局終了時は、必ず `publicBoard.phase = 'finished'`、`publicBoard.roundResult` の設定、および点棒総和（供託含む）の一致を満たした状態で `status: 'finished'` に更新すること。
- ゲスト着席・離席時は `seats`・`seatNames`・`ready`・`memberUids` を同時に整合させて更新すること。
