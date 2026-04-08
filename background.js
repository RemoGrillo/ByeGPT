// --- State ---
let exportState = {
  running: false,
  current: 0,
  total: 0,
  downloaded: 0,
  error: null,
  done: false,
};

function resetState() {
  exportState = { running: false, current: 0, total: 0, downloaded: 0, error: null, done: false };
}

// --- API helpers ---

async function getAccessToken() {
  const res = await fetch("https://chatgpt.com/api/auth/session", {
    credentials: "include",
  });
  if (!res.ok) throw new Error(`Sessione non valida (HTTP ${res.status})`);
  const data = await res.json();
  if (!data.accessToken) throw new Error("Access token non trovato. Sei loggato?");
  return data.accessToken;
}

async function apiFetch(url, token) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status}: ${text.substring(0, 200)}`);
  }
  return res.json();
}

// Regular conversations (no project)
async function getAllConversations(token) {
  const conversations = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    const url = `https://chatgpt.com/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`;
    const data = await apiFetch(url, token);
    if (!data.items || data.items.length === 0) break;
    conversations.push(...data.items);
    offset += data.items.length;
    if (offset >= data.total) break;
  }

  return conversations;
}

// Project conversations use a different endpoint with cursor-based pagination
async function getProjectConversations(token, gizmoId) {
  const conversations = [];
  let cursor = 0;

  while (true) {
    const url = `https://chatgpt.com/backend-api/gizmos/${gizmoId}/conversations?cursor=${cursor}&limit=50`;
    const data = await apiFetch(url, token);
    if (!data.items || data.items.length === 0) break;
    conversations.push(...data.items);
    if (data.cursor == null) break;
    cursor = data.cursor;
  }

  return conversations;
}

async function getConversationDetail(token, id) {
  return apiFetch(`https://chatgpt.com/backend-api/conversation/${id}`, token);
}

async function getProjectName(token, gizmoId) {
  const data = await apiFetch(`https://chatgpt.com/backend-api/gizmos/${gizmoId}`, token);
  return (data.gizmo && data.gizmo.display && data.gizmo.display.name) || gizmoId;
}

function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*]/g, "_").substring(0, 100);
}

// Returns "2026-04-08" from a conversation's create_time
function getDatePrefix(conv) {
  const t = conv.create_time;
  if (!t) return "0000-00-00";
  // create_time can be a unix timestamp (number) or ISO string
  const d = typeof t === "number" ? new Date(t * 1000) : new Date(t);
  if (isNaN(d)) return "0000-00-00";
  return d.toISOString().slice(0, 10);
}

function makeFilename(conv, index) {
  const date = getDatePrefix(conv);
  const title = sanitizeFilename(conv.title || `chat_${index}`);
  return `${date}_${title}`;
}

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  browser.downloads.download({ url, filename, saveAs: false });
}

