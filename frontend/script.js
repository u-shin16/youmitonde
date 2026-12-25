const form = document.getElementById("check-form");
const input = document.getElementById("username-input");
const button = document.getElementById("check-button");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");
const profileCard = document.getElementById("profile-card");
const cappedWarning = document.getElementById("capped-warning");
const cappedWarningDefaultText = cappedWarning.textContent.trim();
const authWarningEl = document.getElementById("auth-warning");
const cookieInput = document.getElementById("cookie-input");
const cookieHelpToggle = document.getElementById("cookie-help-toggle");
const cookieHelpBody = document.getElementById("cookie-help-body");
const extensionsUrlCopy = document.getElementById("extensions-url-copy");
const deepSearchPanel = document.getElementById("deep-search");
let deepSearchRunning = false;
const settledUrlnames = new Set(); // この画面で解除・フォローが済んだ人
const DEEP_SEARCH_MAX_ROUNDS = 4; // 1回ぶん（約75分）で区切られるので、続きを自動で始める回数の上限
const deepSearchStart = document.getElementById("deep-search-start");
// 1,000人より奥を探す機能は開発者だけが使う。普通の利用者には見せず、見えている1,000人の中だけを調べる。
// 一度 ?dev=1 を付けて開くとこのブラウザで有効になり、?dev=0 で戻る。
const DEV_MODE_KEY = "mitondeDevMode";
const devMode = (() => {
  try {
    const params = new URLSearchParams(location.search);
    if (params.has("dev")) {
      if (params.get("dev") === "1") localStorage.setItem(DEV_MODE_KEY, "1");
      else localStorage.removeItem(DEV_MODE_KEY);
      params.delete("dev");
      const rest = params.toString();
      history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
    }
    return localStorage.getItem(DEV_MODE_KEY) === "1";
  } catch (err) {
    return false;
  }
})();
const crawlSearchStatus = document.getElementById("crawl-search-status");
const crawlLive = document.getElementById("crawl-live");
const crawlProgress = document.getElementById("crawl-progress");
const CRAWL_MIN_EXTENSION_VERSION = "1.3"; // 「たどって探す」が入った拡張機能の版
// これより古い拡張機能は、解除の直前に「フォローしてくれていないか」を見直さない。
// フォローしてくれている人を解除しないために、古い版では解除そのものを止める。
const SAFE_UNFOLLOW_MIN_EXTENSION_VERSION = "1.4";
const OLD_EXTENSION_UNFOLLOW_MESSAGE =
  "拡張機能が古いため、フォロー解除を止めました。拡張機能を新しいものに入れ替えて、ページを再読み込みしてください";
let checkedUrlname = null; // いま結果を表示しているnote ID
const toastEl = document.getElementById("toast");
const REQUIRED_COOKIE_MESSAGE = "アカウントチェックにはnote.comのCookie文字列が必要です";
const CHECK_COOLDOWN_AFTER_ACTION_SECONDS = 90;
const RATE_LIMIT_FALLBACK_COOLDOWN_SECONDS = 90;
const FOLLOW_ACTION_BATCH_SIZE = 20; // 大量選択でも一気に送らず段階的に処理する
const FOLLOW_ACTION_BATCH_PAUSE_SECONDS = 15; // バッチ間の間隔（レート制限自体は未検知でも空ける。
// note.com前段のCloudFrontが約20件の連続リクエストでこちらのIPごとブロックすることが確認できたため、
// バッチ間はより長めに空けている）
const FOLLOW_ACTION_RATE_LIMIT_COOLDOWN_SECONDS = 90; // レート制限検知後、再試行までのクールダウン
const FOLLOW_ACTION_MAX_RETRY_ROUNDS = 2; // レート制限からの自動再試行の最大回数
const EXTENSION_PAGE_SOURCE = "youmitonde-page";
const EXTENSION_SOURCE = "youmitonde-extension";
let isChecking = false;
let checkCooldownUntil = 0;
let checkCooldownTimer = null;
let toastTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 拡張機能が入っていれば、フォロー操作はサーバーではなく利用者のChromeから送る。
// サーバー（1つのIP）から送るとnote.com前段のCloudFrontに数件でブロックされ、
// 100件選んでも数件で止まっていた。拡張機能があれば件数の壁がなくなる。
const extensionBridge = (() => {
  const handlers = new Map(); // requestId -> 進捗の受け取り口
  let version = null;
  let nextId = 1;

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== EXTENSION_SOURCE) return;
    if (data.type === "ready") {
      version = data.version;
      return;
    }
    const handler = handlers.get(data.requestId);
    if (handler) handler(data);
  });

  // bridge.jsはdocument_startで自分から名乗るが、拡張機能を後から入れた場合や
  // 読み込み順が前後した場合に取りこぼすため、こちらからも一度呼びかける。
  window.postMessage({ source: EXTENSION_PAGE_SOURCE, type: "ping" }, window.location.origin);

  return {
    get available() {
      return version !== null;
    },
    get version() {
      return version;
    },
    run(action, targets, onProgress) {
      if (action === "unfollow" && !isVersionAtLeast(version, SAFE_UNFOLLOW_MIN_EXTENSION_VERSION)) {
        return Promise.reject(new Error(OLD_EXTENSION_UNFOLLOW_MESSAGE));
      }
      return new Promise((resolve, reject) => {
        const requestId = `youmitonde-${nextId++}`;
        const results = [];
        handlers.set(requestId, (message) => {
          if (message.type === "progress") {
            results.push(message.result);
            onProgress(message.result, results.length);
            return;
          }
          handlers.delete(requestId);
          if (message.type === "done") resolve(results);
          else reject(new Error(message.error || "拡張機能での処理に失敗しました"));
        });
        window.postMessage(
          { source: EXTENSION_PAGE_SOURCE, type: "action", requestId, action, targets },
          window.location.origin
        );
      });
    },
  };
})();

