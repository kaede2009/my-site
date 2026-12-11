# 発見した不具合・改善候補一覧（Ver.18.5 基準）

## 1. 本書の位置づけ
- **対象ファイル**: `index.html`（Ver.18.5）、`firestore.rules`、Cloud Functions v2
- **目的**: Ver.18.5 の現行実装と新セキュリティ設計の差分・既存バグ・移行リスクを明確化し、改修時の見落としやデグレードを防ぐこと。

---

## 2. セキュリティ・データ整合性に関する課題（重要度：高）

1. **独自ID・平文パスコード認証の廃止と Firebase Auth 統合**
   - **現状**: Firebase Authentication を使用せず、クライアントが入力したIDと平文 `passCode` を `users/{uid}` から直接読み書きして照合している。そのため `firestore.rules` で認証必須化するとログイン不能になる。
   - **対応方針**: ログインUIは維持しつつ、Cloud Functions v2 でパスコードを検証（ハッシュ照合）して Custom Token を発行し、クライアントで `signInWithCustomToken()` を実行する方式へ移行する。移行時に既存アカウントの平文 `passCode` はハッシュ化して削除する。

2. **既存 `seats/{seatIdx}` 構造に対するアクセス制御の厳格化**
   - **現状**: オンライン対局ではホストが座席ごとの個別状態（`stateJson`）を `mahjong_rooms/{roomCode}/seats/{1..3}` に配信しており、手牌自体は座席別に分離されている。しかし `seatUids` や認証ベースのルールが未整備のため、他人が別座席の `seats/{seatIdx}` や `join_replies` を直接読み取れる状態にある。
   - **対応方針**: `publicBoard` への全面改修は行わず、現行の `seats/{seatIdx}` 中継構造を維持したまま `seatUids` と `memberUids` を導入し、「自分の座席番号の `seats/{mySeat}`・`events` のみ閲覧・削除可能」とする Rules を適用する。

3. **旧戦績（`users/{uid}.stats`）の混在問題とゲスト順位記録漏れ**
   - **現状**: `users/{uid}.stats` にCPU戦とオンライン戦の戦績が区別なく保存されている。また、オンライン終局処理（`showFinalStandings`）でホスト（0席目）のみ `recordMatchStanding()` を呼んでおり、ゲスト参加者の対局数・順位・最高持ち点が記録されていない。
   - **対応方針**: 既存の `users/{uid}.stats` は `users/{uid}.legacyStats` へ退避保管し、新規のCPU戦は `users/{uid}.localStats`、新規のオンライン戦（人間2名以上）は Cloud Functions 経由で `profiles/{uid}.stats` へ分離記録する。

4. **終局ステータス（`status: 'finished'`）の未更新と点数保存則検証**
   - **現状**: 現行のルーム状態遷移は `lobby` → `playing` → `closed` のみであり、終局時に `status: 'finished'` へ更新する処理が存在しない。
   - **対応方針**: `showFinalStandings()` 実行時に `status: 'finished'` へ遷移させ、Cloud Functions トリガーで点数保存則（4麻 `100000`点、3麻 `105000`点、いずれも `sum(scores) + kyotaku` で検証・トビ終了時のマイナス点許容）を検証して戦績集計を行う。

5. **フレンドチャット親ドキュメント（`chats/{chatRoomId}`）の `participants` 不足**
   - **現状**: `chats/{chatRoomId}/messages` に直接メッセージを追加しており、親ドキュメント `chats/{chatRoomId}` に `participants` 配列を作成していない。また、アカウントIDに `_` が含まれうるため `chatRoomId.split('_')` によるUID復元は誤動作の原因になる。
   - **対応方針**: チャット画面オープン時に親ドキュメントが存在しなければ `participants: [myUid, targetUid]` を原子的に作成し、Rules では `participants` 配列と連結ID一致によってアクセス制御を行う。

6. **ご意見箱（`feedbacks`）の一般ユーザー向け一覧閲覧機能**
   - **現状**: `index.html` 内に一般ユーザーも他人の投稿一覧を取得・閲覧できる機能（`toggleFeedbackAdminView` / `loadFeedbackListFromCloud`）が存在する。
   - **対応方針**: 一般ユーザー向けの閲覧UIと読み取り処理を削除し、`feedbacks` は認証済みユーザーの投稿（`create`）専用とする（既存データは削除せず保持）。

---

## 3. オンライン通信・運用に関する改善候補（重要度：中）

1. **ホスト端末信頼モデルの限界（将来課題）**
   - **現状**: ホスト端末上で山管理・点数計算を行う現行方式では、悪意あるホストが点数保存則の辻褄を合わせた不正スコアを送信するリスクを完全には排除できない。
   - **対応方針**: 現行方式の安定稼働後、将来フェーズで参加者全員の終局合意ハッシュ検証やサーバー側検証の強化を検討する。

2. **途中切断・CPU代打発生時の戦績集計境界**
   - **現状**: ゲストが通信切断した際に `replaceDisconnectedGuestWithCpu()` でCPU代打へ切り替わるが、オンライン戦績集計時の扱いが未定義である。
   - **対応方針**: 開始時・終了時の人間参加人数と切断者の戦績扱いを明確化し、Cloud Functions に実装する。

3. **再戦（「もう一戦」）時のルーム扱い**
   - **現状**: 終局後にメニューへ戻る導線となっているが、今後「同じメンバーでもう一戦」機能を追加する際は、`finished` 状態のルームを再利用せず、旧ルームを `closed` にして新しい 4桁 `roomCode` を発行する設計を徹底する。

---

## 4. 保守性・UI/UX に関する改善候補（重要度：低〜中）

1. **巨大単一ファイル（`index.html`）の変更事故防止**
   - 約5,500行の1ファイル構成のため、修正時は対象関数と前後行を限定し、既存のゲームロジック・演出・CSSを破壊しないよう段階的に変更する。
2. **iPad・スマートフォン画面での操作性確認**
   - 鳴きボタン・リーチボタン・チャット欄・盤面表示のタップ領域と重なりを実機テストで確認・微調整する。
