// フォロー/フォロー解除の通信を、サーバーではなく利用者自身のChromeから送る。
//
// もともとはVPSのFlaskがnote.comのAPIを叩いていた。note.comの前段にいるCloudFrontは
// IP単位でリクエスト数を見ており、チェック処理だけで数千回投げたあとに解除を始めるため、
// 100件選んでも5件ほどでサーバーのIPごとブロックされ、残りが一律エラーになっていた。
// ここから送れば利用者自身のIP・自身のセッションになるので、note.comを普通に
// 操作しているのと同じ扱いになり、件数の壁がなくなる。
//
// fetchはService Workerからではなく、note.comのタブへ差し込んで実行する。
// Service Workerからのfetchはnote.comにとって別オリジンからの呼び出しで、
// Origin/RefererはfetchのAPI上変更できず、SameSite Cookieの扱いも保証がない。
// note.comのタブの中で実行すれば同一オリジンになり、Cookie・Origin・Refererが
// すべて本物と同じになる。

importScripts("crawl.js");

const PORT_NAME = "youmitonde-action";
const FOLLOW_API_BASE = "https://note.com/api/v3/users";
const CREATOR_API_BASE = "https://note.com/api/v2/creators";
const ACTION_DELAY_MS = 1200; // note.com自身の429に当たらない程度に間隔を空ける
const RELATION_DELAY_MS = 300; // 関係を見るだけの読み取り。フォロー操作より詰めてよい
const MAX_RELATION_TARGETS = 5000;
const RETRY_DELAY_MS = 5000; // 429/5xxを1回だけ待って投げ直す
const MAX_TARGETS = 500;
const TAB_READY_TIMEOUT_MS = 20000;
const TAB_POLL_INTERVAL_MS = 300;
const PRECHECK_DELAY_MS = 600; // 解除の直前に関係を見直してから、解除を送るまでの間隔
const CRAWL_STORAGE_PREFIX = "crawl:";
const CRAWL_SLOW_KEY = "crawlSlowUntil"; // 止められたあと、いつまで間隔を広げておくか
const CRAWL_SLOW_DAYS = 7;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;

  const state = { disconnected: false };
  port.onDisconnect.addListener(() => {
    state.disconnected = true;
  });

  port.onMessage.addListener((message) => {
    if (!message || message.type !== "action") return;
    const jobs = { relations: runRelations, crawl: runCrawl };
    const job = jobs[message.action] || runAction;
    job(message, port, state).catch((err) => {
      post(port, state, { type: "error", requestId: message.requestId, error: err.message });
    });
  });
});

function post(port, state, message) {
  if (state.disconnected) return;
  try {
    port.postMessage(message);
  } catch (err) {
    state.disconnected = true;
  }
}

async function runAction({ requestId, action, targets }, port, state) {
  if (action !== "follow" && action !== "unfollow") throw new Error("不明な操作です");
  if (!Array.isArray(targets) || targets.length === 0) throw new Error("対象が選択されていません");
  if (targets.length > MAX_TARGETS) throw new Error(`一度に処理できるのは${MAX_TARGETS}件までです`);

  const method = action === "follow" ? "POST" : "DELETE";
  const tab = await acquireNoteTab();

  try {
    for (let index = 0; index < targets.length; index += 1) {
      if (state.disconnected) return; // 画面が閉じられた。これ以上note.comを叩かない
      if (index > 0) await sleep(ACTION_DELAY_MS);
      const result =
        action === "unfollow"
          ? await unfollowIfStillOneWay(tab.id, targets[index])
          : await sendFollowRequest(tab.id, targets[index], method);
      if (result && result.success && result.urlname) {
        await rememberRelationChange(result.urlname, action === "follow");
      }
      post(port, state, { type: "progress", requestId, result });
    }
  } finally {
    if (tab.created) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (err) {
        // 利用者が先に閉じた場合。何もしない
      }
    }
  }

  post(port, state, { type: "done", requestId });
}

