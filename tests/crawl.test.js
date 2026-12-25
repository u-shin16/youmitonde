// node tests/crawl.test.js で実行する。作り物のフォロー関係で「たどる」処理を確かめる。
const assert = require("assert");
const { crawlFollowGraph } = require("../extension/crawl.js");

// 一覧は新しい順に perPage×maxPage 人までしか返さない、というnote.comの壁を再現する。
function makeWorld({ users = 400, following = 200, perPage = 5, maxPage = 4, seed = 7 } = {}) {
  let x = seed;
  const rand = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const names = Array.from({ length: users }, (_, i) => `u${i}`);
  const iFollow = new Set(names.slice(0, following));
  const followsMe = new Set(names.filter((_, i) => i % 3 === 0));
  const out = new Map(names.map((n) => [n, []]));
  const inn = new Map(names.map((n) => [n, []]));
  // フォロー中の人どうしは互いによくつながっている、という現実の偏りを入れる
  names.forEach((a) => {
    for (let k = 0; k < 12; k += 1) {
      const b = names[Math.floor(rand() * (iFollow.has(a) ? following : users))];
      if (a === b || out.get(a).includes(b)) continue;
      out.get(a).push(b);
      inn.get(b).push(a);
    }
  });
  const entry = (n) => ({
    key: `k-${n}`,
    urlname: n,
    nickname: n.toUpperCase(),
    isFollowing: iFollow.has(n),
    isFollowed: followsMe.has(n),
    followerCount: inn.get(n).length,
    followingCount: out.get(n).length,
    withdrawal: false,
  });
  const listOf = (owner, kind) => {
    if (owner === "me") return kind === "followings" ? [...iFollow].reverse() : [...followsMe].reverse();
    return (kind === "followings" ? out : inn).get(owner) || [];
  };
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    const path = url.replace("https://note.com/api/v2/", "");
    if (path === "current_user") return { status: 200, body: { data: { urlname: world.loginAs } } };
    if (path === "creators/me") return { status: 200, body: { data: { followingCount: following } } };
    const m = path.match(/^creators\/([^/]+)\/(followings|followers)\?page=(\d+)&per=(\d+)$/);
    assert(m, `想定外のURL: ${url}`);
    const page = Number(m[3]);
    if (world.blockOnce && calls.length === world.blockOnce) return { status: 429, body: null };
    if (page > maxPage) return { status: 200, body: { data: [] } };
    const all = listOf(m[1], m[2]);
    const slice = all.slice((page - 1) * perPage, page * perPage);
    if (slice.length === 0) return { status: 200, body: { data: [] } };
    return {
      status: 200,
      body: { data: { follows: slice.map(entry), isLastPage: page * perPage >= all.length || page === maxPage } },
    };
  };
  const world = { fetchJson, calls, iFollow, followsMe, loginAs: "me", blockOnce: 0, perPage, maxPage };
  return world;
}

function harness(world, options) {
  let t = 0;
  let stored = null;
  const events = [];
  const run = (extra = {}) =>
    crawlFollowGraph({
      username: "me",
      fetchJson: world.fetchJson,
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      emit: (e) => events.push(e),
      load: async () => stored,
      save: async (s) => {
        stored = JSON.parse(JSON.stringify(s));
      },
      clear: async () => {
        stored = null;
      },
      cancelled: () => false,
      options: { perPage: world.perPage, maxPage: world.maxPage, ...options },
      ...extra,
    });
  return { run, events, time: () => t, stored: () => stored };
}

const latest = (events) => {
  const people = new Map();
  events.filter((e) => e.kind === "person").forEach((e) => people.set(e.urlname, e));
  return people;
};

