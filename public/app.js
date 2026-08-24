const $ = (selector) => document.querySelector(selector);

const state = {
  token: localStorage.getItem("hermes-web-token") || "",
  config: null,
  models: [],
  workspaces: [],
  sessions: [],
  workspaceId: localStorage.getItem("hermes-web-workspace") || null,
  sessionId: localStorage.getItem("hermes-web-session") || null,
  session: null,
  eventSource: null,
  draftSession: false,
  draftSubmitting: false,
  currentDirectory: null,
  toastTimer: null,
  sessionRefreshTimer: null
};

const statusLabels = {
  idle: "Idle",
  queued: "Queued",
  running: "Running",
  stopping: "Stopping",
  completed: "Completed",
  stopped: "Stopped",
  error: "Error",
  interrupted: "Interrupted"
};

captureTokenFromUrl();
bindEvents();
void initialize();

async function initialize() {
  try {
    state.config = await request("/api/config", { auth: false });
    renderServiceStatus();
    if (state.config.authRequired && !state.token) {
      $("#auth-dialog").showModal();
      return;
    }
    await loadApplication();
  } catch (error) {
    setServiceError(error.message);
  }
}

async function loadApplication() {
  try {
    const data = await request("/api/workspaces");
    state.workspaces = data.workspaces;
    if (!state.workspaces.some((item) => item.id === state.workspaceId)) {
      state.workspaceId = state.workspaces[0]?.id || null;
    }
    renderWorkspaces();
    await selectWorkspace(state.workspaceId, false);
    setServiceOnline();
    void loadModels();
  } catch (error) {
    if (error.status === 401) {
      $("#auth-dialog").showModal();
      return;
    }
    setServiceError(error.message);
    showToast(error.message, true);
  }
}

function bindEvents() {
  $("#add-workspace").addEventListener("click", openWorkspaceDialog);
  $("#welcome-add-workspace").addEventListener("click", openWorkspaceDialog);
  $("#workspace-form").addEventListener("submit", addWorkspace);
  $("#browse-folders").addEventListener("click", () => void openFolderBrowser());
  $("#directory-up").addEventListener("click", () => void browseDirectory($("#directory-up").dataset.path));
  $("#select-directory").addEventListener("click", selectCurrentDirectory);
  $("#add-session").addEventListener("click", startDraftSession);
  $("#draft-workspace").addEventListener("change", changeDraftWorkspace);
  $("#composer").addEventListener("submit", sendMessage);
  $("#prompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      $("#composer").requestSubmit();
    }
  });
  $("#prompt").addEventListener("input", () => {
    autoSizePrompt();
    updateComposer();
  });
  $("#stop-session").addEventListener("click", stopSession);
  $("#auth-form").addEventListener("submit", saveToken);
  $("#open-status").addEventListener("click", () => $("#status-dialog").showModal());
  $("#forget-token").addEventListener("click", forgetToken);
  $("#show-workspaces").addEventListener("click", () => showMobilePanel("workspaces"));
  $("#show-sessions").addEventListener("click", () => showMobilePanel("sessions"));
  $("#mobile-scrim").addEventListener("click", closeMobilePanels);
  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => $( `#${button.dataset.close}` ).close());
  });
}

async function request(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.auth !== false && state.token) headers.set("Authorization", `Bearer ${state.token}`);
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(url, { ...options, headers });
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error?.message || `Request failed (${response.status}).`);
    error.status = response.status;
    error.code = body.error?.code;
    throw error;
  }
  return body;
}