// Convert ChatGPT conversation JSON to readable Markdown
function conversationToMarkdown(conv) {
  const title = conv.title || "Senza titolo";
  const lines = [`# ${title}\n`];

  if (!conv.mapping) return lines.join("\n");

  // Build ordered message list by following the tree
  const messages = [];
  let nodeId = conv.current_node;

  // Walk backwards to root
  const chain = [];
  while (nodeId && conv.mapping[nodeId]) {
    chain.unshift(nodeId);
    nodeId = conv.mapping[nodeId].parent;
  }

  for (const id of chain) {
    const node = conv.mapping[id];
    const msg = node.message;
    if (!msg || !msg.content) continue;

    const role = msg.author && msg.author.role;
    if (role !== "user" && role !== "assistant") continue;

    const parts = msg.content.parts || [];
    const text = parts
      .filter((p) => typeof p === "string")
      .join("\n")
      .trim();

    if (!text) continue;

    const label = role === "user" ? "User" : "Assistant";
    lines.push(`**${label}:**\n${text}\n`);
  }

  return lines.join("\n");
}

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Lightweight markdown to HTML converter
function mdToHtml(raw) {
  const escaped = escapeHtml(raw);
  const lines = escaped.split("\n");
  const out = [];
  let inCodeBlock = false;
  let codeLines = [];
  let codeLang = "";
  let inList = false;
  let listType = "";

  function closeList() {
    if (inList) {
      out.push(listType === "ol" ? "</ol>" : "</ul>");
      inList = false;
    }
  }

  function inlineFormat(text) {
    return text
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Code blocks
    if (line.startsWith("```")) {
      if (!inCodeBlock) {
        closeList();
        inCodeBlock = true;
        codeLang = line.slice(3).trim();
        codeLines = [];
      } else {
        out.push(`<pre><code${codeLang ? ` class="lang-${codeLang}"` : ""}>${codeLines.join("\n")}</code></pre>`);
        inCodeBlock = false;
      }
      continue;
    }
    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      out.push(`<h${level + 2}>${inlineFormat(headingMatch[2])}</h${level + 2}>`);
      continue;
    }

    // Unordered list
    if (/^[\s]*[-*]\s+/.test(line)) {
      if (!inList || listType !== "ul") {
        closeList();
        out.push("<ul>");
        inList = true;
        listType = "ul";
      }
      out.push(`<li>${inlineFormat(line.replace(/^[\s]*[-*]\s+/, ""))}</li>`);
      continue;
    }

    // Ordered list
    if (/^[\s]*\d+\.\s+/.test(line)) {
      if (!inList || listType !== "ol") {
        closeList();
        out.push("<ol>");
        inList = true;
        listType = "ol";
      }
      out.push(`<li>${inlineFormat(line.replace(/^[\s]*\d+\.\s+/, ""))}</li>`);
      continue;
    }

    closeList();

    // Empty line = paragraph break
    if (line.trim() === "") {
      out.push("<br>");
      continue;
    }

    // Normal text
    out.push(`<p>${inlineFormat(line)}</p>`);
  }

  if (inCodeBlock) {
    out.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
  }
  closeList();

  return out.join("\n");
}