(async () => {
  // 1. 見えている20人の先まで見つかり、片思いの判定が正しい
  {
    const world = makeWorld();
    const h = harness(world, { maxRequests: 5000 });
    const result = await h.run();
    assert(result.confirmed > 150, `確認できた人数が少ない: ${result.confirmed}`);
    assert(result.confirmed <= 200);
    const people = latest(h.events);
    let hiddenOneWay = 0;
    people.forEach((p) => {
      const expected = world.iFollow.has(p.urlname) && !world.followsMe.has(p.urlname)
        ? "oneWay"
        : world.followsMe.has(p.urlname) && !world.iFollow.has(p.urlname)
          ? "followBack"
          : "none";
      assert.strictEqual(p.category, expected, p.urlname);
      if (p.category === "oneWay" && !p.visible) hiddenOneWay += 1;
    });
    assert(hiddenOneWay > 80, `壁の先の片思いが少ない: ${hiddenOneWay}`);
    assert(world.calls.every((u) => u.startsWith("https://note.com/api/v2/")));
    // 同じ一覧の同じページを二度読まない
    assert.strictEqual(new Set(world.calls).size, world.calls.length);
    // 通信の間隔は1秒以上
    assert(h.time() >= (world.calls.length - 1) * 1000);
    console.log(`1 ok: ${result.confirmed}/200人を確認、通信${result.requests}回、理由=${result.reason}`);
  }

  // 2. ログイン中のアカウントが違えば、一覧を1本も読まずに止まる
  {
    const world = makeWorld();
    world.loginAs = "someone-else";
    const h = harness(world);
    await assert.rejects(h.run(), /アカウントが、調べているnote IDと違います/);
    assert.strictEqual(world.calls.length, 1);
    console.log("2 ok: アカウント違いで停止");
  }

  // 3. 通信の上限で止まり、次の実行は続きから（読み終えた一覧を読み直さない）
  {
    const world = makeWorld();
    const h = harness(world, { maxRequests: 60 });
    const first = await h.run();
    assert.strictEqual(first.reason, "budget");
    assert(h.stored(), "途中経過が保存されていない");
    const doneBefore = new Set(h.stored().doneLists);
    const callsBefore = world.calls.length;
    const second = await h.run({ options: { perPage: world.perPage, maxPage: world.maxPage, maxRequests: 5000 } });
    assert(second.confirmed > first.confirmed);
    const reread = world.calls.slice(callsBefore).filter((u) => {
      const m = u.match(/creators\/([^/]+)\/(followings|followers)\?/);
      return m && doneBefore.has(`${m[1]}:${m[2]}`);
    });
    assert.strictEqual(reread.length, 0, "読み終えた一覧を読み直している");
    assert.strictEqual(h.stored(), null, "最後まで行ったら途中経過を消す");
    console.log(`3 ok: ${first.confirmed}人で中断 → 続きから${second.confirmed}人`);
  }

  // 4. 429が返ったら10分待ってやり直す。4回続いたら中止して途中経過を残す
  {
    const world = makeWorld();
    world.blockOnce = 30;
    const h = harness(world, { maxRequests: 5000 });
    const result = await h.run();
    assert(result.confirmed > 150);
    assert(h.events.some((e) => e.kind === "wait"));
    assert(h.time() >= 10 * 60 * 1000);

    const blocked = makeWorld();
    const real = blocked.fetchJson;
    blocked.fetchJson = async (url) => (blocked.calls.length >= 40 ? { status: 403, body: null } : real(url));
    const h2 = harness(blocked, { maxRequests: 5000 });
    await assert.rejects(h2.run(), /中止しました/);
    assert(h2.stored() && h2.stored().people.length > 0);
    console.log("4 ok: 429で待機、連続4回で中止");
  }
  // 5. 見つかる人が減ってきたら、読める一覧が残っていても終える（全員に届くまで何時間も回さない）
  {
    // 人数だけ多く見せる：実際にたどって届くのは200人だが、フォロー中は2,000人と返す
    const inflate = (world) => {
      const real = world.fetchJson;
      world.fetchJson = async (url) =>
        url.endsWith("/creators/me") ? { status: 200, body: { data: { followingCount: 2000 } } } : real(url);
      return world;
    };
    const all = harness(inflate(makeWorld()), { maxRequests: 5000, slowWindow: 0 });
    const full = await all.run();
    assert.strictEqual(full.reason, "exhausted");

    const h = harness(inflate(makeWorld()), { maxRequests: 5000, slowWindow: 30, slowMinFresh: 3 });
    const result = await h.run();
    assert.strictEqual(result.reason, "slow");
    assert(result.requests < full.requests * 0.7, `早く終わっていない: ${result.requests} / ${full.requests}`);
    assert(result.confirmed >= full.confirmed * 0.9, `取りこぼしが多い: ${result.confirmed} / ${full.confirmed}`);
    assert.strictEqual(h.stored(), null); // 終わったので途中経過は残さない
    console.log(`5 ok: 通信${full.requests}回 → ${result.requests}回、${full.confirmed}人 → ${result.confirmed}人`);
  }
  // 6. 1秒間隔で始め、止められたらそれ以降は1.5秒に広げて、次回のために知らせる
  {
    const world = makeWorld();
    world.blockOnce = 30;
    const starts = [];
    const real = world.fetchJson;
    let clock = () => 0;
    world.fetchJson = async (url) => {
      starts.push(clock());
      return real(url);
    };
    const h = harness(world, { maxRequests: 5000 });
    clock = h.time;
    let told = 0;
    await h.run({ onBlocked: async () => { told += 1; } });
    assert.strictEqual(told, 1);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    assert(gaps.slice(0, 28).every((g) => g >= 1000 && g < 1500), "止められる前は1秒間隔");
    assert(gaps.slice(31).every((g) => g >= 1500), "止められたあとは1.5秒以上");
    console.log("6 ok: 1秒 → 止められたら1.5秒");
  }

  // 7. 解除した人は、途中経過に「フォロー中」のまま残さない。古い形の途中経過は使わない
  {
    const world = makeWorld();
    const h = harness(world, { maxRequests: 60 });
    await h.run({ overrides: () => new Map([["u199", false]]) });
    const kept = h.stored().people.find((p) => p.urlname === "u199");
    assert(kept && kept.isFollowing === false, "解除した人がフォロー中のまま保存されている");

    const old = harness(makeWorld(), { maxRequests: 5000 });
    const stale = { username: "me", savedAt: 0, doneLists: [], people: [{ key: "k", urlname: "ghost", name: "G", isFollowing: true, isFollowed: false }] };
    const result = await old.run({ load: async () => stale });
    assert(!latest(old.events).has("ghost"), "古い途中経過の人が出ている");
    assert(result.confirmed <= 200);
    console.log("7 ok: 解除済みの人を残さない・古い途中経過は捨てる");
  }
  console.log("all ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