cookieHelpToggle.addEventListener("click", () => {
  cookieHelpBody.hidden = !cookieHelpBody.hidden;
  cookieHelpToggle.classList.toggle("open", !cookieHelpBody.hidden);
});

const DEFAULT_AVATAR =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 56 56'><rect width='56' height='56' rx='28' fill='%23dbe4e1'/></svg>";

const modalOverlay = document.getElementById("account-modal-overlay");
const modalBody = document.getElementById("modal-body");
const modalClose = document.getElementById("modal-close");

modalClose.addEventListener("click", closeModal);
modalOverlay.addEventListener("click", (event) => {
  if (event.target === modalOverlay) closeModal();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!confirmOverlay.hidden) {
    resolveConfirm(false);
    return;
  }
  if (!modalOverlay.hidden) closeModal();
});

function closeModal() {
  modalOverlay.hidden = true;
  modalBody.innerHTML = "";
}

const confirmOverlay = document.getElementById("confirm-modal-overlay");
const confirmMessageEl = document.getElementById("confirm-modal-message");
const confirmOkButton = document.getElementById("confirm-modal-ok");
const confirmCancelButton = document.getElementById("confirm-modal-cancel");
let confirmResolve = null;

function showConfirm(message) {
  confirmMessageEl.textContent = message;
  confirmOverlay.hidden = false;
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

function resolveConfirm(result) {
  confirmOverlay.hidden = true;
  if (confirmResolve) {
    confirmResolve(result);
    confirmResolve = null;
  }
}

confirmOkButton.addEventListener("click", () => resolveConfirm(true));
confirmCancelButton.addEventListener("click", () => resolveConfirm(false));
confirmOverlay.addEventListener("click", (event) => {
  if (event.target === confirmOverlay) resolveConfirm(false);
});

async function openAccountModal(account, endpoint, actionVerb, onResolved) {
  const actionType = endpoint === "/api/unfollow" ? "unfollow" : "follow";
  modalOverlay.hidden = false;
  modalBody.innerHTML = renderModalProfile(account, null, "読み込み中…");

  let detail = null;
  try {
    const res = await fetch(`/api/creator/${encodeURIComponent(account.urlname)}`);
    if (res.ok) detail = await res.json();
  } catch (err) {
    // ネットワークエラー時も最低限の情報だけで表示を続ける
  }

  modalBody.innerHTML = renderModalProfile(account, detail, null);

  const actionButton = document.getElementById("modal-action-button");
  const actionStatus = document.getElementById("modal-action-status");
  const actionClass = endpoint === "/api/unfollow" ? "danger" : "primary";
  actionButton.classList.add(actionClass);

  actionButton.addEventListener("click", async () => {
    if (activeAction && activeAction !== actionType) {
      actionStatus.hidden = false;
      actionStatus.className = "modal-status error";
      actionStatus.textContent = "他の処理が完了するまでお待ちください";
      return;
    }

    if (!cookieInput.value.trim()) {
      actionStatus.hidden = false;
      actionStatus.className = "modal-status error";
      actionStatus.textContent = "先にCookieを入力してください";
      return;
    }

    const confirmed = await showConfirm(
      `${account.name}を${actionVerb}します。よろしいですか？\n（note.com非公式の仕組みを使っているため、失敗する場合もあります）`
    );
    if (!confirmed) return;

    actionButton.disabled = true;
    actionStatus.hidden = false;
    actionStatus.className = "modal-status";
    actionStatus.textContent = "処理中…";
    beginAction(actionType);

    try {
      const target = { key: account.key, urlname: account.urlname };
      let result;

      if (extensionBridge.available) {
        const results = await extensionBridge.run(actionType, [target], () => {});
        result = results[0] || { urlname: account.urlname, success: false, error: "結果を受け取れませんでした" };
      } else {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cookieHeader: cookieInput.value.trim(), targets: [target] }),
        });
        const data = await res.json();

        if (!res.ok) {
          actionStatus.className = "modal-status error";
          actionStatus.textContent = data.error || `${actionVerb}に失敗しました`;
          actionButton.disabled = false;
          return;
        }
        result = data.results[0];
      }

      if (onResolved) onResolved([result]);

      if (result.success) {
        startCheckCooldown();
        actionStatus.className = "modal-status";
        actionStatus.textContent = "完了しました。再チェックは少し待ってからできます";
        setTimeout(closeModal, 800);
      } else {
        actionStatus.className = "modal-status error";
        actionStatus.textContent = result.error || "失敗しました";
        actionButton.disabled = false;
      }
    } catch (err) {
      actionStatus.className = "modal-status error";
      actionStatus.textContent = err.message || "通信に失敗しました";
      actionButton.disabled = false;
    } finally {
      endAction();
    }
  });

  function renderModalProfile(acc, info, loadingMessage) {
    const stats = info
      ? `<div class="modal-profile__stats">フォロー中 ${info.followingCount.toLocaleString()} ・ フォロワー ${info.followerCount.toLocaleString()} ・ 記事 ${info.noteCount.toLocaleString()}</div>`
      : "";
    const bio = info && info.profile ? `<p class="modal-profile__bio">${escapeHtml(info.profile)}</p>` : "";
    const loading = loadingMessage ? `<p class="modal-status">${escapeHtml(loadingMessage)}</p>` : "";

    return `
      <div class="modal-profile">
        <img src="${acc.profileImage || DEFAULT_AVATAR}" alt="${escapeHtml(acc.name)}">
        <div class="modal-profile__name">${escapeHtml(acc.name)}</div>
        ${stats}
        ${bio}
        ${loading}
        <a class="modal-profile__link" href="${acc.noteUrl}" target="_blank" rel="noopener noreferrer">note.comで開く ↗</a>
        <div class="modal-actions">
          <button type="button" id="modal-action-button" class="modal-action-button">${actionVerb}する</button>
          <p id="modal-action-status" class="modal-status" hidden></p>
        </div>
      </div>
    `;
  }
}