// フォローしてくれている人は絶対に解除しない。
// 一覧の印は読んだ時点のもので、そのあとフォローを返してくれた人が混ざりうるので、
// 解除を送る直前に必ず今の関係を1人ずつ見直す。「フォローされていない」とはっきり
// 確認できたときだけ解除を送り、確認できなかった場合（通信の失敗、ログアウト、
// 応答の形が変わった等）も解除しない。
async function unfollowIfStillOneWay(tabId, target) {
  const urlname = (target && target.urlname) || null;
  const refuse = (error) => ({ urlname, success: false, skipped: true, error });
  if (!urlname) return refuse("相手を特定できなかったので解除しませんでした");

  const relation = await fetchRelation(tabId, target);
  if (relation.gone) return refuse("アカウントが見つかりませんでした");
  if (relation.error) return refuse(`今の関係を確認できなかったので解除しませんでした（${relation.error}）`);
  if (relation.isFollowed === true) return refuse("フォローしてくれている人なので解除しませんでした");
  if (relation.isFollowed !== false || relation.isFollowing !== true) {
    return refuse("今の関係を確認できなかったので解除しませんでした");
  }
  await sleep(PRECHECK_DELAY_MS);
  return sendFollowRequest(tabId, target, "DELETE");
}

// フォロー/解除が成功したら、探索の途中経過にも反映する。
// これをしないと、解除した人が古い印のまま「フォロー中でフォローされていない人」として
// 次の探索でまた出てきてしまう。
const relationChanges = new Map(); // urlname → 今フォロー中か（探索が動いている間の分）
async function rememberRelationChange(urlname, isFollowing) {
  relationChanges.set(urlname, isFollowing);
  try {
    const all = await chrome.storage.local.get(null);
    const updates = {};
    Object.keys(all).forEach((storageKey) => {
      if (!storageKey.startsWith(CRAWL_STORAGE_PREFIX)) return;
      const snapshot = all[storageKey];
      if (!snapshot || !Array.isArray(snapshot.people)) return;
      let touched = false;
      snapshot.people.forEach((person) => {
        if (person.urlname === urlname && person.isFollowing !== isFollowing) {
          person.isFollowing = isFollowing;
          touched = true;
        }
      });
      if (touched) updates[storageKey] = snapshot;
    });
    if (Object.keys(updates).length > 0) await chrome.storage.local.set(updates);
  } catch (err) {
    // 途中経過を直せなくても、フォロー/解除そのものは成功している
  }
}

// 1,000人の壁の先を、他人のフォロー一覧をたどって探す（中身は crawl.js）。
// 読み取りだけ。途中経過は拡張機能の中に保存し、止まっても次回は続きから始める。
// 保存するのは一覧に出てきた公開情報と関係の印だけで、Cookieは保存しない。
async function runCrawl({ requestId, targets }, port, state) {
  const username = targets && targets[0] && targets[0].urlname;
  if (!username) throw new Error("note IDが分かりませんでした");

  const storageKey = CRAWL_STORAGE_PREFIX + String(username).toLowerCase();
  // 前に1秒間隔で止められたことがあれば、しばらくは1.5秒で読む。
  const slowUntil = (await chrome.storage.local.get(CRAWL_SLOW_KEY))[CRAWL_SLOW_KEY] || 0;
  const options = Date.now() < slowUntil ? { delayMs: CRAWL_DEFAULTS.safeDelayMs } : {};
  const tab = await acquireNoteTab();
  try {
    await crawlFollowGraph({
      options,
      overrides: () => relationChanges,
      onBlocked: () => chrome.storage.local.set({ [CRAWL_SLOW_KEY]: Date.now() + CRAWL_SLOW_DAYS * 24 * 60 * 60 * 1000 }),
      username,
      fetchJson: (url) => callInNoteTab(tab.id, url, "GET"),
      sleep,
      emit: (result) => post(port, state, { type: "progress", requestId, result }),
      load: async () => (await chrome.storage.local.get(storageKey))[storageKey] || null,
      save: (snapshot) => chrome.storage.local.set({ [storageKey]: snapshot }),
      clear: () => chrome.storage.local.remove(storageKey),
      cancelled: () => state.disconnected,
    });
  } finally {
    if (tab.created) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (err) {
        // 利用者が先に閉じた場合
      }
    }
  }

  post(port, state, { type: "done", requestId });
}

// 1,000人の壁の先にいる候補について、今どういう関係かを1人ずつ見る。
// サーバーからまとめて投げるとnote.com前段のCloudFrontにIPごとブロックされるため、
// ここ（利用者自身のChrome）から送る。読み取りだけで、フォロー状態は変えない。
async function runRelations({ requestId, targets }, port, state) {
  if (!Array.isArray(targets) || targets.length === 0) throw new Error("候補がありません");
  if (targets.length > MAX_RELATION_TARGETS) {
    throw new Error(`一度に確認できるのは${MAX_RELATION_TARGETS}人までです`);
  }

  const tab = await acquireNoteTab();
  try {
    for (let index = 0; index < targets.length; index += 1) {
      if (state.disconnected) return;
      if (index > 0) await sleep(RELATION_DELAY_MS);
      const result = await fetchRelation(tab.id, targets[index]);
      post(port, state, { type: "progress", requestId, result });
    }
  } finally {
    if (tab.created) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (err) {
        // 利用者が先に閉じた場合
      }
    }
  }

  post(port, state, { type: "done", requestId });
}

