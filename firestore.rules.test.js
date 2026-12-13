const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require('@firebase/rules-unit-testing');
const {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  collection,
  getDocs,
  addDoc,
  Timestamp,
} = require('firebase/firestore');

const PROJECT_ID = 'demo-majong-test';
let testEnv;

function authedDb(uid) {
  return testEnv.authenticatedContext(uid).firestore();
}

function unauthedDb() {
  return testEnv.unauthenticatedContext().firestore();
}

async function seedProfiles(...uids) {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const uid of uids) {
      await setDoc(doc(db, 'profiles', uid), {
        uid,
        displayName: uid,
        stats: {
          gamesPlayed: 0,
          firstPlaceCount: 0,
          totalScore: 0,
          ranks: [0, 0, 0, 0],
          highScore: 0,
        },
      });
    }
  });
}

before(async () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: '127.0.0.1',
      port: 8080,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

describe('1. 未認証アクセス制御', () => {
  it('未認証ユーザーは全オンラインコレクションの読み書きを拒否される', async () => {
    await seedProfiles('alice');
    const anon = unauthedDb();

    await assertFails(getDoc(doc(anon, 'profiles', 'alice')));
    await assertFails(getDoc(doc(anon, 'users', 'alice')));
    await assertFails(getDoc(doc(anon, 'mahjong_rooms', '1234')));
    await assertFails(getDoc(doc(anon, 'chats', 'alice~bob')));
    await assertFails(
      setDoc(doc(anon, 'feedbacks', 'fb1'), {
        senderUid: 'alice',
        text: 'test',
        createdAt: Timestamp.now(),
      })
    );
  });
});

describe('2. users と profiles の権限・改ざん防止', () => {
  it('users は本人のみ get/update 可、list・他人閲覧・passCode/stats保存・legacyStats改ざん/deleteField削除は禁止', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', 'alice'), {
        uid: 'alice',
        name: 'Alice',
        friends: [],
        localStats: { matches: 1 },
        legacyStats: { matches: 10 },
      });
    });

    const aliceDb = authedDb('alice');
    const bobDb = authedDb('bob');

    await assertSucceeds(getDoc(doc(aliceDb, 'users', 'alice')));
    await assertSucceeds(
      updateDoc(doc(aliceDb, 'users', 'alice'), {
        name: 'Alice2',
        localStats: { matches: 2 },
      })
    );

    await assertFails(getDocs(collection(aliceDb, 'users')));
    await assertFails(getDoc(doc(bobDb, 'users', 'alice')));
    await assertFails(updateDoc(doc(bobDb, 'users', 'alice'), { name: 'Hacked' }));
    await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { passCode: '1234' }));
    await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { stats: { gamesPlayed: 99 } }));

    // legacyStats の値変更および deleteField() による削除の両方を拒否
    await assertFails(
      updateDoc(doc(aliceDb, 'users', 'alice'), { legacyStats: { matches: 999 } })
    );
    await assertFails(
      updateDoc(doc(aliceDb, 'users', 'alice'), { legacyStats: deleteField() })
    );
  });

  it('profiles はログイン済みユーザーが get 可、list と stats・未許可フィールドのクライアント更新は禁止', async () => {
    await seedProfiles('alice', 'bob');
    const aliceDb = authedDb('alice');
    const bobDb = authedDb('bob');

    await assertSucceeds(getDoc(doc(bobDb, 'profiles', 'alice')));
    await assertFails(getDocs(collection(bobDb, 'profiles')));

    await assertSucceeds(updateDoc(doc(aliceDb, 'profiles', 'alice'), { displayName: 'NewAlice' }));

    await assertFails(
      updateDoc(doc(aliceDb, 'profiles', 'alice'), {
        'stats.firstPlaceCount': 100,
      })
    );
    await assertFails(
      updateDoc(doc(aliceDb, 'profiles', 'alice'), {
        stats: { gamesPlayed: 50 },
      })
    );
    await assertFails(
      updateDoc(doc(aliceDb, 'profiles', 'alice'), {
        isAdmin: true,
      })
    );
  });
});