function createAccountPanel({
  sectionId,
  bodyId,
  toggleId,
  listId,
  countId,
  selectAllId,
  buttonId,
  statusId,
  emptyId,
  endpoint,
  actionVerb,
}) {
  const sectionEl = document.getElementById(sectionId);
  const bodyEl = document.getElementById(bodyId);
  const toggleEl = document.getElementById(toggleId);
  const listEl = document.getElementById(listId);
  const countEl = document.getElementById(countId);
  const selectAllEl = document.getElementById(selectAllId);
  const buttonEl = document.getElementById(buttonId);
  const panelStatusEl = document.getElementById(statusId);
  const emptyEl = document.getElementById(emptyId);
  const defaultEmptyText = emptyEl.textContent;
  const actionType = endpoint === "/api/unfollow" ? "unfollow" : "follow";
  let accounts = [];
  let blocked = false;
  let lastUnknownCount = 0;

  function paintList() {
    countEl.textContent = lastUnknownCount > 0
      ? `（${accounts.length}人 ／ ${lastUnknownCount.toLocaleString()}人は確認できませんでした）`
      : `（${accounts.length}人）`;
    listEl.innerHTML = accounts.map(rowHtml).join("");
    updateButtonState();
  }

  function paintCount() {
    countEl.textContent = lastUnknownCount > 0
      ? `（${accounts.length}人 ／ ${lastUnknownCount.toLocaleString()}人は確認できませんでした）`
      : `（${accounts.length}人）`;
  }

  function rowHtml(account) {
    return `
          <li data-urlname="${escapeHtml(account.urlname)}">
            <input type="checkbox" class="account-checkbox" data-urlname="${escapeHtml(account.urlname)}">
            <img src="${account.profileImage || DEFAULT_AVATAR}" alt="${escapeHtml(account.name)}">
            <a href="${account.noteUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(account.name)}</a>
            <span class="row-status"></span>
          </li>
        `;
  }

  toggleEl.addEventListener("click", () => {
    bodyEl.hidden = !bodyEl.hidden;
    toggleEl.textContent = bodyEl.hidden ? "表示する" : "隠す";
  });

  function updateButtonState() {
    const anySelected = listEl.querySelectorAll(".account-checkbox:checked").length > 0;
    const hasCookie = cookieInput.value.trim().length > 0;
    buttonEl.disabled = blocked || !(anySelected && hasCookie);
  }

  function setBlocked(next) {
    blocked = next;
    bodyEl.classList.toggle("blocked", blocked);
    updateButtonState();
  }

  selectAllEl.addEventListener("change", () => {
    listEl.querySelectorAll(".account-checkbox").forEach((checkbox) => (checkbox.checked = selectAllEl.checked));
    updateButtonState();
  });

  listEl.addEventListener("change", (event) => {
    if (event.target.classList.contains("account-checkbox")) updateButtonState();
  });

  listEl.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link) return;
    event.preventDefault();
    if (blocked) return;
    const urlname = link.closest("li").dataset.urlname;
    const account = accounts.find((a) => a.urlname === urlname);
    if (account) openAccountModal(account, endpoint, actionVerb, applyResults);
  });

  buttonEl.addEventListener("click", async () => {
    const selected = [...listEl.querySelectorAll(".account-checkbox:checked")];
    const targets = selected.map((checkbox) => {
      const account = accounts.find((a) => a.urlname === checkbox.dataset.urlname);
      return { key: account.key, urlname: account.urlname };
    });
    if (targets.length === 0) return;

    const notice = extensionBridge.available
      ? "（拡張機能から直接note.comへ送ります。1件ずつ間隔を空けるため、件数ぶんの時間がかかります）"
      : "（note.com非公式の仕組みを使っているため、失敗する場合もあります。" +
        "拡張機能が入っていないとサーバー経由になり、note.com側の制限で20件ほどで止まります）";
    const confirmed = await showConfirm(`${targets.length}件を${actionVerb}します。よろしいですか？\n${notice}`);
    if (!confirmed) return;

    buttonEl.disabled = true;
    panelStatusEl.hidden = false;
    panelStatusEl.className = "status";
    panelStatusEl.textContent = `処理中…（0/${targets.length}件）`;
    beginAction(actionType);

    try {
      const { successCount, totalCount } = extensionBridge.available
        ? await runFollowActionViaExtension(targets)
        : await runFollowActionInBatches(targets);
      if (successCount > 0) startCheckCooldown();
      panelStatusEl.className = "status";
      panelStatusEl.textContent = `${successCount}/${totalCount}件の${actionVerb}に成功しました。再チェックは少し待ってからできます`;
    } catch (err) {
      panelStatusEl.className = "status error";
      panelStatusEl.textContent = err.message || "通信に失敗しました。時間をおいてもう一度お試しください";
    } finally {
      endAction();
    }
  });

  // 拡張機能経由。1件ずつ結果が返ってくるので、届いた順に画面へ反映する。
  async function runFollowActionViaExtension(targets) {
    panelStatusEl.textContent = `処理中…（0/${targets.length}件完了）`;
    const results = await extensionBridge.run(actionType, targets, (result, doneCount) => {
      applyResults([result]);
      panelStatusEl.textContent = `処理中…（${doneCount}/${targets.length}件完了）`;
    });
    return { successCount: results.filter((r) => r.success).length, totalCount: targets.length };
  }

  // 一気に全件送るとnote.comのレート制限に引っかかりやすく、大量選択時は
  // 途中から一律失敗になりがちだった。少数ずつ間隔を空けて送り、レート制限に
  // 引っかかった分だけクールダウン後に自動で再試行することで、大量選択でも
  // 段階的に、粘り強く処理する。
  async function runFollowActionInBatches(targets) {
    const finalResults = new Map(); // urlname -> 最新の結果
    let pending = targets;
    let round = 0;

    while (pending.length > 0 && round <= FOLLOW_ACTION_MAX_RETRY_ROUNDS) {
      if (round > 0) {
        panelStatusEl.textContent =
          `レート制限を検知したため、${FOLLOW_ACTION_RATE_LIMIT_COOLDOWN_SECONDS}秒待ってから` +
          `残り${pending.length}件を再試行します…`;
        await sleep(FOLLOW_ACTION_RATE_LIMIT_COOLDOWN_SECONDS * 1000);
      }

      const rateLimited = [];
      for (let i = 0; i < pending.length; i += FOLLOW_ACTION_BATCH_SIZE) {
        const batch = pending.slice(i, i + FOLLOW_ACTION_BATCH_SIZE);
        panelStatusEl.textContent = `処理中…（${finalResults.size}/${targets.length}件完了）`;

        let res, data;
        try {
          res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cookieHeader: cookieInput.value.trim(), targets: batch }),
          });
          data = await res.json();
        } catch (err) {
          batch.forEach((t) =>
            finalResults.set(t.urlname, { urlname: t.urlname, success: false, error: "通信に失敗しました" })
          );
          applyResults(batch.map((t) => finalResults.get(t.urlname)));
          pending = [];
          break;
        }

        if (!res.ok) {
          const message = data.error || `${actionVerb}に失敗しました`;
          batch.forEach((t) => finalResults.set(t.urlname, { urlname: t.urlname, success: false, error: message }));
          applyResults(batch.map((t) => finalResults.get(t.urlname)));
          pending = [];
          break;
        }

        data.results.forEach((result) => {
          finalResults.set(result.urlname, result);
          if (!result.success && (result.error || "").includes("レート制限")) {
            const target = batch.find((t) => t.urlname === result.urlname);
            if (target) rateLimited.push(target);
          }
        });
        applyResults(data.results);

        const isLastBatch = i + FOLLOW_ACTION_BATCH_SIZE >= pending.length;
        if (!isLastBatch) await sleep(FOLLOW_ACTION_BATCH_PAUSE_SECONDS * 1000);
      }

      pending = rateLimited;
      round += 1;
    }

    const results = [...finalResults.values()];
    return { successCount: results.filter((r) => r.success).length, totalCount: targets.length };
  }

  function applyResults(results) {
    results.forEach((result) => {
      const row = listEl.querySelector(`li[data-urlname="${cssEscape(result.urlname)}"]`);
      if (!row) return;

      const rowStatus = row.querySelector(".row-status");
      if (result.success) {
        settledUrlnames.add(result.urlname);
        row.classList.add("done");
        row.querySelector(".account-checkbox").disabled = true;
        row.querySelector(".account-checkbox").checked = false;
        rowStatus.textContent = "完了";
        rowStatus.classList.remove("error");
      } else {
        rowStatus.textContent = result.error || "失敗";
        rowStatus.classList.add("error");
      }
    });
  }

  return {
    // unknownCount: note.com側の制限で判定できず、一覧から外した人数。
    // 0人だったときに黙って「該当者なし」と出すと、確認できなかっただけの人が
    // いないことにされてしまうため、必ず件数を添える。
    // scopeNote: note.com側の上限で一部しか見られていないときの範囲説明。
    // 0人だったときに「全員フォローバックしてくれています！」と断言すると、
    // 見えていない人まで問題なしと言い切ることになるため、範囲を必ず添える。
    render(newAccounts, unknownCount = 0, scopeNote = null) {
      accounts = newAccounts;
      selectAllEl.checked = false;
      panelStatusEl.hidden = true;
      bodyEl.hidden = true;
      toggleEl.textContent = "表示する";
      emptyEl.textContent = defaultEmptyText;
      emptyEl.classList.remove("warning");

      if (newAccounts.length === 0) {
        // 該当者がいないときは「ここに何が出るか」だけを書く。人数や範囲の説明は出さない
        // （「全員フォローバック済み」とも言い切らないので、見えていない人がいても嘘にならない）。
        sectionEl.hidden = true;
        emptyEl.hidden = false;
        countEl.textContent = "";
        return false;
      }

      emptyEl.hidden = true;
      sectionEl.hidden = false;
      lastUnknownCount = unknownCount;
      paintList();
      return true;
    },
    // 1,000人の壁の先で見つかった人を、同じ一覧へ足す。探している最中に何度も呼ばれるので、
    // 一覧を描き直さず下へ足すだけにする（付けたチェックや、閉じた一覧をそのままにする）。
    append(extraAccounts) {
      const known = new Set(accounts.map((a) => a.urlname));
      const added = extraAccounts.filter((a) => a && a.urlname && !known.has(a.urlname));
      if (added.length === 0) return 0;

      const wasEmpty = accounts.length === 0;
      accounts = accounts.concat(added);
      emptyEl.hidden = true;
      sectionEl.hidden = false;
      if (wasEmpty) listEl.innerHTML = "";
      listEl.insertAdjacentHTML("beforeend", added.map(rowHtml).join(""));
      if (selectAllEl.checked) {
        listEl.querySelectorAll(".account-checkbox:not(:disabled)").forEach((checkbox) => (checkbox.checked = true));
      }
      paintCount();
      updateButtonState();
      if (wasEmpty) {
        bodyEl.hidden = false;
        toggleEl.textContent = "隠す";
      }
      return added.length;
    },
    // 探している途中で関係が変わった人（例：フォローを返してくれた）を一覧から外す。
    remove(urlname) {
      if (!accounts.some((a) => a.urlname === urlname)) return;
      accounts = accounts.filter((a) => a.urlname !== urlname);
      const row = listEl.querySelector(`li[data-urlname="${cssEscape(urlname)}"]`);
      if (row) row.remove();
      paintCount();
      updateButtonState();
    },
    renderUnavailable(message) {
      accounts = [];
      selectAllEl.checked = false;
      panelStatusEl.hidden = true;
      bodyEl.hidden = true;
      toggleEl.textContent = "表示する";
      listEl.innerHTML = "";
      sectionEl.hidden = true;
      countEl.textContent = "";
      emptyEl.textContent = defaultEmptyText;
      emptyEl.classList.remove("warning");
      emptyEl.hidden = false;
      updateButtonState();
      return false;
    },
    renderHidden() {
      accounts = [];
      selectAllEl.checked = false;
      panelStatusEl.hidden = true;
      bodyEl.hidden = true;
      toggleEl.textContent = "表示する";
      listEl.innerHTML = "";
      sectionEl.hidden = true;
      countEl.textContent = "";
      emptyEl.hidden = true;
      updateButtonState();
      return false;
    },
    refreshButtonState: updateButtonState,
    setBlocked,
  };
}

