const statusEl = document.getElementById("status");
const progressEl = document.getElementById("progress");
const progressBar = document.getElementById("progress-bar");
const exportBtn = document.getElementById("exportBtn");
const singleFileCheckbox = document.getElementById("singleFile");

function setStatus(msg) {
  statusEl.textContent = msg;
}

function setProgress(current, total) {
  progressEl.style.display = "block";
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  progressBar.style.width = pct + "%";
}

// Extract gizmo ID from URL: /g/g-p-XXXXX-name/project -> g-p-XXXXX
function extractProjectId(url) {
  const match = url.match(/\/g\/(g-p-[a-f0-9]+)/);
  return match ? match[1] : null;
}

// Poll background script for progress
let pollInterval = null;

function startPolling() {
  if (pollInterval) return;
  pollInterval = setInterval(async () => {
    const state = await browser.runtime.sendMessage({ type: "status" });
    updateUI(state);
    if (state.done || state.error || !state.running) {
      stopPolling();
    }
  }, 500);
}

function stopPolling() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

function updateUI(state) {
  if (state.error) {
    setStatus("Errore: " + state.error);
    exportBtn.disabled = false;
    progressEl.style.display = "none";
    return;
  }

  if (state.done) {
    setStatus(`Esportate ${state.downloaded} conversazioni!`);
    exportBtn.disabled = false;
    setProgress(1, 1);
    return;
  }

  if (state.running) {
    exportBtn.disabled = true;
    if (state.total > 0) {
      setProgress(state.current, state.total);
      setStatus(`Scaricamento ${state.current}/${state.total} conversazioni...`);
    } else {
      setStatus("Recupero lista conversazioni...");
    }
    return;
  }

  exportBtn.disabled = false;
}

// On popup open, check if an export is already running
(async () => {
  const state = await browser.runtime.sendMessage({ type: "status" });
  if (state.running) {
    updateUI(state);
    startPolling();
  }
})();

exportBtn.addEventListener("click", async () => {
  exportBtn.disabled = true;

  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];

  const isChatGPT = tab.url && (tab.url.includes("chatgpt.com") || tab.url.includes("chat.openai.com"));
  if (!isChatGPT) {
    setStatus("Apri chatgpt.com prima di esportare!");
    exportBtn.disabled = false;
    return;
  }

  const projectId = extractProjectId(tab.url);
  setStatus(projectId
    ? "Progetto rilevato. Avvio export..."
    : "Avvio export di tutte le chat...");

  const formatJson = document.getElementById("formatJson").checked;
  const formatMd = document.getElementById("formatMd").checked;
  const formatHtml = document.getElementById("formatHtml").checked;

  if (!formatJson && !formatMd && !formatHtml) {
    setStatus("Seleziona almeno un formato!");
    exportBtn.disabled = false;
    return;
  }

  const result = await browser.runtime.sendMessage({
    type: "start",
    projectId,
    singleFile: singleFileCheckbox.checked,
    formatJson,
    formatMd,
    formatHtml,
  });

  if (result.status === "already_running") {
    setStatus("Export già in corso...");
  }

  startPolling();
});