describe('3. mahjong_rooms のCPU混在対局許容・点数合計検証・メタデータ検証・座席不変保護', () => {
  it('四麻(playerCount==4)で「人間1名＋CPU」「人間2名＋CPU」「人間4名全員」の開始を許容し、不正座席・点数保存則違反・開始後座席変更を拒否する', async () => {
    await seedProfiles('host1', 'guest1', 'guest2', 'guest3');
    const hostDb = authedDb('host1');

    // ケースA: 人間1名＋CPU3名での lobby -> playing 遷移（allSeatProfilesExist が null を無視することを確認）
    const soloRoomRef = doc(hostDb, 'mahjong_rooms', '1111');
    await assertSucceeds(
      setDoc(soloRoomRef, {
        roomCode: '1111',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 4,
        seatUids: ['host1', null, null, null],
        memberUids: ['host1'],
        initialSeatUids: null,
        seatNames: ['Host1', 'CPU1', 'CPU2', 'CPU3'],
        seatIsHuman: [true, false, false, false],
      })
    );
    await assertSucceeds(
      updateDoc(soloRoomRef, {
        status: 'playing',
        initialSeatUids: ['host1', null, null, null],
        scores: [25000, 25000, 25000, 25000],
        kyotaku: 0,
      })
    );

    // ケースB: 人間2名＋CPU2名での lobby -> playing 遷移
    const duoRoomRef = doc(hostDb, 'mahjong_rooms', '1212');
    await assertSucceeds(
      setDoc(duoRoomRef, {
        roomCode: '1212',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 4,
        seatUids: ['host1', 'guest1', null, null],
        memberUids: ['host1', 'guest1'],
        initialSeatUids: null,
      })
    );
    await assertSucceeds(
      updateDoc(duoRoomRef, {
        status: 'playing',
        initialSeatUids: ['host1', 'guest1', null, null],
      })
    );

    // ケースC: メインルーム（メタデータ検証・不正開始拒否・人間4名全員開始・終局点数保存則）
    const roomRef = doc(hostDb, 'mahjong_rooms', '1234');

    // lobby 作成（scores 等の終局用フィールドは作成時禁止）
    await assertFails(
      setDoc(roomRef, {
        roomCode: '1234',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 4,
        seatUids: ['host1', null, null, null],
        memberUids: ['host1'],
        initialSeatUids: null,
        scores: [25000, 25000, 25000, 25000],
      })
    );

    await assertSucceeds(
      setDoc(roomRef, {
        roomCode: '1234',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 4,
        gameMode: 'hanchan',
        seatUids: ['host1', 'guest1', 'guest2', null],
        memberUids: ['host1', 'guest1', 'guest2'],
        initialSeatUids: null,
        seatNames: ['Host1', 'Guest1', 'Guest2', ''],
        seatIsHuman: [true, true, true, false],
        seatProfilesJson: '[]',
      })
    );

    // メタデータ（seatNames / seatIsHuman / seatProfilesJson）の不正形式を拒否
    await assertFails(updateDoc(roomRef, { seatNames: ['Host1', 'Guest1', 'Guest2'] }));
    await assertFails(updateDoc(roomRef, { seatNames: ['a'.repeat(17), 'Guest1', 'Guest2', ''] }));
    await assertFails(updateDoc(roomRef, { seatIsHuman: [true, 'yes', true, false] }));
    await assertFails(updateDoc(roomRef, { seatProfilesJson: 'x'.repeat(8193) }));

    // lobby 中の scores 書き込み・不変フィールド変更・サーバー管理フィールド汚染は拒否
    await assertFails(updateDoc(roomRef, { scores: [25000, 25000, 25000, 25000] }));
    await assertFails(updateDoc(roomRef, { gameMode: 'tonpuu' }));
    await assertFails(updateDoc(roomRef, { statsRecorded: true }));

    // 不正: initialSeatUids 不一致・UID重複・架空UID
    await assertFails(
      updateDoc(roomRef, {
        status: 'playing',
        seatUids: ['host1', 'guest1', 'guest2', 'guest3'],
        memberUids: ['host1', 'guest1', 'guest2', 'guest3'],
        initialSeatUids: ['host1', 'guest1', 'guest2', null],
      })
    );
    await assertFails(
      updateDoc(roomRef, {
        status: 'playing',
        seatUids: ['host1', 'guest1', 'guest1', 'guest3'],
        memberUids: ['host1', 'guest1', 'guest3'],
        initialSeatUids: ['host1', 'guest1', 'guest1', 'guest3'],
      })
    );
    await assertFails(
      updateDoc(roomRef, {
        status: 'playing',
        seatUids: ['host1', 'guest1', 'guest2', 'ghost99'],
        memberUids: ['host1', 'guest1', 'guest2', 'ghost99'],
        initialSeatUids: ['host1', 'guest1', 'guest2', 'ghost99'],
      })
    );

    // 正常: 人間4名全員着席での lobby -> playing 遷移
    await assertSucceeds(
      updateDoc(roomRef, {
        status: 'playing',
        seatUids: ['host1', 'guest1', 'guest2', 'guest3'],
        memberUids: ['host1', 'guest1', 'guest2', 'guest3'],
        initialSeatUids: ['host1', 'guest1', 'guest2', 'guest3'],
        seatNames: ['Host1', 'Guest1', 'Guest2', 'Guest3'],
        seatIsHuman: [true, true, true, true],
        scores: [25000, 25000, 25000, 25000],
        kyotaku: 0,
      })
    );

    // playing 中の seatUids / memberUids / initialSeatUids 変更はすべて拒否
    await assertFails(
      updateDoc(roomRef, {
        seatUids: ['host1', null, 'guest2', 'guest3'],
        memberUids: ['host1', 'guest2', 'guest3'],
      })
    );
    await assertFails(
      updateDoc(roomRef, {
        initialSeatUids: ['host1', null, 'guest2', 'guest3'],
      })
    );

    // playing 中のCPU代打フラグ(seatIsHuman)更新・点数保存則適合スコア更新は許可、合計不一致スコアは拒否
    await assertFails(
      updateDoc(roomRef, {
        scores: [50000, 25000, 25000, 25000], // 合計 125,000（不正）
        kyotaku: 0,
      })
    );
    await assertSucceeds(
      updateDoc(roomRef, {
        seatIsHuman: [true, false, true, true],
        scores: [33000, 17000, 25000, 25000],
        kyotaku: 0,
      })
    );

    // 不正: finished 遷移時の合計点数違反・範囲外
    await assertFails(
      updateDoc(roomRef, {
        status: 'finished',
        scores: [40000, 20000, 20000, 10000], // 合計 90,000 != 100,000
        kyotaku: 0,
      })
    );
    await assertFails(
      updateDoc(roomRef, {
        status: 'finished',
        scores: [600000, -500000, 0, 0], // 上限 500,000 超過
        kyotaku: 0,
      })
    );

    // 正常: finished 遷移（供託1,000点 + 持ち点合計99,000点 = 100,000点、箱下マイナス許容）
    await assertSucceeds(
      updateDoc(roomRef, {
        status: 'finished',
        scores: [48000, -2000, 31000, 22000],
        kyotaku: 1000,
      })
    );

    // finished 後の scores 改ざん・巻き戻し・closed 遷移時のスコア同時改ざんはすべて拒否
    await assertFails(updateDoc(roomRef, { scores: [90000, 10000, 0, 0] }));
    await assertFails(updateDoc(roomRef, { status: 'playing' }));
    await assertFails(
      updateDoc(roomRef, {
        status: 'closed',
        scores: [90000, 10000, 0, 0],
      })
    );

    // 正常: finished -> closed
    await assertSucceeds(updateDoc(roomRef, { status: 'closed' }));
  });

  it('三麻(playerCount==3)で「人間1名＋CPU」「人間2名＋CPU」「人間3名全員」の開始を許容し、4席目非nullや点数合計105,000点違反を拒否する', async () => {
    await seedProfiles('host1', 'guest1', 'guest2', 'guest3');
    const hostDb = authedDb('host1');

    // 1. 人間1名＋CPU2名での開始許可
    const sanmaSoloRef = doc(hostDb, 'mahjong_rooms', '3111');
    await assertSucceeds(
      setDoc(sanmaSoloRef, {
        roomCode: '3111',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 3,
        seatUids: ['host1', null, null, null],
        memberUids: ['host1'],
        initialSeatUids: null,
      })
    );
    await assertSucceeds(
      updateDoc(sanmaSoloRef, {
        status: 'playing',
        initialSeatUids: ['host1', null, null, null],
      })
    );

    // 2. 人間2名＋CPU1名での開始許可
    const sanmaDuoRef = doc(hostDb, 'mahjong_rooms', '3222');
    await assertSucceeds(
      setDoc(sanmaDuoRef, {
        roomCode: '3222',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 3,
        seatUids: ['host1', 'guest1', null, null],
        memberUids: ['host1', 'guest1'],
        initialSeatUids: null,
      })
    );
    await assertSucceeds(
      updateDoc(sanmaDuoRef, {
        status: 'playing',
        initialSeatUids: ['host1', 'guest1', null, null],
      })
    );

    // 3. 人間3名全員での開始許可・4席目非null拒否・点数保存則検証
    const roomRef = doc(hostDb, 'mahjong_rooms', '3333');
    await assertSucceeds(
      setDoc(roomRef, {
        roomCode: '3333',
        status: 'lobby',
        hostUid: 'host1',
        playerCount: 3,
        seatUids: ['host1', 'guest1', 'guest2', null],
        memberUids: ['host1', 'guest1', 'guest2'],
        initialSeatUids: null,
      })
    );

    // 不正: 三麻で4席目にUIDを入れた状態での playing 遷移
    await assertFails(
      updateDoc(roomRef, {
        status: 'playing',
        seatUids: ['host1', 'guest1', 'guest2', 'guest3'],
        memberUids: ['host1', 'guest1', 'guest2', 'guest3'],
        initialSeatUids: ['host1', 'guest1', 'guest2', 'guest3'],
      })
    );

    // 正常: 人間3名全員で lobby -> playing 遷移
    await assertSucceeds(
      updateDoc(roomRef, {
        status: 'playing',
        initialSeatUids: ['host1', 'guest1', 'guest2', null],
        scores: [35000, 35000, 35000, 0],
        kyotaku: 0,
      })
    );

    // 不正: 三麻で合計100,000点（四麻基準）での finished 遷移は拒否
    await assertFails(
      updateDoc(roomRef, {
        status: 'finished',
        scores: [50000, 30000, 20000, 0],
        kyotaku: 0,
      })
    );

    // 正常: 三麻で合計105,000点（供託1,000点＋持ち点104,000点）での finished 遷移
    await assertSucceeds(
      updateDoc(roomRef, {
        status: 'finished',
        scores: [54000, 30000, 20000, 0],
        kyotaku: 1000,
      })
    );
  });
});