function captureTokenFromUrl() {
  const url = new URL(location.href);
  const token = url.searchParams.get("token");
  if (!token) return;
  state.token = token;
  localStorage.setItem("hermes-web-token", token);
  url.searchParams.delete("token");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

async function saveToken(event) {
  event.preventDefault();
  state.token = $("#auth-token-input").value.trim();
  localStorage.setItem("hermes-web-token", state.token);
  try {
    await loadApplication();
    $("#auth-dialog").close();
  } catch (error) {
    showToast(error.message, true);
  }
}

function forgetToken() {
  localStorage.removeItem("hermes-web-token");
  state.token = "";
  $("#status-dialog").close();
  $("#auth-dialog").showModal();
}

function renderWorkspaces() {
  const list = $("#workspace-list");
  list.replaceChildren();
  for (const workspace of state.workspaces) {
    const row = element("div", "item-row", { role: "button", tabindex: "0", title: workspace.path });
    if (workspace.id === state.workspaceId) row.classList.add("active");
    row.append(element("span", "item-icon", {}, workspace.name.slice(0, 1)));
    const copy = element("span", "item-copy");
    copy.append(element("span", "item-name", {}, workspace.name));
    copy.append(element("span", "item-detail", {}, compactPath(workspace.path)));
    row.append(copy);
    const remove = element("button", "row-action", { type: "button", title: "Remove workspace", "aria-label": `Remove ${workspace.name}` }, "×");
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteWorkspace(workspace);
    });
    row.append(remove);
    row.addEventListener("click", () => void selectWorkspace(workspace.id));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") void selectWorkspace(workspace.id);
    });
    list.append(row);
  }
}

async function selectWorkspace(workspaceId, closeMobile = true) {
  state.draftSession = false;
  state.draftSubmitting = false;
  state.workspaceId = workspaceId;
  state.sessionId = null;
  state.session = null;
  closeEventStream();
  if (workspaceId) localStorage.setItem("hermes-web-workspace", workspaceId);
  else localStorage.removeItem("hermes-web-workspace");
  renderWorkspaces();
  renderWorkspaceHeader();
  renderSession();
  if (!workspaceId) {
    state.sessions = [];
    renderSessions();
    return;
  }
  const data = await request(`/api/sessions?workspaceId=${encodeURIComponent(workspaceId)}`);
  state.sessions = data.sessions;
  renderSessions();
  const remembered = localStorage.getItem("hermes-web-session");
  const nextSession = state.sessions.find((item) => item.id === remembered) || state.sessions[0];
  if (nextSession) await selectSession(nextSession.id, false);
  if (closeMobile) closeMobilePanels();
}

function renderWorkspaceHeader() {
  const workspace = currentWorkspace();
  $("#workspace-title").textContent = workspace?.name || "No workspace";
  $("#workspace-path").textContent = workspace?.path || "";
  $("#add-session").disabled = !workspace;
  $("#session-empty").textContent = workspace ? "No sessions yet." : "Choose or add a workspace.";
}

function renderSessions() {
  const list = $("#session-list");
  list.replaceChildren();
  $("#session-empty").hidden = state.sessions.length > 0;
  for (const session of state.sessions) {
    const row = element("div", "item-row", { role: "button", tabindex: "0" });
    if (session.id === state.sessionId) row.classList.add("active");
    row.append(element("span", `session-state ${session.status}`));
    const copy = element("span", "item-copy");
    copy.append(element("span", "item-name", {}, session.title));
    copy.append(element("span", "item-detail", {}, `${relativeTime(session.updatedAt)} · ${session.model}`));
    row.append(copy);
    const remove = element("button", "row-action", { type: "button", title: "Delete session", "aria-label": `Delete ${session.title}` }, "×");
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteSession(session);
    });
    row.append(remove);
    row.addEventListener("click", () => void selectSession(session.id));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") void selectSession(session.id);
    });
    list.append(row);
  }
}

async function selectSession(sessionId, closeMobile = true) {
  closeEventStream();
  state.draftSession = false;
  state.draftSubmitting = false;
  state.sessionId = sessionId;
  localStorage.setItem("hermes-web-session", sessionId);
  const data = await request(`/api/sessions/${encodeURIComponent(sessionId)}`);
  state.session = data.session;
  renderSessions();
  renderSession(true);
  openEventStream(sessionId);
  if (closeMobile) closeMobilePanels();
}

