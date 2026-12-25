// フォロー一覧の「1,000人の壁」を、他人の一覧をたどって越える。
//
// note.comは自分のフォロー一覧を新しい順に1,000人までしか返さない。
// ただしログイン中に「誰かの」フォロー/フォロワー一覧を読むと、そこに並ぶ1人ずつに
// 自分との関係（isFollowing / isFollowed）が付いてくる。1回の通信で20人ぶん分かる。
// 自分がフォロー中の人の一覧を順に読んでいけば、自分の一覧では切れている古い
// フォロー先が「フォロー中」の印つきで見つかる。
//
// 読み取り（GET）だけで成り立つ。フォローや解除はここでは一切しない。
// background.js からは importScripts で、テストからは require で読み込む。

const CRAWL_DEFAULTS = {
  // 1秒に3〜4回で読むと数百回で429になった。1.5秒間隔では止められていない。
  // まず1秒で読み、一度でも止められたら、それ以降は1.5秒に戻す（onBlocked で次回以降にも伝える）。
  delayMs: 1000,
  safeDelayMs: 1500,
  blockWaitMs: 10 * 60 * 1000, // 429/403が返ったら10分待ってやり直す
  maxBlocks: 4, // 4回続いたら中止
  heartbeatMs: 20 * 1000, // 待っている間も画面へ知らせる（Service Workerを眠らせない役目も兼ねる）
  retryDelayMs: 5000, // 5xxや通信失敗は1回だけ待って投げ直す
  maxRequests: 3000, // 1回の実行で送る通信の上限（約75分）
  staleLimit: 3, // 新しい「フォロー中」が3ページ続けて出なければ、その一覧は打ち切る
  // 直近3ページの成績が全体の平均のこの割合を下回った一覧を切り上げる仕組み。0で使わない。
  // 2万人規模の作り物で試すと、切り上げたほうが9割に届くまでの通信が増えた（逆効果）ので切ってある。
  lowYieldRatio: 0,
  lowYieldWarmup: 30,
  maxPage: 50, // 51ページ目は空で返る
  perPage: 20, // これより大きくしても20件しか返らない
  saveEvery: 40, // 一覧を40本読むごとに途中経過を保存する
  // 見つかる人が減ってきたら、そこで終える。直近この回数の通信で、新しく見つかった
  // 「フォロー中」がこの人数に届かなければ終わり。残りは他人の一覧にほとんど出てこない人で、
  // 探し続けても1人見つけるのに何十秒もかかる。全員に届くまで回すと何時間にもなる。
  slowWindow: 120,
  slowMinFresh: 30,
  doneRatio: 0.98, // 退会した人などで人数は合い切らないので、ほぼ届いたら終わる
  maxSavedAgeMs: 24 * 60 * 60 * 1000, // 印は読んだ時点のもの。古い途中経過は使わない
};

const NOTE_API = "https://note.com/api/v2";

// 途中経過の形。これと違う番号で保存されたものは使わない。
// 2: 解除済みの人が「フォロー中」のまま残っていた古い途中経過を捨てるために上げた。
const SNAPSHOT_VERSION = 2;