describe('4. seats / events / actions / join_replies のアクセス制御と不正投稿対策', () => {
  it('他席の seats/{seatIdx} や events の閲覧を拒否し、対象座席本人のみ許可する', async () => {
    await seedProfiles('host1', 'guest1', 'guest2', 'outsider');
    const hostDb = authedDb('host1');
    const guest1Db = authedDb('guest1');
    const guest2Db = authedDb('guest2');
    const outsiderDb = authedDb('outsider');

    await setDoc(doc(hostDb, 'mahjong_rooms', '5678'), {
      roomCode: '5678',
      status: 'lobby',
      hostUid: 'host1',
      playerCount: 4,
      seatUids: ['host1', 'guest1', 'guest2', null],
      memberUids: ['host1', 'guest1', 'guest2'],
      initialSeatUids: null,
    });
    await updateDoc(doc(hostDb, 'mahjong_rooms', '5678'), {
      status: 'playing',
      initialSeatUids: ['host1', 'guest1', 'guest2', null],
    });

    await setDoc(doc(hostDb, 'mahjong_rooms', '5678', 'seats', '1'), {
      seq: 1,
      stateJson: '{"myHand":["1m"]}',
    });
    await setDoc(doc(hostDb, 'mahjong_rooms', '5678', 'seats', '2'), {
      seq: 1,
      stateJson: '{"myHand":["9p"]}',
    });
    await setDoc(doc(hostDb, 'mahjong_rooms', '5678', 'seats', '1', 'events', 'ev1'), {
      msgJson: '{"type":"chat"}',
    });

    await assertSucceeds(getDoc(doc(guest1Db, 'mahjong_rooms', '5678', 'seats', '1')));
    await assertFails(getDoc(doc(guest1Db, 'mahjong_rooms', '5678', 'seats', '2')));
    await assertFails(getDoc(doc(guest2Db, 'mahjong_rooms', '5678', 'seats', '1')));
    await assertFails(getDoc(doc(outsiderDb, 'mahjong_rooms', '5678', 'seats', '1')));

    await assertSucceeds(
      getDoc(doc(guest1Db, 'mahjong_rooms', '5678', 'seats', '1', 'events', 'ev1'))
    );
    await assertFails(
      getDoc(doc(guest2Db, 'mahjong_rooms', '5678', 'seats', '1', 'events', 'ev1'))
    );
    await assertSucceeds(
      deleteDoc(doc(guest1Db, 'mahjong_rooms', '5678', 'seats', '1', 'events', 'ev1'))
    );
  });

  it('actions は状態・ロール・アクション種別・UID・形式を厳格に検証し不正投稿を拒否する', async () => {
    await seedProfiles('host1', 'guest1', 'joiner1', 'outsider');
    const hostDb = authedDb('host1');
    const guest1Db = authedDb('guest1');
    const joinerDb = authedDb('joiner1');
    const outsiderDb = authedDb('outsider');

    const roomRef = doc(hostDb, 'mahjong_rooms', '2222');
    await setDoc(roomRef, {
      roomCode: '2222',
      status: 'lobby',
      hostUid: 'host1',
      playerCount: 4,
      seatUids: ['host1', 'guest1', null, null],
      memberUids: ['host1', 'guest1'],
      initialSeatUids: null,
    });

    // ロビー中・未着席ユーザー: uid 省略・他人なりすまし・chat/discard 投稿は拒否
    await assertFails(
      setDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'actions', 'bad_no_uid'), {
        type: 'join',
      })
    );
    await assertFails(
      setDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'actions', 'bad_spoof'), {
        uid: 'guest1',
        type: 'join',
      })
    );
    await assertFails(
      setDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'actions', 'bad_chat'), {
        uid: 'joiner1',
        type: 'chat',
        text: '勝手に入室前チャット',
      })
    );
    await assertFails(
      setDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'actions', 'bad_discard'), {
        uid: 'joiner1',
        type: 'discard',
        tile: '1m',
      })
    );

    // ロビー中・未着席ユーザー: 自分の uid を持つ入室要求(join)のみ許可
    await assertSucceeds(
      setDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'actions', 'act_join'), {
        uid: 'joiner1',
        type: 'join',
        name: 'Joiner1',
      })
    );

    // ロビー中・着席済みメンバー: chat / leave / ready は許可、discard や重複 join は拒否
    await assertSucceeds(
      setDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'actions', 'act_lobby_chat'), {
        uid: 'guest1',
        type: 'chat',
        text: 'よろしくお願いします',
      })
    );
    await assertFails(
      setDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'actions', 'act_lobby_dup_join'), {
        uid: 'guest1',
        type: 'join',
      })
    );
    await assertFails(
      setDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'actions', 'act_lobby_discard'), {
        uid: 'guest1',
        type: 'discard',
        tile: '1m',
      })
    );

    // CPU混在で対局開始（playing）
    await updateDoc(roomRef, {
      status: 'playing',
      initialSeatUids: ['host1', 'guest1', null, null],
    });

    // 対局中: 部外者は join も discard も全面拒否
    await assertFails(
      setDoc(doc(outsiderDb, 'mahjong_rooms', '2222', 'actions', 'act_out_join'), {
        uid: 'outsider',
        type: 'join',
      })
    );
    await assertFails(
      setDoc(doc(outsiderDb, 'mahjong_rooms', '2222', 'actions', 'act_out_discard'), {
        uid: 'outsider',
        type: 'discard',
        tile: '1m',
      })
    );

    // 対局中: 参加者本人の打牌アクションは許可、未許可フィールドは拒否
    await assertSucceeds(
      setDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'actions', 'act_play_discard'), {
        uid: 'guest1',
        type: 'discard',
        tile: '9p',
      })
    );
    await assertFails(
      setDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'actions', 'act_play_extra'), {
        uid: 'guest1',
        type: 'discard',
        tile: '9p',
        maliciousPayload: 'hack',
      })
    );

    // join_replies のアクセス権（ホスト作成・対象ユーザー本人のみ閲覧/削除可、他者は拒否）
    await assertSucceeds(
      setDoc(doc(hostDb, 'mahjong_rooms', '2222', 'join_replies', 'joiner1'), {})
    );
    await assertFails(getDoc(doc(guest1Db, 'mahjong_rooms', '2222', 'join_replies', 'joiner1')));
    await assertSucceeds(getDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'join_replies', 'joiner1')));
    await assertSucceeds(deleteDoc(doc(joinerDb, 'mahjong_rooms', '2222', 'join_replies', 'joiner1')));
  });
});