const unfollowPanel = createAccountPanel({
  sectionId: "not-following-back-section",
  bodyId: "not-following-back-body",
  toggleId: "not-following-back-toggle",
  listId: "not-following-back-list",
  countId: "not-following-back-count",
  selectAllId: "select-all-unfollow",
  buttonId: "unfollow-button",
  statusId: "unfollow-status",
  emptyId: "empty-not-following-back",
  endpoint: "/api/unfollow",
  actionVerb: "フォロー解除",
});

const followPanel = createAccountPanel({
  sectionId: "to-follow-back-section",
  bodyId: "to-follow-back-body",
  toggleId: "to-follow-back-toggle",
  listId: "to-follow-back-list",
  countId: "to-follow-back-count",
  selectAllId: "select-all-follow",
  buttonId: "follow-button",
  statusId: "follow-status",
  emptyId: "empty-to-follow-back",
  endpoint: "/api/follow",
  actionVerb: "フォロー",
});

let activeAction = null;

function beginAction(type) {
  activeAction = type;
  // Only block the opposite panel; the active panel disables its own
  // button directly, and re-running its updateButtonState here would
  // undo that.
  if (type === "follow") {
    unfollowPanel.setBlocked(true);
  } else {
    followPanel.setBlocked(true);
  }
}

function endAction() {
  activeAction = null;
  unfollowPanel.setBlocked(false);
  followPanel.setBlocked(false);
}