async function fetchRelation(tabId, target) {
  const urlname = target && target.urlname;
  if (!urlname) return { urlname: null, error: "IDが取得できませんでした" };

  const url = `${CREATOR_API_BASE}/${encodeURIComponent(urlname)}`;
  let response = await callInNoteTab(tabId, url, "GET");
  if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
    await sleep(RETRY_DELAY_MS);
    response = await callInNoteTab(tabId, url, "GET");
  }

  if (response.status === 404) return { urlname, gone: true };
  if (response.status !== 200 || !response.body) {
    return { urlname, error: describeResponse(response).error };
  }

  const data = response.body.data || {};
  return {
    urlname,
    key: data.key,
    name: data.nickname || data.name || urlname,
    profileImage: data.userProfileImagePath,
    // 応答にこの項目が無いときは「分からない」（null）にする。false と決めつけると、
    // フォローしてくれている人を「されていない」と読み違えるおそれがある。
    isFollowing: typeof data.isFollowing === "boolean" ? data.isFollowing : null,
    isFollowed: typeof data.isFollowed === "boolean" ? data.isFollowed : null,
  };
}

async function acquireNoteTab() {
  // すでに開いているnote.comのタブがあれば借りる。無ければ裏で開いて、
  // 処理が終わったら自分で閉じる（利用者のタブは閉じない）。
  const tabs = await chrome.tabs.query({ url: "https://note.com/*", status: "complete" });
  if (tabs.length > 0) return { id: tabs[0].id, created: false };

  const tab = await chrome.tabs.create({ url: "https://note.com/", active: false });
  await waitForTabReady(tab.id);
  return { id: tab.id, created: true };
}

async function waitForTabReady(tabId) {
  const deadline = Date.now() + TAB_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (err) {
      throw new Error("note.comのタブを開けませんでした");
    }
    if (tab.status === "complete") return;
    await sleep(TAB_POLL_INTERVAL_MS);
  }
  throw new Error("note.comの読み込みに時間がかかっています。時間をおいてもう一度お試しください");
}

async function sendFollowRequest(tabId, target, method) {
  const key = target && target.key;
  const urlname = (target && target.urlname) || null;
  if (!key) return { urlname, success: false, error: "keyが取得できませんでした" };

  const url = `${FOLLOW_API_BASE}/${encodeURIComponent(key)}/following`;
  let response = await callInNoteTab(tabId, url, method);

  if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
    await sleep(RETRY_DELAY_MS);
    response = await callInNoteTab(tabId, url, method);
  }

  return { urlname, ...describeResponse(response) };
}

async function callInNoteTab(tabId, url, method) {
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: callFollowApi,
      args: [url, method],
    });
    return (injected && injected.result) || { status: 0, error: "応答がありませんでした" };
  } catch (err) {
    return { status: 0, error: "note.comのタブへ接続できませんでした" };
  }
}

// note.comのタブの中で実行される。外の変数を参照してはいけない。
async function callFollowApi(url, method) {
  try {
    const response = await fetch(url, {
      method,
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
    // フォロー操作は結果の本文を使わない。関係を見るGETのときだけ読む。
    let body = null;
    if (method === "GET" && response.ok) {
      try {
        body = await response.json();
      } catch (err) {
        body = null;
      }
    }
    return { status: response.status, body };
  } catch (err) {
    return { status: 0, error: (err && err.message) || "通信に失敗しました" };
  }
}

function describeResponse(response) {
  const { status } = response;
  if (status === 200 || status === 201 || status === 204) return { success: true, error: null };
  if (status === 0) {
    return { success: false, error: response.error || "note.comへの接続に失敗しました" };
  }
  if (status === 401 || status === 403) {
    return {
      success: false,
      error: "note.comにログインしていないようです。note.comを開いてログインし直してからお試しください",
    };
  }
  if (status === 404) return { success: false, error: "アカウントが見つかりませんでした" };
  if (status === 429) {
    return {
      success: false,
      error: "note.comのレート制限に達しました。少し待ってからもう一度お試しください",
    };
  }
  return { success: false, error: `note.comがstatus ${status}を返しました` };
}