describe('5. チャット ID衝突対策・Lazy Migration・旧履歴(alice_bob)非破壊保全・メッセージ検証', () => {
  it('["a_b", "ccc"] と ["aaa", "b_c"] が ~ 区切りで衝突せず分離され、不正形式はすべて拒否される', async () => {
    await seedProfiles('a_b', 'ccc', 'aaa', 'b_c', 'outsider');
    const abDb = authedDb('a_b');
    const aaaDb = authedDb('aaa');
    const outsiderDb = authedDb('outsider');

    await assertSucceeds(getDoc(doc(abDb, 'chats', 'a_b~ccc')));
    await assertFails(getDocs(collection(abDb, 'chats', 'a_b~ccc', 'messages')));
    await assertFails(
      addDoc(collection(abDb, 'chats', 'a_b~ccc', 'messages'), {
        senderUid: 'a_b',
        senderName: 'a_b',
        text: 'hello',
        createdAt: Timestamp.now(),
      })
    );

    await assertFails(
      setDoc(doc(abDb, 'chats', 'a_b~ccc'), {
        participants: ['ccc', 'a_b'],
      })
    );
    await assertFails(
      setDoc(doc(abDb, 'chats', 'a_b_ccc'), {
        participants: ['a_b', 'ccc'],
      })
    );
     // 存在しないユーザーとのチャット作成は拒否
    await assertFails(
      setDoc(doc(abDb, 'chats', 'a_b~no_such_user'), {
        participants: ['a_b', 'no_such_user'],
      })
    );

    // 余計なフィールドを含むチャット作成は拒否
    await assertFails(
      setDoc(doc(abDb, 'chats', 'a_b~ccc'), {
        participants: ['a_b', 'ccc'],
        unexpectedField: 'not allowed',
      })
    );
    await assertSucceeds(
      setDoc(doc(abDb, 'chats', 'a_b~ccc'), {
        participants: ['a_b', 'ccc'],
      })
    );
    await assertSucceeds(
      setDoc(doc(aaaDb, 'chats', 'aaa~b_c'), {
        participants: ['aaa', 'b_c'],
      })
    );

    await assertFails(getDoc(doc(aaaDb, 'chats', 'a_b~ccc')));
    await assertFails(getDoc(doc(outsiderDb, 'chats', 'a_b~ccc')));

    await assertFails(
      updateDoc(doc(abDb, 'chats', 'a_b~ccc'), {
        participants: ['a_b', 'outsider'],
      })
    );
    await assertFails(deleteDoc(doc(abDb, 'chats', 'a_b~ccc')));
  });

  it('旧形式 chats/alice_bob/messages を削除・移動せず保全しつつ、新形式 chats/alice~bob のみ Lazy Migration する', async () => {
    await seedProfiles('alice', 'bob');
    const aliceDb = authedDb('alice');
    const bobDb = authedDb('bob');

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'chats', 'alice_bob', 'messages', 'legacy_msg_1'), {
        senderUid: 'alice',
        senderName: 'Alice',
        text: '旧_区切り形式のメッセージ履歴',
        createdAt: Timestamp.now(),
      });
    });

    await assertFails(
      setDoc(doc(aliceDb, 'chats', 'alice_bob'), {
        participants: ['alice', 'bob'],
      })
    );
    await assertFails(getDocs(collection(aliceDb, 'chats', 'alice_bob', 'messages')));

    await assertFails(
      setDoc(doc(aliceDb, 'chats', 'alice~bob'), {
        participants: ['bob', 'alice'],
      })
    );
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const legacySnap = await getDoc(
        doc(ctx.firestore(), 'chats', 'alice_bob', 'messages', 'legacy_msg_1')
      );
      assert.equal(legacySnap.exists(), true);
      assert.equal(legacySnap.data().text, '旧_区切り形式のメッセージ履歴');
    });

    const [res1, res2] = await Promise.allSettled([
      setDoc(doc(aliceDb, 'chats', 'alice~bob'), { participants: ['alice', 'bob'] }),
      setDoc(doc(bobDb, 'chats', 'alice~bob'), { participants: ['alice', 'bob'] }),
    ]);
    const fulfilledCount = [res1, res2].filter((r) => r.status === 'fulfilled').length;
    assert.equal(fulfilledCount, 1);

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore();
      const legacySnap = await getDoc(
        doc(adminDb, 'chats', 'alice_bob', 'messages', 'legacy_msg_1')
      );
      assert.equal(legacySnap.exists(), true);
      assert.equal(legacySnap.data().text, '旧_区切り形式のメッセージ履歴');

      const newMsgsBeforePost = await getDocs(
        collection(adminDb, 'chats', 'alice~bob', 'messages')
      );
      assert.equal(newMsgsBeforePost.size, 0);
    });

    await assertSucceeds(getDoc(doc(bobDb, 'chats', 'alice~bob')));
    await assertSucceeds(
      addDoc(collection(bobDb, 'chats', 'alice~bob', 'messages'), {
        senderUid: 'bob',
        senderName: 'Bob',
        text: '移行後メッセージ',
        createdAt: Timestamp.now(),
      })
    );
    await assertFails(
      addDoc(collection(bobDb, 'chats', 'alice~bob', 'messages'), {
        senderUid: 'bob',
        senderName: 'Bob',
        text: '未許可フィールド付きメッセージ',
        createdAt: Timestamp.now(),
        unauthorizedField: 'ng',
      })
    );
  });
});