function getRemainingCheckCooldownSeconds() {
  return Math.max(0, Math.ceil((checkCooldownUntil - Date.now()) / 1000));
}

function updateCheckButtonState() {
  if (checkCooldownTimer) {
    clearTimeout(checkCooldownTimer);
    checkCooldownTimer = null;
  }

  if (isChecking) {
    button.disabled = true;
    button.textContent = "チェック中…";
    return;
  }

  if (!input.value.trim() || !cookieInput.value.trim()) {
    button.disabled = true;
    button.textContent = "チェックする";
    return;
  }

  const remainingSeconds = getRemainingCheckCooldownSeconds();
  if (remainingSeconds > 0) {
    button.disabled = true;
    button.textContent = `再チェック ${remainingSeconds}秒後`;
    checkCooldownTimer = setTimeout(updateCheckButtonState, 1000);
    return;
  }

  button.disabled = false;
  button.textContent = "チェックする";
}

function startCheckCooldown(seconds = CHECK_COOLDOWN_AFTER_ACTION_SECONDS) {
  checkCooldownUntil = Math.max(checkCooldownUntil, Date.now() + seconds * 1000);
  updateCheckButtonState();
}

async function readJsonResponse(res) {
  const text = await res.text();
  if (!text) return {};

  try {
    return JSON.parse(text);
  } catch (err) {
    return {
      parseError: true,
      error: res.ok
        ? "サーバーの応答を読み取れませんでした。時間をおいてもう一度お試しください"
        : "サーバー側でエラーが発生しました。時間をおいてもう一度お試しください",
    };
  }
}

