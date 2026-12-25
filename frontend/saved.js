// 連携APIで保存された片思いリストを、note IDごとに見る欄。
// Cookie方式の画面とは独立させ、既存の処理には触らない。
(() => {
  const TOKEN_STORAGE_KEY = "youmitonde.savedToken";
  const toggle = document.getElementById("saved-toggle");
  const body = document.getElementById("saved-body");
  const form = document.getElementById("saved-form");
  const noteIdInput = document.getElementById("saved-note-id");
  const tokenInput = document.getElementById("saved-token");
  const submitButton = document.getElementById("saved-button");
  const statusEl = document.getElementById("saved-status");
  const listEl = document.getElementById("saved-list");

  try {
    tokenInput.value = localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch (_e) {
    // localStorageが使えない環境では毎回入力してもらう
  }

  toggle.addEventListener("click", () => {
    body.hidden = !body.hidden;
    toggle.classList.toggle("open", !body.hidden);
  });

  function showStatus(message, isError) {
    statusEl.hidden = false;
    statusEl.className = isError ? "status error" : "status";
    statusEl.textContent = message;
  }

  function formatSavedAt(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString("ja-JP");
  }

  function renderList(accounts) {
    listEl.replaceChildren();
    for (const account of accounts) {
      const li = document.createElement("li");
      const link = document.createElement("a");
      link.href = account.noteUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = account.name && account.name !== account.urlname
        ? `${account.name}（${account.urlname}）`
        : account.urlname;
      li.appendChild(link);
      listEl.appendChild(li);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const noteId = noteIdInput.value.trim().replace(/^@/, "");
    const token = tokenInput.value.trim();
    if (!noteId || !token) return;

    submitButton.disabled = true;
    listEl.replaceChildren();
    showStatus("読み込み中…", false);
    try {
      const res = await fetch(`/api/kataomoi/${encodeURIComponent(noteId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showStatus(data.error || `読み込みに失敗しました（status ${res.status}）`, true);
        return;
      }
      try {
        localStorage.setItem(TOKEN_STORAGE_KEY, token);
      } catch (_e) {
        // 保存できなくても表示は続ける
      }
      showStatus(
        `${data.noteId}：片思い ${data.count.toLocaleString()}人` +
          `（フォロー中 ${data.followingCount.toLocaleString()}人・フォロワー ${data.followerCount.toLocaleString()}人で照合、` +
          `${formatSavedAt(data.savedAt)} 保存）`,
        false
      );
      renderList(data.kataomoi);
    } catch (_e) {
      showStatus("サーバーに接続できませんでした", true);
    } finally {
      submitButton.disabled = false;
    }
  });
})();
