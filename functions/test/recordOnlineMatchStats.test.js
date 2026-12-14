process.env.FUNCTIONS_EMULATOR = 'true';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FUNCTIONS_EMULATOR_HOST = process.env.FUNCTIONS_EMULATOR_HOST || '127.0.0.1:5001';
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-majong-test';

(function assertSafeEmulatorEnvironment() {
  const allowedProjectId = 'demo-majong-test';
  const gcloudProject = process.env.GCLOUD_PROJECT;
  const googleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;

  if (gcloudProject !== allowedProjectId) {
    throw new Error(
      `[SAFETY ABORT] 想定外の GCLOUD_PROJECT="${gcloudProject}" が指定されました。テストは "${allowedProjectId}" でのみ実行できます。`
    );
  }

  if (googleCloudProject && googleCloudProject !== allowedProjectId) {
    throw new Error(
      `[SAFETY ABORT] 想定外の GOOGLE_CLOUD_PROJECT="${googleCloudProject}" が検出されました。本番環境への誤接続を防ぐため中止します。`
    );
  }

  if (process.env.FIREBASE_CONFIG !== undefined) {
    let cfg;
    try {
      cfg = JSON.parse(process.env.FIREBASE_CONFIG);
    } catch (err) {
      throw new Error(
        `[SAFETY ABORT] FIREBASE_CONFIG の JSON 解析に失敗しました: ${err.message}`
      );
    }

    if (!cfg || typeof cfg !== 'object' || cfg.projectId !== allowedProjectId) {
      throw new Error(
        `[SAFETY ABORT] FIREBASE_CONFIG.projectId="${cfg?.projectId}" がテスト用ID "${allowedProjectId}" と一致しません。`
      );
    }
  }

  const isLocalHost = (host) =>
    typeof host === 'string' && /^(127\.0\.0\.1|localhost):\d+$/.test(host);

  if (!isLocalHost(process.env.FIRESTORE_EMULATOR_HOST)) {
    throw new Error(
      `[SAFETY ABORT] FIRESTORE_EMULATOR_HOST="${process.env.FIRESTORE_EMULATOR_HOST}" がローカルEmulatorではありません。`
    );
  }

  if (!isLocalHost(process.env.FIREBASE_AUTH_EMULATOR_HOST)) {
    throw new Error(
      `[SAFETY ABORT] FIREBASE_AUTH_EMULATOR_HOST="${process.env.FIREBASE_AUTH_EMULATOR_HOST}" がローカルEmulatorではありません。`
    );
  }

  if (!isLocalHost(process.env.FUNCTIONS_EMULATOR_HOST)) {
    throw new Error(
      `[SAFETY ABORT] FUNCTIONS_EMULATOR_HOST="${process.env.FUNCTIONS_EMULATOR_HOST}" がローカルEmulatorではありません。`
    );
  }
})();

const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const { logger } = require('firebase-functions');
const fft = require('firebase-functions-test')({
  projectId: process.env.GCLOUD_PROJECT,
});

const myFunctions = require('../index');

const db = admin.firestore();

const wrappedRegister = fft.wrap(myFunctions.registerAccount);
const wrappedLogin = fft.wrap(myFunctions.loginAccount);
const wrappedRecordStats = fft.wrap(myFunctions.recordOnlineMatchStats);

let isFunctionsEmulatorRunning = false;

async function verifyEmulatorsReachable() {
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST;

  // 1. Auth & Firestore Emulator は必須（未起動なら即座にテスト失敗とする）
  try {
    const [fsRes, authRes] = await Promise.all([
      fetch(`http://${firestoreHost}/`),
      fetch(`http://${authHost}/`),
    ]);
    if (!fsRes.ok && fsRes.status >= 500) {
      throw new Error(`Firestore Emulator returned ${fsRes.status}`);
    }
    if (!authRes.ok && authRes.status >= 500) {
      throw new Error(`Auth Emulator returned ${authRes.status}`);
    }
  } catch (err) {
    throw new Error(
      `Firebase Emulator（Auth: ${authHost}, Firestore: ${firestoreHost}）が起動していません。` +
        `firebase emulators:exec 経由で実行してください。詳細: ${err.message}`
    );
  }

  // 2. Functions Emulator の起動確認（トリガー統合テストで使用）
  try {
    await fetch(`http://${functionsHost}/`);
    isFunctionsEmulatorRunning = true;
  } catch {
    isFunctionsEmulatorRunning = false;
  }
}