function conversationToHtml(conv) {
  const title = escapeHtml(conv.title || "Senza titolo");
  const date = getDatePrefix(conv);

  const messages = [];
  if (conv.mapping) {
    let nodeId = conv.current_node;
    const chain = [];
    while (nodeId && conv.mapping[nodeId]) {
      chain.unshift(nodeId);
      nodeId = conv.mapping[nodeId].parent;
    }
    for (const id of chain) {
      const node = conv.mapping[id];
      const msg = node.message;
      if (!msg || !msg.content) continue;
      const role = msg.author && msg.author.role;
      if (role !== "user" && role !== "assistant") continue;
      const parts = msg.content.parts || [];
      const text = parts.filter((p) => typeof p === "string").join("\n").trim();
      if (!text) continue;
      messages.push({ role, text });
    }
  }

  const body = messages.map((m) => {
    const cls = m.role === "user" ? "user" : "assistant";
    const label = m.role === "user" ? "User" : "Assistant";
    return `<div class="msg ${cls}"><div class="role">${label}</div><div class="text">${mdToHtml(m.text)}</div></div>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; color: #1a1a1a; padding: 24px; max-width: 800px; margin: 0 auto; }
  h1 { font-size: 22px; margin-bottom: 4px; }
  .date { color: #888; font-size: 14px; margin-bottom: 24px; }
  .msg { margin-bottom: 16px; padding: 14px 18px; border-radius: 10px; line-height: 1.6; }
  .msg.user { background: #e3f2fd; }
  .msg.assistant { background: #fff; border: 1px solid #e0e0e0; }
  .role { font-weight: 700; font-size: 13px; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
  .msg.user .role { color: #1565c0; }
  .msg.assistant .role { color: #2e7d32; }
  .text { font-size: 15px; }
  .text p { margin: 4px 0; }
  .text pre { background: #1e1e2e; color: #cdd6f4; padding: 14px; border-radius: 8px; overflow-x: auto; margin: 10px 0; font-size: 13px; line-height: 1.5; }
  .text code { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 0.9em; }
  .text p code, .text li code { background: #eee; padding: 2px 5px; border-radius: 3px; }
  .text ul, .text ol { margin: 8px 0 8px 24px; }
  .text li { margin: 4px 0; }
  .text strong { font-weight: 700; }
  .text em { font-style: italic; }
  .text a { color: #1565c0; }
  .text h3, .text h4, .text h5 { margin: 14px 0 6px; }
</style>
</head>
<body>
<h1>${title}</h1>
<div class="date">${date}</div>
${body}
</body>
</html>`;
}

function extractMessages(conv) {
  const messages = [];
  if (!conv.mapping) return messages;
  let nodeId = conv.current_node;
  const chain = [];
  while (nodeId && conv.mapping[nodeId]) {
    chain.unshift(nodeId);
    nodeId = conv.mapping[nodeId].parent;
  }
  for (const id of chain) {
    const node = conv.mapping[id];
    const msg = node.message;
    if (!msg || !msg.content) continue;
    const role = msg.author && msg.author.role;
    if (role !== "user" && role !== "assistant") continue;
    const parts = msg.content.parts || [];
    const text = parts.filter((p) => typeof p === "string").join("\n").trim();
    if (!text) continue;
    messages.push({ role, text });
  }
  return messages;
}

function conversationsToSingleHtml(conversations) {
  const sidebarItems = conversations.map((conv, i) => {
    const title = escapeHtml(conv.title || "Senza titolo");
    const date = getDatePrefix(conv);
    return `<a href="#chat-${i}" class="sidebar-item" data-index="${i}"><span class="sidebar-date">${date}</span><span class="sidebar-title">${title}</span></a>`;
  }).join("\n");

  const sections = conversations.map((conv, i) => {
    const title = escapeHtml(conv.title || "Senza titolo");
    const date = getDatePrefix(conv);
    const msgs = extractMessages(conv);
    const body = msgs.map((m) => {
      const cls = m.role === "user" ? "user" : "assistant";
      const label = m.role === "user" ? "User" : "Assistant";
      return `<div class="msg ${cls}"><div class="role">${label}</div><div class="text">${mdToHtml(m.text)}</div></div>`;
    }).join("\n");
    return `<section id="chat-${i}" class="chat-section"><h2>${title}</h2><div class="date">${date}</div>${body}</section>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="UTF-8">
<title>ByeGPT Export</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; color: #1a1a1a; display: flex; height: 100vh; }

  /* Sidebar */
  .sidebar { width: 280px; min-width: 280px; background: #1a1a2e; color: #e0e0e0; overflow-y: auto; padding: 16px 0; position: fixed; top: 0; left: 0; height: 100vh; }
  .sidebar h1 { font-size: 15px; color: #10a37f; padding: 0 16px 12px; border-bottom: 1px solid #2a2a4a; margin-bottom: 8px; }
  .sidebar-item { display: block; padding: 8px 16px; text-decoration: none; color: #ccc; border-left: 3px solid transparent; transition: all 0.15s; }
  .sidebar-item:hover { background: #2a2a4a; color: #fff; }
  .sidebar-item.active { background: #2a2a4a; border-left-color: #10a37f; color: #fff; }
  .sidebar-date { display: block; font-size: 11px; color: #888; }
  .sidebar-title { display: block; font-size: 13px; line-height: 1.3; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Content */
  .content { margin-left: 280px; flex: 1; overflow-y: auto; padding: 32px; max-width: 840px; }
  .chat-section { margin-bottom: 48px; scroll-margin-top: 16px; }
  .chat-section h2 { font-size: 20px; margin-bottom: 4px; }
  .date { color: #888; font-size: 14px; margin-bottom: 20px; }
  .msg { margin-bottom: 14px; padding: 14px 18px; border-radius: 10px; line-height: 1.6; }
  .msg.user { background: #e3f2fd; }
  .msg.assistant { background: #fff; border: 1px solid #e0e0e0; }
  .role { font-weight: 700; font-size: 12px; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
  .msg.user .role { color: #1565c0; }
  .msg.assistant .role { color: #2e7d32; }
  .text { font-size: 15px; }
  .text p { margin: 4px 0; }
  .text br { display: block; content: ''; margin: 4px 0; }
  .text pre { background: #1e1e2e; color: #cdd6f4; padding: 14px; border-radius: 8px; overflow-x: auto; margin: 10px 0; font-size: 13px; line-height: 1.5; }
  .text code { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 0.9em; }
  .text p code, .text li code { background: #eee; padding: 2px 5px; border-radius: 3px; }
  .text ul, .text ol { margin: 8px 0 8px 24px; }
  .text li { margin: 4px 0; }
  .text strong { font-weight: 700; }
  .text em { font-style: italic; }
  .text a { color: #1565c0; }
  .text h3, .text h4, .text h5 { margin: 14px 0 6px; }
</style>
</head>
<body>
<nav class="sidebar">
  <h1>Chat (${conversations.length})</h1>
  ${sidebarItems}
</nav>
<main class="content">
  ${sections}
</main>
<script>
  // Highlight active sidebar item on scroll
  const items = document.querySelectorAll('.sidebar-item');
  const sections = document.querySelectorAll('.chat-section');
  const content = document.querySelector('.content');

  function updateActive() {
    let current = 0;
    for (let i = 0; i < sections.length; i++) {
      const rect = sections[i].getBoundingClientRect();
      if (rect.top <= 80) current = i;
    }
    items.forEach((el, i) => el.classList.toggle('active', i === current));
  }

  window.addEventListener('scroll', updateActive, true);
  updateActive();

  // Smooth scroll on click
  items.forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.getElementById(el.getAttribute('href').slice(1));
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
</script>
</body>
</html>`;
}

// --- Main export logic (runs entirely in background) ---

async function runExport(projectId, singleFile, formatJson, formatMd, formatHtml) {
  resetState();
  exportState.running = true;

  try {
    const token = await getAccessToken();

    const conversations = projectId
      ? await getProjectConversations(token, projectId)
      : await getAllConversations(token);

    exportState.total = conversations.length;

    if (conversations.length === 0) {
      exportState.error = "Nessuna conversazione trovata.";
      exportState.running = false;
      exportState.done = true;
      return;
    }

    const allDetails = [];
    for (let i = 0; i < conversations.length; i++) {
      exportState.current = i + 1;

      try {
        const detail = await getConversationDetail(token, conversations[i].id);
        allDetails.push(detail);
        exportState.downloaded = allDetails.length;
      } catch (err) {
        console.warn(`Errore chat ${conversations[i].id}:`, err.message);
      }

      if (i < conversations.length - 1) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    let folderName = "chatgpt-export";
    if (projectId) {
      const projectName = await getProjectName(token, projectId);
      folderName = `chatgpt-export/${sanitizeFilename(projectName)}`;
    }

    if (singleFile) {
      if (formatJson) {
        downloadFile(JSON.stringify(allDetails, null, 2), `${folderName}/tutte_le_chat.json`, "application/json");
      }
      if (formatMd) {
        const allMd = allDetails.map(conversationToMarkdown).join("\n---\n\n");
        downloadFile(allMd, `${folderName}/tutte_le_chat.md`, "text/markdown");
      }
      if (formatHtml) {
        downloadFile(conversationsToSingleHtml(allDetails), `${folderName}/tutte_le_chat.html`, "text/html");
      }
    } else {
      for (let i = 0; i < allDetails.length; i++) {
        const detail = allDetails[i];
        const name = makeFilename(detail, i);
        if (formatJson) {
          downloadFile(JSON.stringify(detail, null, 2), `${folderName}/${name}.json`, "application/json");
        }
        if (formatMd) {
          downloadFile(conversationToMarkdown(detail), `${folderName}/${name}.md`, "text/markdown");
        }
        if (formatHtml) {
          downloadFile(conversationToHtml(detail), `${folderName}/${name}.html`, "text/html");
        }
      }
    }

    exportState.done = true;
  } catch (err) {
    exportState.error = err.message;
  }

  exportState.running = false;
}

// --- Message handler ---

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === "start") {
    if (exportState.running) {
      return Promise.resolve({ status: "already_running" });
    }
    runExport(msg.projectId, msg.singleFile, msg.formatJson, msg.formatMd, msg.formatHtml);
    return Promise.resolve({ status: "started" });
  }

  if (msg.type === "status") {
    return Promise.resolve({ ...exportState });
  }

  if (msg.type === "cancel") {
    resetState();
    return Promise.resolve({ status: "cancelled" });
  }
});