describe('6. feedbacks 及びサーバー専用コレクションのアクセス制御', () => {
  it('feedbacks は許可フィールド・型・サイズ以内の作成のみ許可し、読み取り・不正フィールドは拒否する', async () => {
    const aliceDb = authedDb('alice');

    await assertSucceeds(
      setDoc(doc(aliceDb, 'feedbacks', 'fb1'), {
        version: 'Ver.18.5',
        category: '要望',
        text: '改善要望です',
        senderName: 'Alice',
        senderUid: 'alice',
        createdAt: Timestamp.now(),
      })
    );

    await assertFails(
      setDoc(doc(aliceDb, 'feedbacks', 'fb_extra'), {
        senderUid: 'alice',
        text: 'test',
        createdAt: Timestamp.now(),
        adminApproved: true,
      })
    );

    await assertFails(
      setDoc(doc(aliceDb, 'feedbacks', 'fb_long'), {
        senderUid: 'alice',
        text: 'a'.repeat(1001),
        createdAt: Timestamp.now(),
      })
    );

    await assertFails(getDoc(doc(aliceDb, 'feedbacks', 'fb1')));
    await assertFails(getDocs(collection(aliceDb, 'feedbacks')));

    await assertFails(getDoc(doc(aliceDb, 'auth_verifiers', 'alice')));
    await assertFails(setDoc(doc(aliceDb, 'auth_verifiers', 'alice'), { salt: 'x' }));

    await assertFails(getDoc(doc(aliceDb, 'match_results', '1234')));
    await assertFails(setDoc(doc(aliceDb, 'match_results', '1234'), { skipped: true }));
  });
});