// overrides: 探している間にこの拡張機能でフォロー/解除した人（urlname → 今フォロー中か）。
//   保存する途中経過へ反映し、解除済みの人が次回「フォロー中」として出てこないようにする。
// onBlocked: note.comに止められたときに呼ぶ。次回から間隔を広げるための合図。
async function crawlFollowGraph({ username, fetchJson, sleep, emit, load, save, clear, cancelled, now, options, overrides, onBlocked }) {
  const opt = { ...CRAWL_DEFAULTS, ...(options || {}) };
  const clock = now || (() => Date.now());
  const me = String(username || "").toLowerCase();
  if (!me) throw new Error("note IDが分かりませんでした");

  let requests = 0;
  let lastRequestAt = null;
  let blocks = 0;
  let delayMs = opt.delayMs;

  // 一覧やプロフィールを1回読む。間隔・アクセス過多のときの待ちはここで面倒を見る。
  // plain: 止められても待たずにそのまま返す（ログイン確認用。未ログインが403で返っても10分待たない）
  async function request(url, plain) {
    let retried = false;
    for (;;) {
      if (cancelled()) return { status: -1 };
      const wait = lastRequestAt === null ? 0 : lastRequestAt + delayMs - clock();
      if (wait > 0) await sleep(wait);
      lastRequestAt = clock();
      requests += 1;
      const response = await fetchJson(url);

      if (!plain && (response.status === 429 || response.status === 403)) {
        blocks += 1;
        if (delayMs < opt.safeDelayMs) {
          delayMs = opt.safeDelayMs;
          if (onBlocked) await onBlocked();
        }
        if (blocks >= opt.maxBlocks) {
          throw new Error("note.comに何度もアクセスを止められたため中止しました。時間をおいてもう一度押すと続きから始まります");
        }
        let remaining = opt.blockWaitMs;
        while (remaining > 0 && !cancelled()) {
          emit({ kind: "wait", remainingMs: remaining });
          const step = Math.min(opt.heartbeatMs, remaining);
          await sleep(step);
          remaining -= step;
        }
        continue;
      }
      if ((response.status === 0 || response.status >= 500) && !retried) {
        retried = true;
        await sleep(opt.retryDelayMs);
        continue;
      }
      if (response.status === 200) blocks = 0;
      return response;
    }
  }

  // 1. ログイン中のアカウントが対象と同じか確かめる。違えば何もしない。
  //    他人としてログインしていると、印がその人との関係になってしまう。
  const current = await request(`${NOTE_API}/current_user`, true);
  if (current.status === -1) return null;
  const currentName = current.body && current.body.data && current.body.data.urlname;
  if (current.status !== 200 || !currentName) {
    throw new Error("note.comにログインしていないようです。note.comを開いてログインしてからお試しください");
  }
  if (String(currentName).toLowerCase() !== me) {
    throw new Error("note.comにログイン中のアカウントが、調べているnote IDと違います。同じアカウントでログインしてからお試しください");
  }

  const profile = await request(`${NOTE_API}/creators/${encodeURIComponent(username)}`);
  if (profile.status === -1) return null;
  const followingCount = Number(profile.body && profile.body.data && profile.body.data.followingCount) || 0;
  if (profile.status !== 200 || !followingCount) {
    throw new Error("フォロー中の人数を取得できませんでした。時間をおいてもう一度お試しください");
  }

  // 自分と関係のある人だけ覚える（フォロー中か、フォローされているか）。
  // 無関係な人まで覚えると数万人になり、保存しきれない。
  const people = new Map();
  const doneLists = new Set(); // 読み終えた一覧（urlname:種類）。二度読まない
  let confirmed = 0; // 「自分がフォロー中」と確認できた人数

  const category = (p) => {
    if (p.withdrawal) return "none"; // 退会した人は解除もフォローもできない
    if (p.isFollowing && !p.isFollowed) return "oneWay";
    if (p.isFollowed && !p.isFollowing) return "followBack";
    return "none";
  };
  const emitPerson = (p) =>
    emit({
      kind: "person",
      category: category(p),
      key: p.key,
      urlname: p.urlname,
      name: p.name,
      profileImage: p.profileImage,
      visible: p.visible === true,
    });

  const saved = await load();
  const resumed = !!(
    saved &&
    saved.version === SNAPSHOT_VERSION &&
    String(saved.username || "").toLowerCase() === me &&
    clock() - (saved.savedAt || 0) < opt.maxSavedAgeMs
  );
  if (resumed) {
    (saved.people || []).forEach((p) => people.set(p.urlname, p));
    (saved.doneLists || []).forEach((id) => doneLists.add(id));
    people.forEach((p) => {
      if (p.isFollowing) confirmed += 1;
      if (category(p) !== "none") emitPerson(p);
    });
  }

  const snapshot = () => {
    const changed = overrides ? overrides() : null;
    return {
      version: SNAPSHOT_VERSION,
      username,
      savedAt: clock(),
      people: [...people.values()].map((p) =>
        changed && changed.has(p.urlname) ? { ...p, isFollowing: changed.get(p.urlname) } : p
      ),
      doneLists: [...doneLists],
    };
  };
  const stats = (extra) =>
    emit({ kind: "stats", requests, confirmed, followingCount, lists: doneLists.size, resumed, ...(extra || {}) });

  // 一覧の1人ぶんを記録する。新しく「フォロー中」と分かった人なら true。
  function record(entry, markVisible) {
    const urlname = entry && entry.urlname;
    if (!urlname || String(urlname).toLowerCase() === me) return false;
    const isFollowing = entry.isFollowing === true;
    const isFollowed = entry.isFollowed === true;
    const before = people.get(urlname);
    if (!before && !isFollowing && !isFollowed) return false;

    const person = {
      key: entry.key,
      urlname,
      name: entry.nickname || entry.name || urlname,
      profileImage: entry.userProfileImagePath || null,
      isFollowing,
      isFollowed,
      followerCount: Number(entry.followerCount) || 0,
      followingCount: Number(entry.followingCount) || 0,
      withdrawal: entry.withdrawal === true,
      visible: markVisible || (before ? before.visible === true : false),
    };
    people.set(urlname, person);

    const wasFollowing = before ? before.isFollowing : false;
    if (isFollowing && !wasFollowing) confirmed += 1;
    if (!isFollowing && wasFollowing) confirmed -= 1;
    if (!before || category(before) !== category(person)) {
      if (before || category(person) !== "none") emitPerson(person);
    }
    return isFollowing && !wasFollowing;
  }

  // 速くする工夫。通信の間隔は詰められない（詰めるとnote.comに止められる）ので、
  // 1回の通信で見つかる人数を増やす。どんな一覧がよく当たるかを、読みながら覚える。
  // 2万人規模の作り物では、ほぼ全員に届くまでの通信が6,000回超から約1,700回に減った。
  // 種類（followers / followings）と、持ち主が自分をフォローしているかどうかで4つに分け、
  // それぞれ「通信1回あたり何人見つかったか」を数える。次に読む一覧選びに使う。
  const arms = new Map();
  let crawlPages = 0;
  let crawlFresh = 0;
  const armKey = (kind, owner) => `${kind}:${owner && owner.isFollowed ? "mutual" : "oneway"}`;
  const armYield = (key) => {
    const arm = arms.get(key);
    const overall = crawlPages > 0 ? crawlFresh / crawlPages : 1;
    // まだほとんど読んでいない分け方は、全体の平均と同じと見なして一度は試す。
    if (!arm || arm.pages < 5) return Math.max(overall, 0.01);
    return Math.max(arm.fresh / arm.pages, 0.01);
  };

  // 直近 slowWindow 回の通信で見つかった人数。少なくなったら探すのをやめる。
  const windowFresh = [];
  let windowSum = 0;
  const noteYield = (fresh) => {
    windowFresh.push(fresh);
    windowSum += fresh;
    if (windowFresh.length > opt.slowWindow) windowSum -= windowFresh.shift();
  };
  const slowedDown = () =>
    opt.slowWindow > 0 && windowFresh.length >= opt.slowWindow && windowSum < opt.slowMinFresh;

  const budgetLeft = () => requests < opt.maxRequests;
  const reached = () => confirmed >= followingCount * opt.doneRatio;

  // 一覧を1本読む。own: 自分自身の一覧（打ち切らずに最後まで読む）。
  async function readList(owner, kind, own) {
    const id = `${owner}:${kind}`;
    const key = own ? null : armKey(kind, people.get(owner));
    const recent = []; // 直近3ページで新しく見つかった人数
    let stale = 0;
    for (let page = 1; page <= opt.maxPage; page += 1) {
      if (cancelled() || !budgetLeft()) return; // 読みかけ。次回また読む
      const response = await request(
        `${NOTE_API}/creators/${encodeURIComponent(owner)}/${kind}?page=${page}&per=${opt.perPage}`
      );
      if (response.status === -1) return;
      if (response.status === 0) throw new Error("note.comへ接続できなくなりました。note.comのタブを開いたままにして、もう一度お試しください");
      const data = response.status === 200 && response.body ? response.body.data : null;
      // 終わりを過ぎると data が [] で返る。非公開・退会などで読めない一覧も飛ばす。
      if (!data || Array.isArray(data) || !Array.isArray(data.follows) || data.follows.length === 0) break;

      let fresh = 0;
      data.follows.forEach((entry) => {
        if (record(entry, own && kind === "followings")) fresh += 1;
      });
      stale = fresh > 0 ? 0 : stale + 1;
      if (page % 5 === 0) stats();
      if (data.isLastPage) break;
      if (own) continue;

      crawlPages += 1;
      crawlFresh += fresh;
      noteYield(fresh);
      const arm = arms.get(key) || { pages: 0, fresh: 0 };
      arm.pages += 1;
      arm.fresh += fresh;
      arms.set(key, arm);
      recent.push(fresh);
      if (recent.length > 3) recent.shift();

      if (stale >= opt.staleLimit || reached() || slowedDown()) break;
      if (opt.lowYieldRatio > 0 && recent.length === 3 && crawlPages >= opt.lowYieldWarmup) {
        const recentAvg = (recent[0] + recent[1] + recent[2]) / 3;
        if (recentAvg < (crawlFresh / crawlPages) * opt.lowYieldRatio) break;
      }
    }
    doneLists.add(id);
  }

  // 次に読む一覧。読める人数（一覧は1,000人までしか返らない）と、
  // その分け方のこれまでの当たりやすさを掛けて、いちばん見込みの高いものを選ぶ。
  function pickNext() {
    const listCap = opt.maxPage * opt.perPage;
    let best = null;
    people.forEach((p) => {
      if (!p.isFollowing || p.withdrawal) return;
      [["followers", p.followerCount], ["followings", p.followingCount]].forEach(([kind, count]) => {
        if (count <= 0 || doneLists.has(`${p.urlname}:${kind}`)) return;
        const score = Math.min(count, listCap) * armYield(armKey(kind, p));
        if (!best || score > best.score) best = { owner: p.urlname, kind, score };
      });
    });
    return best;
  }

  let reason = "budget";
  let listsSinceSave = 0;
  try {
    // 2. 自分の一覧（見えている1,000人ずつ）。ここで出た人が出発点になる。
    for (const kind of ["followings", "followers"]) {
      if (!doneLists.has(`${username}:${kind}`)) await readList(username, kind, true);
      stats();
    }

    // 3. たどる
    for (;;) {
      if (cancelled()) return null;
      if (reached()) {
        reason = "reached";
        break;
      }
      if (slowedDown()) {
        reason = "slow";
        break;
      }
      if (!budgetLeft()) break;
      const next = pickNext();
      if (!next) {
        reason = "exhausted";
        break;
      }
      await readList(next.owner, next.kind, false);
      stats();
      listsSinceSave += 1;
      if (listsSinceSave >= opt.saveEvery) {
        listsSinceSave = 0;
        await save(snapshot());
      }
    }
  } finally {
    // 中止・エラー・画面を閉じた場合も、ここまでの分は残して次回続きから始める。
    await save(snapshot());
  }

  // 最後まで行ったなら途中経過は捨てる。残すと、解除したあとの再実行で古い印が出る。
  if (reason !== "budget") await clear();
  stats({ final: true, reason });
  return { reason, requests, confirmed, followingCount };
}

if (typeof module !== "undefined") module.exports = { crawlFollowGraph, CRAWL_DEFAULTS };