function openEventStream(sessionId) {
  const query = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
  const source = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events${query}`);
  state.eventSource = source;
  source.addEventListener("session", (event) => {
    if (state.sessionId !== sessionId) return;
    const wasNearBottom = isNearTimelineBottom();
    state.session = JSON.parse(event.data).session;
    renderSession(wasNearBottom);
    scheduleSessionRefresh();
  });
  source.onerror = () => {
    if (state.sessionId === sessionId) $("#composer-hint").textContent = "Reconnecting…";
  };
}

function closeEventStream() {
  state.eventSource?.close();
  state.eventSource = null;
}

function renderSession(scrollToBottom = false) {
  const session = state.session;
  const timeline = $("#timeline");
  $("#chat-panel").classList.toggle("draft-session", state.draftSession && !session);
  timeline.replaceChildren();
  if (!session) {
    if (state.draftSession) populateDraftControls();
    else timeline.append(buildWelcomeState());
    $("#session-title").textContent = state.draftSession ? "New session" : "Hermes Web Agent";
    $("#session-meta").textContent = state.draftSession
      ? currentWorkspace()?.path || "Choose a workspace"
      : state.workspaceId ? "Create a session to begin." : "Choose a workspace to begin.";
    const status = $("#session-status");
    status.className = "status-badge idle";
    status.textContent = "Idle";
    updateComposer();
    return;
  }

  $("#session-title").textContent = session.title;
  $("#session-meta").textContent = `${session.model} · ${session.allowShell ? "Bash enabled" : "Workspace tools only"} · ${session.usage.totalTokens.toLocaleString()} tokens`;
  const status = $("#session-status");
  status.className = `status-badge ${session.status}`;
  status.textContent = statusLabels[session.status] || session.status;

  if (session.timeline.length === 0) {
    const empty = element("div", "welcome-state");
    empty.append(element("div", "welcome-mark", {}, "H"));
    empty.append(element("h2", "", {}, "What should I work on?"));
    empty.append(element("p", "", {}, `Workspace: ${currentWorkspace()?.path || ""}`));
    timeline.append(empty);
  } else {
    for (const item of session.timeline) timeline.append(renderTimelineItem(item));
  }
  updateComposer();
  if (scrollToBottom) requestAnimationFrame(() => { timeline.scrollTop = timeline.scrollHeight; });
}

function buildWelcomeState() {
  const welcome = element("div", "welcome-state");
  welcome.append(element("div", "welcome-mark", {}, "H"));
  welcome.append(element("h2", "", {}, state.workspaceId ? "Start a session" : "Ready when you are"));
  welcome.append(element("p", "", {}, state.workspaceId ? "Create a session for this workspace." : "Add a server folder as a workspace, then start a session."));
  const button = element("button", "primary-button", { type: "button" }, state.workspaceId ? "New session" : "Add workspace");
  button.addEventListener("click", state.workspaceId ? startDraftSession : openWorkspaceDialog);
  welcome.append(button);
  return welcome;
}

function renderTimelineItem(item) {
  if (item.type === "tool") {
    const details = element("details", "tool-entry");
    const summary = element("summary");
    summary.append(element("span", "tool-name", {}, item.name));
    summary.append(element("span", `tool-state ${item.status}`, {}, item.status));
    details.append(summary);
    const input = prettyJson(item.input);
    details.append(element("pre", "tool-output", {}, `Input\n${input}\n\nOutput\n${item.output ?? "Waiting…"}`));
    return details;
  }
  if (item.type === "notice") return element("div", `notice ${item.level || ""}`, {}, item.content);

  const article = element("article", `message ${item.type}`);
  if (item.type === "assistant") article.append(element("div", "message-avatar", {}, "H"));
  const body = element("div", "message-body");
  body.append(element("div", "message-role", {}, item.type === "user" ? "You" : "Hermes"));
  body.append(element("div", "message-content", {}, item.content));
  body.append(element("div", "message-time", {}, formatTime(item.createdAt)));
  article.append(body);
  return article;
}

function updateComposer() {
  const session = state.session;
  const draft = state.draftSession && !session;
  const active = session && ["queued", "running", "stopping"].includes(session.status);
  const disabled = (!session && !draft) || active || state.draftSubmitting;
  $("#prompt").disabled = disabled;
  $("#send-message").disabled = disabled || !$("#prompt").value.trim() || !state.config?.apiConfigured || (draft && !state.workspaceId);
  $("#stop-session").hidden = !active;
  $("#draft-intro").hidden = !draft;
  $("#draft-context").hidden = !draft;
  $("#draft-bash-control").hidden = !draft;
  $("#draft-model-control").hidden = !draft;
  $("#composer-hint").textContent = state.draftSubmitting
    ? "Creating session…"
    : !session && !draft
    ? "No session selected"
    : !state.config?.apiConfigured
      ? "DEEPSEEK_API_KEY is missing"
      : active
        ? "Working in the background"
        : draft ? "Ctrl/⌘ + Enter to start" : "Ctrl/⌘ + Enter to send";
}

async function addWorkspace(event) {
  event.preventDefault();
  const returnToDraft = state.draftSession;
  try {
    const data = await request("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: $("#workspace-path-input").value, name: $("#workspace-name-input").value })
    });
    $("#workspace-dialog").close();
    state.workspaces = (await request("/api/workspaces")).workspaces;
    if (returnToDraft) await setDraftWorkspace(data.workspace.id);
    else await selectWorkspace(data.workspace.id);
  } catch (error) {
    showToast(error.message, true);
  }
}

function openWorkspaceDialog() {
  $("#workspace-name-input").value = "";
  $("#workspace-path-input").value = "";
  $("#workspace-dialog").showModal();
}

async function deleteWorkspace(workspace) {
  if (!confirm(`Remove workspace “${workspace.name}”? Files on disk will not be deleted.`)) return;
  try {
    await request(`/api/workspaces/${encodeURIComponent(workspace.id)}`, { method: "DELETE" });
    state.workspaces = (await request("/api/workspaces")).workspaces;
    await selectWorkspace(state.workspaces[0]?.id || null);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function openFolderBrowser() {
  $("#folder-dialog").showModal();
  await browseDirectory($("#workspace-path-input").value || undefined);
}

async function browseDirectory(directory) {
  try {
    const query = directory ? `?path=${encodeURIComponent(directory)}` : "";
    const data = await request(`/api/directories${query}`);
    state.currentDirectory = data.current;
    $("#directory-path").textContent = data.current;
    $("#directory-up").disabled = !data.parent;
    $("#directory-up").dataset.path = data.parent || "";
    const list = $("#directory-list");
    list.replaceChildren();
    for (const entry of data.entries) {
      const row = element("button", "directory-row", { type: "button" });
      row.append(element("span", "folder-symbol", {}, "▰"));
      row.append(element("span", "", {}, entry.name));
      row.addEventListener("click", () => void browseDirectory(entry.path));
      list.append(row);
    }
    if (!data.entries.length) list.append(element("div", "empty-panel", {}, "No subfolders."));
  } catch (error) {
    showToast(error.message, true);
  }
}

function selectCurrentDirectory() {
  $("#workspace-path-input").value = state.currentDirectory || "";
  $("#folder-dialog").close();
}

function startDraftSession() {
  const workspace = currentWorkspace();
  if (!workspace) return;
  closeEventStream();
  state.sessionId = null;
  state.session = null;
  state.draftSession = true;
  state.draftSubmitting = false;
  $("#prompt").value = "";
  $("#draft-model").value = "";
  $("#draft-allow-bash").checked = true;
  autoSizePrompt();
  renderSessions();
  renderSession();
  closeMobilePanels();
  requestAnimationFrame(() => $("#prompt").focus());
}

async function changeDraftWorkspace(event) {
  if (event.target.value === "__add__") {
    event.target.value = state.workspaceId || "";
    openWorkspaceDialog();
    return;
  }
  await setDraftWorkspace(event.target.value);
}

async function setDraftWorkspace(workspaceId) {
  try {
    const data = await request(`/api/sessions?workspaceId=${encodeURIComponent(workspaceId)}`);
    state.workspaceId = workspaceId;
    localStorage.setItem("hermes-web-workspace", workspaceId);
    state.sessions = data.sessions;
    renderWorkspaces();
    renderWorkspaceHeader();
    renderSessions();
    renderSession();
  } catch (error) {
    showToast(error.message, true);
  }
}

function populateDraftControls() {
  const workspaceSelect = $("#draft-workspace");
  workspaceSelect.replaceChildren(...state.workspaces.map((workspace) =>
    element("option", "", { value: workspace.id }, workspace.name)
  ));
  workspaceSelect.append(element("option", "", { value: "__add__" }, "Add workspace…"));
  workspaceSelect.value = state.workspaceId || "";

  const modelSelect = $("#draft-model");
  const selectedModel = modelSelect.value || state.config?.defaultModel || "";
  const models = [...new Set([selectedModel, state.config?.defaultModel, ...state.models].filter(Boolean))];
  modelSelect.replaceChildren(...models.map((model) => element("option", "", { value: model }, model)));
  modelSelect.value = selectedModel;
}

async function deleteSession(session) {
  if (!confirm(`Delete session “${session.title}”? This removes its saved transcript.`)) return;
  try {
    await request(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
    if (state.sessionId === session.id) {
      state.sessionId = null;
      state.session = null;
      closeEventStream();
      localStorage.removeItem("hermes-web-session");
    }
    await refreshSessions();
    if (!state.session && state.sessions[0]) await selectSession(state.sessions[0].id, false);
    else renderSession();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function sendMessage(event) {
  event.preventDefault();
  const input = $("#prompt");
  const content = input.value.trim();
  const isDraft = state.draftSession && !state.session;
  if (!content || (!state.sessionId && !isDraft)) return;
  input.value = "";
  autoSizePrompt();
  try {
    if (isDraft) {
      state.draftSubmitting = true;
      updateComposer();
      const created = await request("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          workspaceId: state.workspaceId,
          model: $("#draft-model").value || state.config.defaultModel,
          allowShell: $("#draft-allow-bash").checked
        })
      });
      state.draftSession = false;
      state.draftSubmitting = false;
      state.sessionId = created.session.id;
      state.session = created.session;
      localStorage.setItem("hermes-web-session", created.session.id);
      renderSession();
      openEventStream(created.session.id);
      void refreshSessions().catch((error) => showToast(error.message, true));
    }
    const data = await request(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content })
    });
    state.session = data.session;
    renderSession(true);
  } catch (error) {
    state.draftSubmitting = false;
    input.value = content;
    autoSizePrompt();
    updateComposer();
    showToast(error.message, true);
  }
}

async function stopSession() {
  if (!state.sessionId) return;
  try {
    await request(`/api/sessions/${encodeURIComponent(state.sessionId)}/stop`, { method: "POST" });
  } catch (error) {
    showToast(error.message, true);
  }
}

async function refreshSessions() {
  if (!state.workspaceId) return;
  state.sessions = (await request(`/api/sessions?workspaceId=${encodeURIComponent(state.workspaceId)}`)).sessions;
  renderSessions();
}

function scheduleSessionRefresh() {
  clearTimeout(state.sessionRefreshTimer);
  state.sessionRefreshTimer = setTimeout(() => void refreshSessions(), 180);
}

async function loadModels() {
  if (!state.config.apiConfigured) return;
  try {
    const data = await request("/api/models");
    state.models = data.models;
    if (state.draftSession) populateDraftControls();
  } catch (error) {
    showToast(`Could not load models: ${error.message}`, true);
  }
}

function renderServiceStatus() {
  $("#service-version").textContent = state.config ? `v${state.config.version}` : "";
  $("#status-version").textContent = state.config?.version || "—";
  $("#status-api").textContent = state.config?.apiConfigured ? "Configured" : "Missing key";
  $("#status-auth").textContent = state.config?.authRequired ? "Token required" : "Disabled";
}

function setServiceOnline() {
  $("#service-dot").className = "status-dot online";
  $("#service-label").textContent = "Online";
  renderServiceStatus();
}

function setServiceError(message) {
  $("#service-dot").className = "status-dot error";
  $("#service-label").textContent = message || "Offline";
}

function showMobilePanel(panel) {
  closeMobilePanels();
  document.body.classList.add(panel === "workspaces" ? "show-workspaces" : "show-sessions");
}

function closeMobilePanels() {
  document.body.classList.remove("show-workspaces", "show-sessions");
}

function autoSizePrompt() {
  const input = $("#prompt");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

function currentWorkspace() {
  return state.workspaces.find((item) => item.id === state.workspaceId) || null;
}

function isNearTimelineBottom() {
  const timeline = $("#timeline");
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 100;
}

function showToast(message, isError = false) {
  const toast = $("#toast");
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.className = `toast visible${isError ? " error" : ""}`;
  state.toastTimer = setTimeout(() => { toast.className = "toast"; }, 4_500);
}

function element(tag, className = "", attributes = {}, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function compactPath(value) {
  const parts = value.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : value;
}

function prettyJson(value) {
  try { return JSON.stringify(JSON.parse(value), null, 2); }
  catch { return value; }
}

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function relativeTime(value) {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}