function syncCookieValidity() {
  cookieInput.setCustomValidity(cookieInput.value.trim() ? "" : REQUIRED_COOKIE_MESSAGE);
}

function showCookieGuidance() {
  showError("Cookieを貼り付けてからチェックしてください。下の案内から拡張機能を使うと簡単にコピーできます");
  cookieHelpBody.hidden = false;
  cookieHelpToggle.classList.add("open");
  cookieInput.focus();
  cookieInput.scrollIntoView({ behavior: "smooth", block: "center" });
}

syncCookieValidity();

input.addEventListener("input", updateCheckButtonState);

cookieInput.addEventListener("input", () => {
  syncCookieValidity();
  updateCheckButtonState();
  unfollowPanel.refreshButtonState();
  followPanel.refreshButtonState();
});

cookieInput.addEventListener("invalid", () => {
  showCookieGuidance();
});

extensionsUrlCopy.addEventListener("click", async () => {
  const extensionsUrl = "chrome://extensions";
  try {
    await navigator.clipboard.writeText(extensionsUrl);
    showToast("コピーしました");
  } catch (err) {
    showToast("コピーできませんでした。chrome://extensions を手入力してください", true);
  }
});

const USERNAME_HISTORY_KEY = "youmitonde:usernameHistory";
const USERNAME_HISTORY_MAX = 5;
const usernameHistoryList = document.getElementById("username-history");

function loadUsernameHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(USERNAME_HISTORY_KEY));
    return Array.isArray(raw) ? raw : [];
  } catch (err) {
    return [];
  }
}

function renderUsernameHistory(history) {
  usernameHistoryList.innerHTML = history.map((name) => `<option value="${escapeHtml(name)}">`).join("");
}

function rememberUsername(username) {
  const history = [username, ...loadUsernameHistory().filter((name) => name !== username)].slice(
    0,
    USERNAME_HISTORY_MAX
  );
  localStorage.setItem(USERNAME_HISTORY_KEY, JSON.stringify(history));
  renderUsernameHistory(history);
}

const usernameHistory = loadUsernameHistory();
renderUsernameHistory(usernameHistory);
if (usernameHistory[0]) {
  input.value = usernameHistory[0];
}
updateCheckButtonState();

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const username = input.value.trim();
  if (!username) return;
  const cookieHeader = cookieInput.value.trim();
  syncCookieValidity();
  if (!cookieHeader) {
    showCookieGuidance();
    cookieInput.reportValidity();
    return;
  }
  const remainingCooldownSeconds = getRemainingCheckCooldownSeconds();
  if (remainingCooldownSeconds > 0) {
    showError(`フォロー操作の直後はnote.comがレート制限しやすいため、あと${remainingCooldownSeconds}秒ほど待ってから再チェックしてください`);
    return;
  }

  rememberUsername(username);

  setLoading(true);
  hideAll();

  try {
    const res = await fetch("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        cookieHeader,
      }),
    });
    const data = await readJsonResponse(res);

    if (!res.ok || data.parseError) {
      if (res.status === 429 || res.status === 503) {
        startCheckCooldown(data.retryAfterSeconds || RATE_LIMIT_FALLBACK_COOLDOWN_SECONDS);
      }
      showError(data.error || "エラーが発生しました");
      return;
    }

    renderResult(data);
  } catch (err) {
    showError("通信に失敗しました。時間をおいてもう一度お試しください");
  } finally {
    setLoading(false);
  }
});

function setLoading(isLoading) {
  isChecking = isLoading;
  updateCheckButtonState();
  if (isLoading) {
    statusEl.hidden = false;
    statusEl.className = "status";
    statusEl.textContent = "note.comを確認中です。フォローが多いと時間がかかる場合があります…";
  }
}

function hideAll() {
  resultEl.hidden = true;
  cappedWarning.hidden = true;
  authWarningEl.hidden = true;
  deepSearchPanel.hidden = true;
  unfollowPanel.render([]);
  followPanel.render([]);
  profileCard.innerHTML = "";
}

function showError(message) {
  statusEl.hidden = false;
  statusEl.className = "status error";
  statusEl.textContent = message;
}

function showToast(message, isError = false) {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastEl.textContent = message;
  toastEl.classList.toggle("error", isError);
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2200);
}

