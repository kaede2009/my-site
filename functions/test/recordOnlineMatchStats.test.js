--- a/functions/test/recordOnlineMatchStats.test.js
+++ b/functions/test/recordOnlineMatchStats.test.js
@@ -62,9 +62,10 @@
   }
 })();
 
-const { describe, it, before, after, beforeEach } = require('node:test');
+const { describe, it, before, after, beforeEach, mock } = require('node:test');
 const assert = require('node:assert/strict');
 const admin = require('firebase-admin');
+const { logger } = require('firebase-functions');
 const fft = require('firebase-functions-test')({
   projectId: process.env.GCLOUD_PROJECT,
 });
@@ -399,18 +400,18 @@
 // =========================================================
 describe('[単体テスト・疑似イベント] 3. recordOnlineMatchStats（集計・CPU混在・同点順位・バリデーション）', () => {
   it('四麻（人間4名・供託1000点・箱下マイナス点・途中切断含む）で全人間プレイヤーの戦績が一括集計される', async () => {
-    await Promise.all(['p0', 'p1', 'p2', 'p3'].map((uid) => seedProfile(uid)));
+    await Promise.all(['p00', 'p01', 'p02', 'p03'].map((uid) => seedProfile(uid)));
 
     const change = makeChange(
       {
         status: 'playing',
         playerCount: 4,
-        initialSeatUids: ['p0', 'p1', 'p2', 'p3'],
-        seatUids: ['p0', null, 'p2', 'p3'], // p1 は途中切断想定
+        initialSeatUids: ['p00', 'p01', 'p02', 'p03'],
+        seatUids: ['p00', null, 'p02', 'p03'], // p01 は途中切断想定
       },
       {
         status: 'finished',
         playerCount: 4,
-        initialSeatUids: ['p0', 'p1', 'p2', 'p3'],
-        seatUids: ['p0', null, 'p2', 'p3'],
+        initialSeatUids: ['p00', 'p01', 'p02', 'p03'],
+        seatUids: ['p00', null, 'p02', 'p03'],
         scores: [48000, -2000, 31000, 22000], // 合計 99,000 + 供託 1,000 = 100,000
         kyotaku: 1000,
       },
@@ -422,7 +423,7 @@
     await wrappedRecordStats({ data: change, params: { code: '4001' } });
 
     const [s0, s1, s2, s3] = await Promise.all(
-      ['p0', 'p1', 'p2', 'p3'].map((uid) => db.collection('profiles').doc(uid).get())
+      ['p00', 'p01', 'p02', 'p03'].map((uid) => db.collection('profiles').doc(uid).get())
     );
 
     assert.equal(s0.data().stats.gamesPlayed, 1);
@@ -431,7 +432,7 @@
     assert.deepEqual(s0.data().stats.ranks, [1, 0, 0, 0]);
     assert.equal(s0.data().stats.highScore, 48000);
 
-    // 途中切断でも initialSeatUids により p1 へ4位が記録される
+    // 途中切断でも initialSeatUids により p01 へ4位が記録される
     assert.equal(s1.data().stats.gamesPlayed, 1);
     assert.equal(s1.data().stats.totalScore, -2000);
     assert.deepEqual(s1.data().stats.ranks, [0, 0, 0, 1]);
@@ -441,26 +442,26 @@
   });
 
   it('CPU混在対局（四麻：人間2名＋CPU2名 / 三麻：人間2名＋CPU1名）で人間プレイヤーのみ集計される', async () => {
-    await Promise.all(['h0', 'h2', 't0', 't1'].map((uid) => seedProfile(uid)));
+    await Promise.all(['h00', 'h02', 't00', 't01'].map((uid) => seedProfile(uid)));
 
     // 四麻：人間2名（席0, 席2）＋ CPU2名（席1, 席3）
     const yonmaCpuChange = makeChange(
       {
         status: 'playing',
         playerCount: 4,
-        initialSeatUids: ['h0', null, 'h2', null],
+        initialSeatUids: ['h00', null, 'h02', null],
       },
       {
         status: 'finished',
         playerCount: 4,
-        initialSeatUids: ['h0', null, 'h2', null],
-        scores: [20000, 40000, 30000, 10000], // CPU(席1)が1位、h2(席2)が2位、h0(席0)が3位
+        initialSeatUids: ['h00', null, 'h02', null],
+        scores: [20000, 40000, 30000, 10000], // CPU(席1)が1位、h02(席2)が2位、h00(席0)が3位
         kyotaku: 0,
       },
       '4002'
     );
     await wrappedRecordStats({ data: yonmaCpuChange, params: { code: '4002' } });
 
     const [h0Snap, h2Snap] = await Promise.all([
-      db.collection('profiles').doc('h0').get(),
-      db.collection('profiles').doc('h2').get(),
+      db.collection('profiles').doc('h00').get(),
+      db.collection('profiles').doc('h02').get(),
     ]);
     assert.equal(h0Snap.data().stats.gamesPlayed, 1);
     assert.deepEqual(h0Snap.data().stats.ranks, [0, 0, 1, 0]); // 3位
@@ -471,19 +472,19 @@
     const sanmaCpuChange = makeChange(
       {
         status: 'playing',
         playerCount: 3,
-        initialSeatUids: ['t0', 't1', null, null],
+        initialSeatUids: ['t00', 't01', null, null],
       },
       {
         status: 'finished',
         playerCount: 3,
-        initialSeatUids: ['t0', 't1', null, null],
+        initialSeatUids: ['t00', 't01', null, null],
         scores: [55000, 30000, 20000, 0], // 合計 105,000
         kyotaku: 0,
       },
       '3001'
     );
     await wrappedRecordStats({ data: sanmaCpuChange, params: { code: '3001' } });
 
-    const t0Snap = await db.collection('profiles').doc('t0').get();
+    const t0Snap = await db.collection('profiles').doc('t00').get();
     assert.equal(t0Snap.data().stats.gamesPlayed, 1);
     assert.equal(t0Snap.data().stats.firstPlaceCount, 1);
     assert.equal(t0Snap.data().stats.highScore, 55000);
@@ -578,107 +579,144 @@
   });
 
   it('不正な座席構成・不正な scores 配列長・三麻4席目非0・点数保存則違反はすべて拒否する', async () => {
-    await Promise.all(['v0', 'v1', 'v2', 'v3'].map((uid) => seedProfile(uid)));
+    const validTestUids = ['v00', 'v01', 'v02', 'v03'];
+    await Promise.all(validTestUids.map((uid) => seedProfile(uid)));
 
     const invalidCases = [
       // 1. ホスト席(seat 0)が null
       {
         code: '9001',
+        expectedReason: 'invalid_host_uid_at_seat_0',
         data: {
           status: 'finished',
           playerCount: 4,
-          initialSeatUids: [null, 'v1', 'v2', null],
+          initialSeatUids: [null, 'v01', 'v02', null],
           scores: [25000, 25000, 25000, 25000],
           kyotaku: 0,
         },
       },
       // 2. UID重複
       {
         code: '9002',
+        expectedReason: 'duplicate_uid_in_initial_seats',
         data: {
           status: 'finished',
           playerCount: 4,
-          initialSeatUids: ['v0', 'v0', null, null],
+          initialSeatUids: ['v00', 'v00', null, null],
           scores: [25000, 25000, 25000, 25000],
           kyotaku: 0,
         },
       },
       // 3. 三麻で4席目が null 以外
       {
         code: '9003',
+        expectedReason: 'sanma_fourth_seat_must_be_null',
         data: {
           status: 'finished',
           playerCount: 3,
-          initialSeatUids: ['v0', 'v1', 'v2', 'v3'],
+          initialSeatUids: ['v00', 'v01', 'v02', 'v03'],
           scores: [35000, 35000, 35000],
           kyotaku: 0,
         },
       },
       // 4. 四麻で scores 配列長が3（不正）
       {
         code: '9004',
+        expectedReason: 'yonma_scores_length_must_be_4',
         data: {
           status: 'finished',
           playerCount: 4,
-          initialSeatUids: ['v0', 'v1', null, null],
+          initialSeatUids: ['v00', 'v01', null, null],
           scores: [40000, 30000, 30000],
           kyotaku: 0,
         },
       },
       // 5. 三麻で scores 長さ4かつ4席目が 0 以外
       {
         code: '9005',
+        expectedReason: 'sanma_scores_length_or_fourth_seat_invalid',
         data: {
           status: 'finished',
           playerCount: 3,
-          initialSeatUids: ['v0', 'v1', null, null],
+          initialSeatUids: ['v00', 'v01', null, null],
           scores: [35000, 35000, 35000, 1000],
           kyotaku: 0,
         },
       },
       // 6. 点数保存則違反（四麻 != 100,000点）
       {
         code: '9006',
+        expectedReason: 'score_conservation_failed:165000!=100000',
         data: {
           status: 'finished',
           playerCount: 4,
-          initialSeatUids: ['v0', 'v1', null, null],
+          initialSeatUids: ['v00', 'v01', null, null],
           scores: [90000, 25000, 25000, 25000],
           kyotaku: 0,
         },
       },
       // 7. 供託点が1000の倍数でない
       {
         code: '9007',
+        expectedReason: 'invalid_kyotaku',
         data: {
           status: 'finished',
           playerCount: 4,
-          initialSeatUids: ['v0', 'v1', null, null],
+          initialSeatUids: ['v00', 'v01', null, null],
           scores: [24500, 25000, 25000, 25000],
           kyotaku: 500,
         },
       },
+      // 8. UID文字数不足（2文字UID）による形式不正
+      {
+        code: '9008',
+        expectedReason: 'invalid_uid_at_seat_1',
+        data: {
+          status: 'finished',
+          playerCount: 4,
+          initialSeatUids: ['v00', 'ab', null, null],
+          scores: [25000, 25000, 25000, 25000],
+          kyotaku: 0,
+        },
+      },
     ];
 
-    for (const tc of invalidCases) {
-      const change = makeChange(
-        { status: 'playing', playerCount: tc.data.playerCount },
-        tc.data,
-        tc.code
-      );
-      await wrappedRecordStats({ data: change, params: { code: tc.code } });
-      const lockSnap = await db.collection('match_results').doc(tc.code).get();
-      assert.equal(lockSnap.exists, false, `Case ${tc.code} should be rejected`);
+    const warnSpy = mock.method(logger, 'warn', () => {});
+    try {
+      for (const tc of invalidCases) {
+        warnSpy.mock.resetCalls();
+        const change = makeChange(
+          { status: 'playing', playerCount: tc.data.playerCount },
+          tc.data,
+          tc.code
+        );
+        await wrappedRecordStats({ data: change, params: { code: tc.code } });
+
+        const lockSnap = await db.collection('match_results').doc(tc.code).get();
+        assert.equal(lockSnap.exists, false, `Case ${tc.code} should be rejected`);
+
+        assert.equal(
+          warnSpy.mock.callCount(),
+          1,
+          `Case ${tc.code} should log validation rejection exactly once`
+        );
+        const [logMsg, logMeta] = warnSpy.mock.calls[0].arguments;
+        assert.equal(logMsg, 'Rejected invalid match payload for stats aggregation');
+        assert.deepEqual(logMeta, {
+          roomCode: tc.code,
+          reason: tc.expectedReason,
+        });
+      }
+    } finally {
+      warnSpy.mock.restore();
     }
 
-    const v0Snap = await db.collection('profiles').doc('v0').get();
-    assert.equal(v0Snap.data().stats.gamesPlayed, 0);
+    const vSnaps = await Promise.all(
+      validTestUids.map((uid) => db.collection('profiles').doc(uid).get())
+    );
+    for (const snap of vSnaps) {
+      assert.equal(snap.data().stats.gamesPlayed, 0);
+    }
   });
 });