async function clearEmulatorData() {
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const projectId = process.env.GCLOUD_PROJECT;

  await fetch(
    `http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  await fetch(`http://${authHost}/emulator/v1/projects/${projectId}/accounts`, {
    method: 'DELETE',
  });
}


async function seedProfile(uid, customStats = null) {
  await db.collection('profiles').doc(uid).set({
    uid,
    displayName: uid,
    stats: customStats || {
      gamesPlayed: 0,
      firstPlaceCount: 0,
      totalScore: 0,
      ranks: [0, 0, 0, 0],
      highScore: 0,
    },
  });
}

function makeChange(beforeData, afterData, roomCode) {
  const beforeSnap = fft.firestore.makeDocumentSnapshot(
    beforeData,
    `mahjong_rooms/${roomCode}`
  );
  const afterSnap = fft.firestore.makeDocumentSnapshot(
    afterData,
    `mahjong_rooms/${roomCode}`
  );
  return fft.makeChange(beforeSnap, afterSnap);
}

async function waitForMatchResultDoc(roomCode, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await db.collection('match_results').doc(roomCode).get();
    if (snap.exists) {
      return snap;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timeout: Functions Emulator 上の recordOnlineMatchStats トリガーによる match_results/${roomCode} 作成を確認できませんでした。`
  );
}

before(async () => {
  await verifyEmulatorsReachable();
});

beforeEach(async () => {
  await clearEmulatorData();
});

after(async () => {
  fft.cleanup();
});

// =========================================================
// 【単体テスト】Callable Functions (registerAccount / loginAccount)
// =========================================================
describe('[単体テスト] 1. registerAccount（新規登録・migrated明示・重複拒否・同時競合）', () => {
  it('正常に登録でき、auth_verifiers(migrated: true) / users / profiles が原子的に作成される', async () => {
    const res = await wrappedRegister({
      data: { userId: 'player_1', passCode: 'secret123' },
    });

    assert.equal(res.ok, true);
    assert.equal(res.uid, 'player_1');
    assert.equal(typeof res.customToken, 'string');

    const [vSnap, uSnap, pSnap] = await Promise.all([
      db.collection('auth_verifiers').doc('player_1').get(),
      db.collection('users').doc('player_1').get(),
      db.collection('profiles').doc('player_1').get(),
    ]);

    assert.equal(vSnap.exists, true);
    assert.equal(vSnap.data().migrated, true);
    assert.equal(typeof vSnap.data().passCodeHash, 'string');
    assert.notEqual(vSnap.data().passCodeHash, 'secret123');
    assert.equal(typeof vSnap.data().salt, 'string');
    assert.equal(vSnap.data().failedAttempts, 0);

    assert.equal(uSnap.exists, true);
    assert.equal(uSnap.data().passCode, undefined);
    assert.equal(uSnap.data().stats, undefined);

    assert.equal(pSnap.exists, true);
    assert.equal(pSnap.data().displayName, 'player_1');
    assert.equal(pSnap.data().stats.gamesPlayed, 0);
  });

  it('同一 userId の同時登録では一方のみ成功し、他方は already-exists で拒否される', async () => {
    const results = await Promise.allSettled([
      wrappedRegister({ data: { userId: 'race_user', passCode: 'pass1111' } }),
      wrappedRegister({ data: { userId: 'race_user', passCode: 'pass2222' } }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'already-exists');
  });

  it('不正なID形式・短すぎるパスコードは invalid-argument で拒否される', async () => {
    await assert.rejects(
      () => wrappedRegister({ data: { userId: 'a~b', passCode: 'secret123' } }),
      (err) => err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => wrappedRegister({ data: { userId: 'valid_user', passCode: '123' } }),
      (err) => err.code === 'invalid-argument'
    );
  });
});

describe('[単体テスト] 2. loginAccount（通常ログイン・互換レコード・旧アカウント移行・ロックアウト・同時競合）', () => {
  it('新認証基盤の通常ログインが成功し、途中失敗後の成功で failedAttempts が 0 にリセットされる', async () => {
    await wrappedRegister({ data: { userId: 'normal_user', passCode: 'my_pass_1' } });

    // 2回失敗させる
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        () => wrappedLogin({ data: { userId: 'normal_user', passCode: 'wrong_pass' } }),
        (err) => err.code === 'unauthenticated'
      );
    }
    const midSnap = await db.collection('auth_verifiers').doc('normal_user').get();
    assert.equal(midSnap.data().failedAttempts, 2);

    // 正しい合言葉で通常ログイン成功
    const res = await wrappedLogin({
      data: { userId: 'normal_user', passCode: 'my_pass_1' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.migrated, false);
    assert.equal(typeof res.customToken, 'string');

    const afterSnap = await db.collection('auth_verifiers').doc('normal_user').get();
    assert.equal(afterSnap.data().failedAttempts, 0);
    assert.equal(afterSnap.data().lockUntil, null);
  });

  it('migrated フィールドが存在しない既存 auth_verifiers レコードとも互換ログインでき、migrated: true を補完する', async () => {
    await wrappedRegister({ data: { userId: 'compat_user', passCode: 'compat_99' } });
    // migrated フィールドを削除して既存レコード状態を再現
    await db.collection('auth_verifiers').doc('compat_user').update({
      migrated: admin.firestore.FieldValue.delete(),
    });

    const res = await wrappedLogin({
      data: { userId: 'compat_user', passCode: 'compat_99' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.migrated, false);

    const vSnap = await db.collection('auth_verifiers').doc('compat_user').get();
    assert.equal(vSnap.data().migrated, true);
  });

  it('旧アカウント移行で legacyStats 退避・平文 passCode 削除・profiles 初期作成が行われる', async () => {
    const legacyStats = {
      matches: 42,
      ranks: [15, 12, 10, 5],
      highScore: 68000,
    };

    await db.collection('users').doc('old_user').set({
      uid: 'old_user',
      name: 'ベテラン雀士',
      passCode: 'legacy_pass_99',
      stats: legacyStats,
      friends: [],
    });

    // 誤った合言葉では移行されず旧データがそのまま保持される
    await assert.rejects(
      () => wrappedLogin({ data: { userId: 'old_user', passCode: 'wrong_pass' } }),
      (err) => err.code === 'unauthenticated'
    );
    const unchangedSnap = await db.collection('users').doc('old_user').get();
    assert.equal(unchangedSnap.data().passCode, 'legacy_pass_99');
    assert.deepEqual(unchangedSnap.data().stats, legacyStats);

    // 正しい合言葉で移行成功
    const res = await wrappedLogin({
      data: { userId: 'old_user', passCode: 'legacy_pass_99' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.migrated, true);
    assert.equal(typeof res.customToken, 'string');

    const [vSnap, uSnap, pSnap] = await Promise.all([
      db.collection('auth_verifiers').doc('old_user').get(),
      db.collection('users').doc('old_user').get(),
      db.collection('profiles').doc('old_user').get(),
    ]);

    assert.equal(vSnap.exists, true);
    assert.equal(vSnap.data().migrated, true);
    assert.equal(uSnap.data().passCode, undefined);
    assert.equal(uSnap.data().stats, undefined);
    assert.deepEqual(uSnap.data().legacyStats, legacyStats);

    assert.equal(pSnap.exists, true);
    assert.equal(pSnap.data().displayName, 'ベテラン雀士');
    assert.equal(pSnap.data().stats.gamesPlayed, 0);
  });

  it('旧アカウントに対する連続5回ログイン失敗でロックアウトされ、エラーコード・文言が未存在IDと完全統一される（案A）', async () => {
    await db.collection('users').doc('legacy_lock').set({
      uid: 'legacy_lock',
      name: '旧ロック対象',
      passCode: 'old_secret_1',
    });

    let errUnknown;
    try {
      await wrappedLogin({ data: { userId: 'no_such_id', passCode: 'wrong999' } });
    } catch (e) {
      errUnknown = e;
    }

    let errWrongPass;
    for (let i = 0; i < 5; i++) {
      try {
        await wrappedLogin({ data: { userId: 'legacy_lock', passCode: 'wrong999' } });
      } catch (e) {
        errWrongPass = e;
      }
    }

    // 5回失敗後、正しい旧合言葉でもロックアウト期間中は拒否され、エラーコード・文言が同一であること
    let errLocked;
    try {
      await wrappedLogin({ data: { userId: 'legacy_lock', passCode: 'old_secret_1' } });
    } catch (e) {
      errLocked = e;
    }

    assert.ok(errLocked);
    assert.equal(errUnknown.code, 'unauthenticated');
    assert.equal(errWrongPass.code, 'unauthenticated');
    assert.equal(errLocked.code, 'unauthenticated');
    assert.equal(errUnknown.message, errWrongPass.message);
    assert.equal(errUnknown.message, errLocked.message);

    // 旧平文 passCode も削除されずに保全されていること
    const uSnap = await db.collection('users').doc('legacy_lock').get();
    assert.equal(uSnap.data().passCode, 'old_secret_1');
  });

  it('旧アカウントの初回失敗記録と正しい合言葉による移行が同時実行されても整合性が保たれる', async () => {
    await db.collection('users').doc('race_legacy').set({
      uid: 'race_legacy',
      name: '同時競合テスト',
      passCode: 'correct_pass_7',
    });

    const [wrongRes, rightRes] = await Promise.allSettled([
      wrappedLogin({ data: { userId: 'race_legacy', passCode: 'wrong_pass_0' } }),
      wrappedLogin({ data: { userId: 'race_legacy', passCode: 'correct_pass_7' } }),
    ]);

    assert.equal(wrongRes.status, 'rejected');
    assert.equal(rightRes.status, 'fulfilled');
    assert.equal(rightRes.value.ok, true);
    assert.equal(rightRes.value.migrated, true);

    const [vSnap, uSnap] = await Promise.all([
      db.collection('auth_verifiers').doc('race_legacy').get(),
      db.collection('users').doc('race_legacy').get(),
    ]);
    assert.equal(vSnap.data().migrated, true);
    assert.equal(uSnap.data().passCode, undefined);
  });

  it('既存の profiles/{userId} がある場合は移行・ログイン時に上書きしない', async () => {
    await db.collection('users').doc('keep_prof').set({
      uid: 'keep_prof',
      name: 'OldName',
      passCode: 'pass1234',
    });
    await seedProfile('keep_prof', {
      gamesPlayed: 5,
      firstPlaceCount: 2,
      totalScore: 150000,
      ranks: [2, 1, 1, 1],
      highScore: 45000,
    });
    await db.collection('profiles').doc('keep_prof').update({
      displayName: 'CustomDisplayName',
    });

    const res = await wrappedLogin({
      data: { userId: 'keep_prof', passCode: 'pass1234' },
    });
    assert.equal(res.ok, true);

    const pSnap = await db.collection('profiles').doc('keep_prof').get();
    assert.equal(pSnap.data().displayName, 'CustomDisplayName');
    assert.equal(pSnap.data().stats.gamesPlayed, 5);
  });
});

// =========================================================
// 【単体テスト（疑似イベント）】recordOnlineMatchStats (fft.wrap)
// =========================================================
describe('[単体テスト・疑似イベント] 3. recordOnlineMatchStats（集計・CPU混在・同点順位・バリデーション）', () => {
  it('四麻（人間4名・供託1000点・箱下マイナス点・途中切断含む）で全人間プレイヤーの戦績が一括集計される', async () => {
    await Promise.all(['p00', 'p01', 'p02', 'p03'].map((uid) => seedProfile(uid)));

    const change = makeChange(
      {
        status: 'playing',
        playerCount: 4,
        initialSeatUids: ['p00', 'p01', 'p02', 'p03'],
        seatUids: ['p00', null, 'p02', 'p03'], // p01 は途中切断想定
      },
      {
        status: 'finished',
        playerCount: 4,
        initialSeatUids: ['p00', 'p01', 'p02', 'p03'],
        seatUids: ['p00', null, 'p02', 'p03'],
        scores: [48000, -2000, 31000, 22000], // 合計 99,000 + 供託 1,000 = 100,000
        kyotaku: 1000,
      },
      '4001'
    );

    await wrappedRecordStats({ data: change, params: { code: '4001' } });
    // 二重集計防止のため再実行
    await wrappedRecordStats({ data: change, params: { code: '4001' } });

    const [s0, s1, s2, s3] = await Promise.all(
      ['p00', 'p01', 'p02', 'p03'].map((uid) => db.collection('profiles').doc(uid).get())
    );

    assert.equal(s0.data().stats.gamesPlayed, 1);
    assert.equal(s0.data().stats.firstPlaceCount, 1);
    assert.equal(s0.data().stats.totalScore, 48000);
    assert.deepEqual(s0.data().stats.ranks, [1, 0, 0, 0]);
    assert.equal(s0.data().stats.highScore, 48000);

    // 途中切断でも initialSeatUids により p01 へ4位が記録される
    assert.equal(s1.data().stats.gamesPlayed, 1);
    assert.equal(s1.data().stats.totalScore, -2000);
    assert.deepEqual(s1.data().stats.ranks, [0, 0, 0, 1]);

    assert.deepEqual(s2.data().stats.ranks, [0, 1, 0, 0]);
    assert.deepEqual(s3.data().stats.ranks, [0, 0, 1, 0]);
  });

  it('CPU混在対局（四麻：人間2名＋CPU2名 / 三麻：人間2名＋CPU1名）で人間プレイヤーのみ集計される', async () => {
    await Promise.all(['h00', 'h02', 't00', 't01'].map((uid) => seedProfile(uid)));

    // 四麻：人間2名（席0, 席2）＋ CPU2名（席1, 席3）
    const yonmaCpuChange = makeChange(
      {
        status: 'playing',
        playerCount: 4,
        initialSeatUids: ['h00', null, 'h02', null],
      },
      {
        status: 'finished',
        playerCount: 4,
        initialSeatUids: ['h00', null, 'h02', null],
        scores: [20000, 40000, 30000, 10000], // CPU(席1)が1位、h02(席2)が2位、h00(席0)が3位
        kyotaku: 0,
      },
      '4002'
    );
    await wrappedRecordStats({ data: yonmaCpuChange, params: { code: '4002' } });

    const [h0Snap, h2Snap] = await Promise.all([
      db.collection('profiles').doc('h00').get(),
      db.collection('profiles').doc('h02').get(),
    ]);
    assert.equal(h0Snap.data().stats.gamesPlayed, 1);
    assert.deepEqual(h0Snap.data().stats.ranks, [0, 0, 1, 0]); // 3位
    assert.equal(h2Snap.data().stats.gamesPlayed, 1);
    assert.deepEqual(h2Snap.data().stats.ranks, [0, 1, 0, 0]); // 2位

    // 三麻：人間2名（席0, 席1）＋ CPU1名（席2）、scores 長さ4（4席目0）形式
    const sanmaCpuChange = makeChange(
      {
        status: 'playing',
        playerCount: 3,
        initialSeatUids: ['t00', 't01', null, null],
      },
      {
        status: 'finished',
        playerCount: 3,
        initialSeatUids: ['t00', 't01', null, null],
        scores: [55000, 30000, 20000, 0], // 合計 105,000
        kyotaku: 0,
      },
      '3001'
    );
    await wrappedRecordStats({ data: sanmaCpuChange, params: { code: '3001' } });

    const t0Snap = await db.collection('profiles').doc('t00').get();
    assert.equal(t0Snap.data().stats.gamesPlayed, 1);
    assert.equal(t0Snap.data().stats.firstPlaceCount, 1);
    assert.equal(t0Snap.data().stats.highScore, 55000);
  });

  it('同点時は元の座席順（0 -> 1 -> 2 -> 3）が維持されて順位が記録される', async () => {
    await Promise.all(['tie0', 'tie1', 'tie2', 'tie3'].map((uid) => seedProfile(uid)));

    const change = makeChange(
      {
        status: 'playing',
        playerCount: 4,
        initialSeatUids: ['tie0', 'tie1', 'tie2', 'tie3'],
      },
      {
        status: 'finished',
        playerCount: 4,
        initialSeatUids: ['tie0', 'tie1', 'tie2', 'tie3'],
        scores: [30000, 30000, 20000, 20000],
        kyotaku: 0,
      },
      '4003'
    );

    await wrappedRecordStats({ data: change, params: { code: '4003' } });

    const snaps = await Promise.all(
      ['tie0', 'tie1', 'tie2', 'tie3'].map((uid) => db.collection('profiles').doc(uid).get())
    );
    assert.deepEqual(snaps[0].data().stats.ranks, [1, 0, 0, 0]);
    assert.equal(snaps[0].data().stats.firstPlaceCount, 1);
    assert.deepEqual(snaps[1].data().stats.ranks, [0, 1, 0, 0]);
    assert.equal(snaps[1].data().stats.firstPlaceCount, 0);
    assert.deepEqual(snaps[2].data().stats.ranks, [0, 0, 1, 0]);
    assert.deepEqual(snaps[3].data().stats.ranks, [0, 0, 0, 1]);
  });

  it('profiles/{uid} が未存在の状態で集計されてもプロファイルを自動作成して戦績を記録する', async () => {
    // profiles を事前作成せずに実行
    const change = makeChange(
      {
        status: 'playing',
        playerCount: 3,
        initialSeatUids: ['new_p0', 'new_p1', 'new_p2', null],
      },
      {
        status: 'finished',
        playerCount: 3,
        initialSeatUids: ['new_p0', 'new_p1', 'new_p2', null],
        scores: [45000, 35000, 25000], // 長さ3配列
        kyotaku: 0,
      },
      '3002'
    );

    await wrappedRecordStats({ data: change, params: { code: '3002' } });

    const p0Snap = await db.collection('profiles').doc('new_p0').get();
    assert.equal(p0Snap.exists, true);
    assert.equal(p0Snap.data().stats.gamesPlayed, 1);
    assert.equal(p0Snap.data().stats.firstPlaceCount, 1);
    assert.equal(p0Snap.data().stats.highScore, 45000);
  });

  it('人間1名＋CPUのみの対局（四麻・三麻）は集計をスキップする', async () => {
    await seedProfile('solo_host');

    const change = makeChange(
      {
        status: 'playing',
        playerCount: 4,
        initialSeatUids: ['solo_host', null, null, null],
      },
      {
        status: 'finished',
        playerCount: 4,
        initialSeatUids: ['solo_host', null, null, null],
        scores: [40000, 20000, 20000, 20000],
        kyotaku: 0,
      },
      '1001'
    );

    await wrappedRecordStats({ data: change, params: { code: '1001' } });

    const hostSnap = await db.collection('profiles').doc('solo_host').get();
    assert.equal(hostSnap.data().stats.gamesPlayed, 0);

    const lockSnap = await db.collection('match_results').doc('1001').get();
    assert.equal(lockSnap.exists, true);
    assert.equal(lockSnap.data().skipped, true);
  });

  it('不正な座席構成・不正な scores 配列長・三麻4席目非0・点数保存則違反はすべて拒否する', async () => {
    const validTestUids = ['v00', 'v01', 'v02', 'v03'];
    await Promise.all(validTestUids.map((uid) => seedProfile(uid)));

    const invalidCases = [
      // 1. ホスト席(seat 0)が null
      {
        code: '9001',
        expectedReason: 'invalid_host_uid_at_seat_0',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: [null, 'v01', 'v02', null],
          scores: [25000, 25000, 25000, 25000],
          kyotaku: 0,
        },
      },
      // 2. UID重複
      {
        code: '9002',
        expectedReason: 'duplicate_uid_in_initial_seats',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: ['v00', 'v00', null, null],
          scores: [25000, 25000, 25000, 25000],
          kyotaku: 0,
        },
      },
      // 3. 三麻で4席目が null 以外
      {
        code: '9003',
        expectedReason: 'sanma_fourth_seat_must_be_null',
        data: {
          status: 'finished',
          playerCount: 3,
          initialSeatUids: ['v00', 'v01', 'v02', 'v03'],
          scores: [35000, 35000, 35000],
          kyotaku: 0,
        },
      },
      // 4. 四麻で scores 配列長が3（不正）
      {
        code: '9004',
        expectedReason: 'yonma_scores_length_must_be_4',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: ['v00', 'v01', null, null],
          scores: [40000, 30000, 30000],
          kyotaku: 0,
        },
      },
      // 5. 三麻で scores 長さ4かつ4席目が 0 以外
      {
        code: '9005',
        expectedReason: 'sanma_scores_length_or_fourth_seat_invalid',
        data: {
          status: 'finished',
          playerCount: 3,
          initialSeatUids: ['v00', 'v01', null, null],
          scores: [35000, 35000, 35000, 1000],
          kyotaku: 0,
        },
      },
      // 6. 点数保存則違反（四麻 != 100,000点）
      {
        code: '9006',
        expectedReason: 'score_conservation_failed:165000!=100000',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: ['v00', 'v01', null, null],
          scores: [90000, 25000, 25000, 25000],
          kyotaku: 0,
        },
      },
      // 7. 供託点が1000の倍数でない
      {
        code: '9007',
        expectedReason: 'invalid_kyotaku',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: ['v00', 'v01', null, null],
          scores: [24500, 25000, 25000, 25000],
          kyotaku: 500,
        },
      },
      // 8. UID文字数不足（2文字UID）による形式不正
      {
        code: '9008',
        expectedReason: 'invalid_uid_at_seat_1',
        data: {
          status: 'finished',
          playerCount: 4,
          initialSeatUids: ['v00', 'ab', null, null],
          scores: [25000, 25000, 25000, 25000],
          kyotaku: 0,
        },
      },
    ];

    const warnSpy = mock.method(logger, 'warn', () => {});
    try {
      for (const tc of invalidCases) {
        warnSpy.mock.resetCalls();
        const change = makeChange(
          { status: 'playing', playerCount: tc.data.playerCount },
          tc.data,
          tc.code
        );
        await wrappedRecordStats({ data: change, params: { code: tc.code } });

        const lockSnap = await db.collection('match_results').doc(tc.code).get();
        assert.equal(lockSnap.exists, false, `Case ${tc.code} should be rejected`);

        assert.equal(
          warnSpy.mock.callCount(),
          1,
          `Case ${tc.code} should log validation rejection exactly once`
        );
        const [logMsg, logMeta] = warnSpy.mock.calls[0].arguments;
        assert.equal(logMsg, 'Rejected invalid match payload for stats aggregation');
        assert.deepEqual(logMeta, {
          roomCode: tc.code,
          reason: tc.expectedReason,
        });
      }
    } finally {
      warnSpy.mock.restore();
    }

    const vSnaps = await Promise.all(
      validTestUids.map((uid) => db.collection('profiles').doc(uid).get())
    );
    for (const snap of vSnaps) {
      assert.equal(snap.data().stats.gamesPlayed, 0);
    }
  });
});

// =========================================================
// 【トリガー統合テスト】実際の Firestore 更新による onDocumentUpdated 自動発火検証
// =========================================================
describe('[トリガー統合テスト] 4. Firestore Emulator 実ドキュメント更新による recordOnlineMatchStats 自動発火', () => {
  it('mahjong_rooms/{code} を playing -> finished へ実更新すると Functions Emulator のトリガーが自動発火して戦績を集計する', async (t) => {
    if (!isFunctionsEmulatorRunning) {
      t.skip(
        'Functions Emulator (5001) が未起動のため統合テストをスキップしました。' +
          'firebase emulators:exec --only auth,firestore,functions で実行すると検証されます。'
      );
      return;
    }

    await Promise.all(['int_p0', 'int_p1'].map((uid) => seedProfile(uid)));

    const roomRef = db.collection('mahjong_rooms').doc('7777');
    await roomRef.set({
      roomCode: '7777',
      status: 'playing',
      hostUid: 'int_p0',
      playerCount: 4,
      seatUids: ['int_p0', 'int_p1', null, null],
      memberUids: ['int_p0', 'int_p1'],
      initialSeatUids: ['int_p0', 'int_p1', null, null],
      scores: [25000, 25000, 25000, 25000],
      kyotaku: 0,
    });

    // 実際の Firestore ドキュメント更新（playing -> finished）を実行
    await roomRef.update({
      status: 'finished',
      scores: [42000, 28000, 15000, 15000],
      kyotaku: 0,
    });

    // Functions Emulator 上のトリガー完了（match_results/7777 生成）を待機
    const resultSnap = await waitForMatchResultDoc('7777');
    assert.equal(resultSnap.data().skipped, false);

    const [p0Snap, p1Snap] = await Promise.all([
      db.collection('profiles').doc('int_p0').get(),
      db.collection('profiles').doc('int_p1').get(),
    ]);

    assert.equal(p0Snap.data().stats.gamesPlayed, 1);
    assert.equal(p0Snap.data().stats.firstPlaceCount, 1);
    assert.equal(p0Snap.data().stats.totalScore, 42000);

    assert.equal(p1Snap.data().stats.gamesPlayed, 1);
    assert.equal(p1Snap.data().stats.firstPlaceCount, 0);
    assert.equal(p1Snap.data().stats.totalScore, 28000);
  });
});