function renderResult(data) {
  statusEl.hidden = true;
  resultEl.hidden = false;

  const creator = data.creator;
  checkedUrlname = creator.urlname;
  profileCard.innerHTML = `
    <img src="${creator.profileImage || DEFAULT_AVATAR}" alt="${escapeHtml(creator.name || "")}">
    <div>
      <div class="profile-card__name">${escapeHtml(creator.name || creator.urlname)}</div>
      <div class="profile-card__stats">
        フォロー中 ${creator.followingCount.toLocaleString()} ・ フォロワー ${creator.followerCount.toLocaleString()}
      </div>
    </div>
  `;

  if (data.authWarning) {
    // A cookie/account mismatch makes every other capped/reliability note
    // moot until it's fixed, so show only this one message.
    authWarningEl.textContent = `🔑 ${data.authWarning}`;
    authWarningEl.hidden = false;
    unfollowPanel.renderHidden();
    followPanel.renderHidden();
    return;
  }

  if (data.capped) {
    // どこまで確認できたのかを数字で出す。「一部しか確認できていない」だけだと、
    // 表示されている件数がどの範囲の話なのか分からないため。
    const checked = [];
    if (data.checkedFollowingCount < creator.followingCount) {
      checked.push(
        `フォロー中 ${data.checkedFollowingCount.toLocaleString()} / ${creator.followingCount.toLocaleString()}`
      );
    }
    if (data.checkedFollowerCount < creator.followerCount) {
      checked.push(
        `フォロワー ${data.checkedFollowerCount.toLocaleString()} / ${creator.followerCount.toLocaleString()}`
      );
    }
    cappedWarning.textContent = checked.length
      ? `note.com側の上限により、途中までしか確認できていません（${checked.join("、")}）。下の一覧はこの範囲での結果です。` +
        "note.comが一覧を1,000人ぶんまでしか返さないためで、これはnote.comの仕様です（note.comのサイト上でも1,000人より先はたどれません）。"
      : cappedWarningDefaultText;
    cappedWarning.hidden = false;
  }

  if (data.notFollowingBackReliable === false && !data.notFollowingBackScope) {
    unfollowPanel.renderUnavailable(
      "フォロワー一覧がnote.com側の上限で一部しか取得できないため、フォローバックされていない人は正確に判定できません。"
    );
  } else {
    unfollowPanel.render(
      data.notFollowingBack,
      data.notFollowingBackUnknownCount || 0,
      data.notFollowingBackScope || null
    );
  }

  if (data.toFollowBackReliable === false) {
    followPanel.renderUnavailable(
      data.toFollowBackUnavailableReason ||
        "フォロー返し候補を正確に判定できないため、この一覧は表示しません。"
    );
  } else {
    followPanel.render(
      data.toFollowBack,
      data.toFollowBackUnknownCount || 0,
      data.toFollowBackScope || null
    );
  }

  // 1,000人より奥を探すのは開発者だけ（時間がかかるため、普通の利用者には出さない）。
  // 壁に当たっていないなら探す先が無い。探す通信は拡張機能からしか送れない
  // （サーバーの1つのIPからまとめて投げるとnote.comにブロックされる）。
  // 自動では始めず、ボタンを押したときだけ探す。
  // 前の分がまだ探している最中なら、進み具合を出したままにする。
  // 拡張機能が見つからなくてもボタンは出す（押したときに理由を出す）。出ないと原因が分からないため。
  const canDeepSearch = devMode && data.capped;
  deepSearchPanel.hidden = !(deepSearchRunning || canDeepSearch);
  deepSearchStart.hidden = deepSearchRunning || !canDeepSearch;
  if (deepSearchRunning) cappedWarning.hidden = true;
  else if (canDeepSearch) crawlLive.hidden = true; // 押すまではボタンだけ出す
}

deepSearchStart.addEventListener("click", () => {
  if (!extensionBridge.available) {
    crawlLive.hidden = false;
    crawlProgress.hidden = true;
    showCrawlStatus("拡張機能「よう見とんで ヘルパー」が見つかりません。拡張機能を有効にして、このページを再読み込みしてください", true);
    return;
  }
  deepSearchStart.hidden = true;
  runDeepSearch();
});

