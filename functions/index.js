const crypto = require('node:crypto');
const admin = require('firebase-admin');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { logger } = require('firebase-functions');

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const { FieldValue, Timestamp } = require('firebase-admin/firestore');

const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';
const USER_ID_REGEX = /^[a-zA-Z0-9_-]{3,16}$/;
const MIN_PASSCODE_LEN = 4;
const MAX_PASSCODE_LEN = 64;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15分
const MIN_AUTH_RESPONSE_MS = 250;
const UNIFIED_AUTH_ERROR_MSG = 'IDまたは合言葉が正しくありません。';

// =========================================================
// 暗号化・タイミング均一化ヘルパー
// =========================================================
function generateSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPassCode(passCode, salt) {
  return crypto.scryptSync(passCode, salt, 64).toString('hex');
}

function verifyHashedPassCode(passCode, salt, expectedHashHex) {
  const actualBuf = crypto.scryptSync(passCode, salt, 64);
  const expectedBuf = Buffer.from(expectedHashHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function constantTimeStringEqual(a, b) {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function runDummyHash() {
  crypto.scryptSync('dummy_passcode_timing_equalizer', '00112233445566778899aabbccddeeff', 64);
}

async function ensureMinDuration(startMs, minMs = MIN_AUTH_RESPONSE_MS) {
  const elapsed = Date.now() - startMs;
  if (elapsed < minMs) {
    await new Promise((resolve) => setTimeout(resolve, minMs - elapsed));
  }
}

function isValidUserIdFormat(userId) {
  return typeof userId === 'string' && USER_ID_REGEX.test(userId);
}

function isValidPassCodeFormat(passCode) {
  return (
    typeof passCode === 'string' &&
    passCode.length >= MIN_PASSCODE_LEN &&
    passCode.length <= MAX_PASSCODE_LEN
  );
}

function buildInitialProfile(userId, displayName) {
  const safeName =
    typeof displayName === 'string' &&
    displayName.trim().length >= 1 &&
    displayName.trim().length <= 16
      ? displayName.trim()
      : userId;

  return {
    uid: userId,
    displayName: safeName,
    stats: {
      gamesPlayed: 0,
      firstPlaceCount: 0,
      totalScore: 0,
      ranks: [0, 0, 0, 0],
      highScore: 0,
      updatedAt: FieldValue.serverTimestamp(),
    },
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

// =========================================================
// 1. 新規アカウント登録 (registerAccount)
// =========================================================
exports.registerAccount = onCall(
  {
    region: 'asia-northeast1',
    enforceAppCheck: !IS_EMULATOR,
  },
  async (request) => {
    const data = request.data || {};
    const userId = typeof data.userId === 'string' ? data.userId.trim() : '';
    const passCode = data.passCode;

    if (!isValidUserIdFormat(userId)) {
      throw new HttpsError(
        'invalid-argument',
        'ユーザーIDは3〜16文字の半角英数字・アンダースコア・ハイフンのみ使用できます。'
      );
    }
    if (!isValidPassCodeFormat(passCode)) {
      throw new HttpsError(
        'invalid-argument',
        `合言葉は${MIN_PASSCODE_LEN}〜${MAX_PASSCODE_LEN}文字で入力してください。`
      );
    }

    const verifierRef = db.collection('auth_verifiers').doc(userId);
    const userRef = db.collection('users').doc(userId);
    const profileRef = db.collection('profiles').doc(userId);

    const salt = generateSalt();
    const passCodeHash = hashPassCode(passCode, salt);

    await db.runTransaction(async (tx) => {
      const [verifierSnap, userSnap] = await tx.getAll(verifierRef, userRef);
      if (verifierSnap.exists || userSnap.exists) {
        throw new HttpsError('already-exists', 'このIDは既に使用されています。');
      }

      tx.create(verifierRef, {
        userId,
        migrated: true,
        passCodeHash,
        salt,
        failedAttempts: 0,
        lockUntil: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.create(userRef, {
        uid: userId,
        name: userId,
        friends: [],
        localStats: {
          matches: 0,
          ranks: [0, 0, 0, 0],
          highScore: 0,
          yakumanCount: 0,
          yakumanLog: [],
          bestHand: null,
        },
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.create(profileRef, buildInitialProfile(userId, userId));
    });

    const customToken = await admin.auth().createCustomToken(userId);
    return {
      ok: true,
      uid: userId,
      customToken,
    };
  }
);

// =========================================================
// 2. ログインおよび旧アカウント移行 (loginAccount)
// =========================================================
exports.loginAccount = onCall(
  {
    region: 'asia-northeast1',
    enforceAppCheck: !IS_EMULATOR,
  },
  async (request) => {
    const startMs = Date.now();
    const data = request.data || {};
    const userId = typeof data.userId === 'string' ? data.userId.trim() : '';
    const passCode = data.passCode;

    if (!isValidUserIdFormat(userId) || !isValidPassCodeFormat(passCode)) {
      runDummyHash();
      await ensureMinDuration(startMs);
      throw new HttpsError('unauthenticated', UNIFIED_AUTH_ERROR_MSG);
    }

    const verifierRef = db.collection('auth_verifiers').doc(userId);
    const userRef = db.collection('users').doc(userId);
    const profileRef = db.collection('profiles').doc(userId);
    const nowMs = Date.now();

    const txResult = await db.runTransaction(async (tx) => {
      const [verifierSnap, userSnap, profileSnap] = await tx.getAll(
        verifierRef,
        userRef,
        profileRef
      );

      // パターンA: auth_verifiers/{userId} が既に存在する場合
      // （新認証済みレコード、既存互換 migrated===undefined レコード、および未移行ロック管理レコード）
      if (verifierSnap.exists) {
        const vData = verifierSnap.data() || {};
        const lockUntilMs =
          vData.lockUntil && typeof vData.lockUntil.toMillis === 'function'
            ? vData.lockUntil.toMillis()
            : 0;

        if (lockUntilMs > nowMs) {
          runDummyHash();
          return { status: 'locked' };
        }

        const isUnmigratedLockRecord =
          vData.migrated === false ||
          typeof vData.passCodeHash !== 'string' ||
          typeof vData.salt !== 'string';

        // A-1: 未移行アカウントの失敗履歴レコードが存在する状態での再試行
        if (isUnmigratedLockRecord) {
          if (!userSnap.exists) {
            runDummyHash();
            return { status: 'failed' };
          }
          const uData = userSnap.data() || {};
          const legacyPass = typeof uData.passCode === 'string' ? uData.passCode : '';
          const matched = Boolean(legacyPass) && constantTimeStringEqual(passCode, legacyPass);

          if (!matched) {
            runDummyHash();
            const nextAttempts = (Number(vData.failedAttempts) || 0) + 1;
            const nextLockUntil =
              nextAttempts >= MAX_FAILED_ATTEMPTS
                ? Timestamp.fromMillis(nowMs + LOCKOUT_DURATION_MS)
                : null;

            tx.update(verifierRef, {
              failedAttempts: nextAttempts,
              lockUntil: nextLockUntil,
              updatedAt: FieldValue.serverTimestamp(),
            });
            return { status: 'failed' };
          }

          // 正しい旧合言葉で一致 → ハッシュ化して移行完了・失敗カウンタリセット
          const salt = generateSalt();
          const passCodeHash = hashPassCode(passCode, salt);

          tx.update(verifierRef, {
            migrated: true,
            passCodeHash,
            salt,
            failedAttempts: 0,
            lockUntil: null,
            migratedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          const userPatch = {
            passCode: FieldValue.delete(),
            stats: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (uData.stats !== undefined && uData.legacyStats === undefined) {
            userPatch.legacyStats = uData.stats;
          }
          tx.update(userRef, userPatch);

          if (!profileSnap.exists) {
            tx.create(profileRef, buildInitialProfile(userId, uData.name));
          }

          return { status: 'ok', migrated: true };
        }

        // A-2: 新認証基盤へ移行済み（migrated: true または互換 migrated === undefined）
        const matched = verifyHashedPassCode(passCode, vData.salt, vData.passCodeHash);

        if (!matched) {
          const nextAttempts = (Number(vData.failedAttempts) || 0) + 1;
          const nextLockUntil =
            nextAttempts >= MAX_FAILED_ATTEMPTS
              ? Timestamp.fromMillis(nowMs + LOCKOUT_DURATION_MS)
              : null;

          tx.update(verifierRef, {
            failedAttempts: nextAttempts,
            lockUntil: nextLockUntil,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { status: 'failed' };
        }

        const verifierUpdate = {
          failedAttempts: 0,
          lockUntil: null,
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (vData.migrated !== true) {
          verifierUpdate.migrated = true;
        }
        tx.update(verifierRef, verifierUpdate);

        // profiles が未存在の場合のみ初期作成（既存プロフィールは上書きしない）
        if (!profileSnap.exists) {
          const existingName = userSnap.exists ? userSnap.data()?.name : userId;
          tx.create(profileRef, buildInitialProfile(userId, existingName));
        }

        return { status: 'ok', migrated: false };
      }

      // パターンB: auth_verifiers 未存在・旧 users/{userId} のみ存在（初回移行または初回失敗記録）
      if (userSnap.exists) {
        const uData = userSnap.data() || {};
        const legacyPass = typeof uData.passCode === 'string' ? uData.passCode : '';

        if (!legacyPass || !constantTimeStringEqual(passCode, legacyPass)) {
          runDummyHash();
          // 未移行アカウントへの連続試行制限のため、失敗履歴レコードを原子的に作成
          tx.create(verifierRef, {
            userId,
            migrated: false,
            passCodeHash: null,
            salt: null,
            failedAttempts: 1,
            lockUntil: null,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { status: 'failed' };
        }

        const salt = generateSalt();
        const passCodeHash = hashPassCode(passCode, salt);

        tx.create(verifierRef, {
          userId,
          migrated: true,
          passCodeHash,
          salt,
          failedAttempts: 0,
          lockUntil: null,
          migratedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });

        const userPatch = {
          passCode: FieldValue.delete(),
          stats: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (uData.stats !== undefined && uData.legacyStats === undefined) {
          userPatch.legacyStats = uData.stats;
        }
        tx.update(userRef, userPatch);

        if (!profileSnap.exists) {
          tx.create(profileRef, buildInitialProfile(userId, uData.name));
        }

        return { status: 'ok', migrated: true };
      }

      // パターンC: 存在しないID（列挙防止のため均一処理）
      runDummyHash();
      return { status: 'failed' };
    });

    await ensureMinDuration(startMs);

    // 案A: 未存在ID・パスコード不一致・ロック中のすべてでエラーコード・文言を統一
    if (txResult.status !== 'ok') {
      throw new HttpsError('unauthenticated', UNIFIED_AUTH_ERROR_MSG);
    }

    const customToken = await admin.auth().createCustomToken(userId);
    return {
      ok: true,
      uid: userId,
      customToken,
      migrated: Boolean(txResult.migrated),
    };
  }
);

// =========================================================
// 3. オンライン戦績集計 (recordOnlineMatchStats)
// =========================================================
function validateMatchPayload(roomCode, data) {
  if (!data || typeof data !== 'object') {
    return { valid: false, reason: 'missing_room_data' };
  }

  const playerCount = data.playerCount;
  if (playerCount !== 3 && playerCount !== 4) {
    return { valid: false, reason: 'invalid_player_count' };
  }

  // initialSeatUids: 長さ4配列、席0(ホスト)は有効UID必須、CPU席はnull許容、三麻は席3がnull必須
  const initialSeatUids = data.initialSeatUids;
  if (!Array.isArray(initialSeatUids) || initialSeatUids.length !== 4) {
    return { valid: false, reason: 'invalid_initial_seat_uids_shape' };
  }
  if (!isValidUserIdFormat(initialSeatUids[0])) {
    return { valid: false, reason: 'invalid_host_uid_at_seat_0' };
  }
  if (playerCount === 3 && initialSeatUids[3] !== null) {
    return { valid: false, reason: 'sanma_fourth_seat_must_be_null' };
  }

  const seenUids = new Set();
  for (let i = 0; i < 4; i++) {
    const uid = initialSeatUids[i];
    if (uid !== null) {
      if (!isValidUserIdFormat(uid)) {
        return { valid: false, reason: `invalid_uid_at_seat_${i}` };
      }
      if (seenUids.has(uid)) {
        return { valid: false, reason: 'duplicate_uid_in_initial_seats' };
      }
      seenUids.add(uid);
    }
  }

  // scores の配列長・型・範囲・点数保存則検証
  // 四麻: 長さ4・合計 + kyotaku === 100,000
  // 三麻: 長さ3 または 長さ4(4席目が0)・合計 + kyotaku === 105,000
  const scores = data.scores;
  if (!Array.isArray(scores)) {
    return { valid: false, reason: 'invalid_scores_not_array' };
  }
  if (playerCount === 4) {
    if (scores.length !== 4) {
      return { valid: false, reason: 'yonma_scores_length_must_be_4' };
    }
  } else {
    const validSanmaLen =
      scores.length === 3 || (scores.length === 4 && scores[3] === 0);
    if (!validSanmaLen) {
      return { valid: false, reason: 'sanma_scores_length_or_fourth_seat_invalid' };
    }
  }

  let scoreSum = 0;
  for (let i = 0; i < playerCount; i++) {
    const s = scores[i];
    if (
      typeof s !== 'number' ||
      !Number.isInteger(s) ||
      s < -500000 ||
      s > 500000
    ) {
      return { valid: false, reason: `invalid_score_value_at_${i}` };
    }
    scoreSum += s;
  }

  const kyotaku = data.kyotaku;
  if (
    typeof kyotaku !== 'number' ||
    !Number.isInteger(kyotaku) ||
    kyotaku < 0 ||
    kyotaku % 1000 !== 0
  ) {
    return { valid: false, reason: 'invalid_kyotaku' };
  }

  const expectedTotal = playerCount === 4 ? 100000 : 105000;
  if (scoreSum + kyotaku !== expectedTotal) {
    return {
      valid: false,
      reason: `score_conservation_failed:${scoreSum + kyotaku}!=${expectedTotal}`,
    };
  }

  // 順位算出：index.html の現行仕様に合わせ、得点降順・同点は元の座席順(0 -> 1 -> 2 -> 3)を維持
  // ※明示的な dealerIdx（起家）優先ではなく、配列の座席順維持（安定ソート挙動）と一致
  const activeSeats = [];
  for (let i = 0; i < playerCount; i++) {
    activeSeats.push({ seatIdx: i, uid: initialSeatUids[i], score: scores[i] });
  }
  const sorted = [...activeSeats].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.seatIdx - b.seatIdx;
  });

  const rankBySeat = new Map();
  sorted.forEach((entry, idx) => {
    rankBySeat.set(entry.seatIdx, idx + 1);
  });

  const humanParticipants = activeSeats
    .filter((entry) => entry.uid !== null)
    .map((entry) => ({
      seatIdx: entry.seatIdx,
      uid: entry.uid,
      score: entry.score,
      rank: rankBySeat.get(entry.seatIdx),
    }));

  return {
    valid: true,
    roomCode,
    playerCount,
    initialSeatUids,
    scores: scores.slice(0, playerCount),
    kyotaku,
    humanParticipants,
  };
}

exports.recordOnlineMatchStats = onDocumentUpdated(
  {
    document: 'mahjong_rooms/{code}',
    region: 'asia-northeast1',
  },
  async (event) => {
    const beforeData = event.data?.before?.data();
    const afterData = event.data?.after?.data();
    const roomCode = event.params.code;

    if (!beforeData || !afterData) {
      return;
    }

    // playing -> finished 遷移のみ処理
    if (beforeData.status !== 'playing' || afterData.status !== 'finished') {
      return;
    }

    const parsed = validateMatchPayload(roomCode, afterData);
    if (!parsed.valid) {
      logger.warn('Rejected invalid match payload for stats aggregation', {
        roomCode,
        reason: parsed.reason,
      });
      return;
    }

    const matchResultRef = db.collection('match_results').doc(roomCode);

    await db.runTransaction(async (tx) => {
      const resultSnap = await tx.get(matchResultRef);
      if (resultSnap.exists) {
        // 二重集計防止
        return;
      }

      // 人間1名＋CPUのみの対局は集計対象外（スキップ記録のみ残す）
      if (parsed.humanParticipants.length < 2) {
        tx.create(matchResultRef, {
          roomCode,
          skipped: true,
          reason: 'insufficient_human_players',
          humanCount: parsed.humanParticipants.length,
          processedAt: FieldValue.serverTimestamp(),
        });
        return;
      }

      const profileRefs = parsed.humanParticipants.map((p) =>
        db.collection('profiles').doc(p.uid)
      );
      const profileSnaps = await tx.getAll(...profileRefs);

      parsed.humanParticipants.forEach((participant, index) => {
        const pRef = profileRefs[index];
        const pSnap = profileSnaps[index];
        const pData = pSnap.exists ? pSnap.data() || {} : {};
        const prevStats =
          pData.stats && typeof pData.stats === 'object' ? pData.stats : {};

        const prevGames = Number(prevStats.gamesPlayed) || 0;
        const prevFirsts = Number(prevStats.firstPlaceCount) || 0;
        const prevTotalScore = Number(prevStats.totalScore) || 0;
        const prevRanks =
          Array.isArray(prevStats.ranks) && prevStats.ranks.length === 4
            ? [...prevStats.ranks.map((n) => Number(n) || 0)]
            : [0, 0, 0, 0];

        prevRanks[participant.rank - 1] += 1;

        const nextHighScore =
          prevGames === 0 || typeof prevStats.highScore !== 'number'
            ? participant.score
            : Math.max(prevStats.highScore, participant.score);

        const nextStats = {
          gamesPlayed: prevGames + 1,
          firstPlaceCount: prevFirsts + (participant.rank === 1 ? 1 : 0),
          totalScore: prevTotalScore + participant.score,
          ranks: prevRanks,
          highScore: nextHighScore,
          updatedAt: FieldValue.serverTimestamp(),
        };

        if (pSnap.exists) {
          tx.update(pRef, {
            stats: nextStats,
            updatedAt: FieldValue.serverTimestamp(),
          });
        } else {
          tx.set(pRef, {
            uid: participant.uid,
            displayName: participant.uid,
            stats: nextStats,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      });

      tx.create(matchResultRef, {
        roomCode,
        skipped: false,
        playerCount: parsed.playerCount,
        initialSeatUids: parsed.initialSeatUids,
        scores: parsed.scores,
        kyotaku: parsed.kyotaku,
        processedAt: FieldValue.serverTimestamp(),
      });
    });
  }
);