// 1,000人より奥を探す（開発者用）。ボタンを押すと始まり、中では2通りの探し方を続けて使う。
//   1. フォロー中の人たちのフォロー一覧をたどる（拡張機能 1.3 以上）。
//      ログイン中に他人の一覧を読むと、並んでいる1人ずつに自分との関係が付いてくる。
//   2. スキの履歴から候補を集めて、1人ずつ関係を確かめる。
//      1でたどれる一覧を読み切っても届かなかったとき、または拡張機能が古いときに使う。
// 画面に出すのは「○人 / ○人」の途中経過だけ。見つかった人は、見つかるたびに
// 下の一覧へ足していく（終わるまで待たなくても、出た人から解除を始められる）。
// 通信はすべて拡張機能（利用者自身のChrome）から送る。
async function runDeepSearch() {
  if (deepSearchRunning || !checkedUrlname) return; // 前の分がまだ走っている
  deepSearchRunning = true;
  const urlname = checkedUrlname;

  deepSearchPanel.hidden = false;
  crawlLive.hidden = false;
  cappedWarning.hidden = true; // 「途中までしか確認できていません」は、これから探すので出さない
  crawlProgress.hidden = false;
  crawlProgress.removeAttribute("value"); // 人数が分かるまでは「動いている」表示にする
  showCrawlStatus("探しています…", false);

  const found = { oneWay: new Map(), followBack: new Map() };
  let countText = "";
  const withCount = (text) => (countText ? `${text} ${countText}` : text);

  // 見つかった分を下の一覧へ出す。探している間に別のアカウントを調べ始めたら出さない。
  const flush = () => {
    if (checkedUrlname !== urlname) return;
    // この画面でもう解除・フォローした人は、探索が持っている印が古いので出さない
    // （チェックし直したときに、解除済みの人がまた並ぶのを防ぐ）。
    const open = (map) => [...map.values()].filter((a) => !settledUrlnames.has(a.urlname));
    unfollowPanel.append(open(found.oneWay));
    followPanel.append(open(found.followBack));
  };

  const finish = (message, isError) => {
    deepSearchRunning = false;
    if (checkedUrlname !== urlname) return;
    flush();
    showCrawlStatus(message, isError);
    crawlProgress.hidden = true;
  };

  const canCrawl = isVersionAtLeast(extensionBridge.version, CRAWL_MIN_EXTENSION_VERSION);
  let reason = null;

  if (canCrawl) {
    try {
      // 拡張機能は1回ぶんで区切って止まる（途中経過は保存済み）。届くまで続きを始める。
      for (let round = 0; round < DEEP_SEARCH_MAX_ROUNDS; round += 1) {
        reason = null;
        await extensionBridge.run("crawl", [{ urlname }], (result) => {
          if (result.kind === "person") {
            // 同じ人があとから別の関係で届くことがある（例：フォローを返してくれた）。最新だけ残す。
            found.oneWay.delete(result.urlname);
            found.followBack.delete(result.urlname);
            if (found[result.category]) found[result.category].set(result.urlname, toDeepAccount(result));
            if (checkedUrlname === urlname) {
              if (result.category !== "oneWay") unfollowPanel.remove(result.urlname);
              if (result.category !== "followBack") followPanel.remove(result.urlname);
            }
            return;
          }
          if (result.kind === "wait") {
            const minutes = Math.ceil(result.remainingMs / 60000);
            showCrawlStatus(`note.comに止められたので待っています（あと約${minutes}分）`, false);
            return;
          }
          if (result.kind === "stats") {
            countText = `${result.confirmed.toLocaleString()}人 / ${result.followingCount.toLocaleString()}人`;
            crawlProgress.max = result.followingCount;
            crawlProgress.value = Math.min(result.confirmed, result.followingCount);
            flush();
            if (result.final) reason = result.reason;
            else showCrawlStatus(withCount("探しています…"), false);
          }
        });
        if (reason !== "budget") break;
      }
    } catch (err) {
      finish(withCount(err.message || "途中で止まりました"), true);
      return;
    }
  }

  // たどって届いたなら、スキの履歴まで見る必要はない。
  if (canCrawl && reason !== "exhausted") {
    finish(withCount(reason === "budget" ? "いったん止めました。もう一度チェックすると続きから探します。" : "探し終わりました。"), false);
    return;
  }

  try {
    await searchFromLikes(found, canCrawl ? null : (checked, total) => {
      countText = `${checked.toLocaleString()}人 / ${total.toLocaleString()}人`;
      crawlProgress.max = total;
      crawlProgress.value = checked;
      showCrawlStatus(withCount("探しています…"), false);
    });
  } catch (err) {
    // たどって見つけた分はすでにあるので、そちらは結果として出す。
    if (!canCrawl) {
      finish(err.message || "途中で止まりました", true);
      return;
    }
  }
  finish(withCount("探し終わりました。"), false);
}

// スキの履歴から候補を集め、1人ずつ今の関係を確かめて found へ足す。
// 候補集めはサーバー（公開情報のみ）、関係の確認は拡張機能から。
async function searchFromLikes(found, onProgress) {
  if (!onProgress) crawlProgress.removeAttribute("value");
  const res = await fetch("/api/deep-candidates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: input.value.trim(), cookieHeader: cookieInput.value.trim() }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "候補を集められませんでした");

  const candidates = (data.candidates || []).filter(
    (c) => c && c.urlname && !found.oneWay.has(c.urlname) && !found.followBack.has(c.urlname)
  );
  if (candidates.length === 0) return;

  let checked = 0;
  await extensionBridge.run("relations", candidates, (result) => {
    checked += 1;
    // 関係がはっきり分かったときだけ一覧に入れる（分からないものを片思い扱いにしない）。
    if (result.isFollowing === true && result.isFollowed === false) found.oneWay.set(result.urlname, toDeepAccount(result));
    else if (result.isFollowed === true && result.isFollowing === false) found.followBack.set(result.urlname, toDeepAccount(result));
    if (onProgress && (checked % 10 === 0 || checked === candidates.length)) onProgress(checked, candidates.length);
  });
}

function isVersionAtLeast(version, minimum) {
  const a = String(version || "").split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

function showCrawlStatus(message, isError) {
  crawlSearchStatus.className = isError ? "crawl-live__status error" : "crawl-live__status";
  crawlSearchStatus.textContent = message;
}

function toDeepAccount(result) {
  return {
    key: result.key,
    urlname: result.urlname,
    name: result.name || result.urlname,
    profileImage: result.profileImage,
    noteUrl: `https://note.com/${result.urlname}`,
  };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cssEscape(str) {
  return window.CSS && CSS.escape ? CSS.escape(str) : String(str).replace(/"/g, '\\"');
}
