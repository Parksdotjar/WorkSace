const UI_STORAGE_KEY = "ideaflow-ui-v2";
const CLIENT_STORAGE_KEY = "ideaflow-client-id";

const defaultDocStyle = {
  fontFamily: "'Space Grotesk', sans-serif",
  fontSize: "18px",
  lineHeight: "1.8",
  color: "#ffffff",
};

const elements = {
  workspaceNameInput: document.getElementById("workspace-name-input"),
  syncStatus: document.getElementById("sync-status"),
  channelList: document.getElementById("channel-list"),
  newChannelButton: document.getElementById("new-channel-button"),
  newDocButton: document.getElementById("new-doc-button"),
  docTitleInput: document.getElementById("doc-title-input"),
  boldButton: document.getElementById("bold-button"),
  fontFamilySelect: document.getElementById("font-family-select"),
  fontSizeSelect: document.getElementById("font-size-select"),
  lineHeightSelect: document.getElementById("line-height-select"),
  textColorInput: document.getElementById("text-color-input"),
  editor: document.getElementById("editor"),
};

const clientId = loadClientId();
const uiState = loadUiState();

let workspace = null;
let stream = null;
let docSaveTimeoutId = null;
let workspaceSaveTimeoutId = null;
let remoteApplyTimeoutId = null;
let pendingRemoteWorkspace = null;
let lastLocalEditAt = 0;
let introAnimated = false;
let collectionAnimated = false;

bindEvents();
bootstrap();

async function bootstrap() {
  setSyncStatus("connecting");
  const loaded = await fetchWorkspace();
  if (loaded) {
    connectStream();
  }
}

async function fetchWorkspace() {
  try {
    const response = await fetch("/api/workspace");
    if (!response.ok) {
      throw new Error(`Workspace request failed with ${response.status}`);
    }

    const payload = await response.json();
    workspace = normalizeWorkspace(payload);
    normalizeUiState();
    saveUiState();
    render();
    setSyncStatus("live");
    return true;
  } catch (error) {
    console.error("Unable to load workspace.", error);
    setSyncStatus("offline");
    renderOfflineState();
    return false;
  }
}

function connectStream() {
  if (stream) {
    stream.close();
  }

  stream = new EventSource("/api/stream");

  stream.addEventListener("open", () => {
    setSyncStatus("live");
  });

  stream.addEventListener("workspace", (event) => {
    const payload = JSON.parse(event.data);

    if (payload.sourceClientId === clientId) {
      return;
    }

    const nextWorkspace = normalizeWorkspace(payload.workspace);
    const isActivelyEditing = Date.now() - lastLocalEditAt < 900;

    if (isActivelyEditing) {
      pendingRemoteWorkspace = nextWorkspace;
      schedulePendingRemoteApply();
      return;
    }

    applyRemoteWorkspace(nextWorkspace);
  });

  stream.addEventListener("error", () => {
    setSyncStatus("retrying");
  });
}

function bindEvents() {
  elements.newChannelButton.addEventListener("click", handleCreateChannel);
  elements.newDocButton.addEventListener("click", handleCreateDoc);

  elements.workspaceNameInput.addEventListener("input", (event) => {
    if (!workspace) {
      return;
    }

    workspace.workspaceName = sanitizeText(event.target.value, "workspace");
    lastLocalEditAt = Date.now();
    scheduleWorkspaceSync();
  });

  elements.docTitleInput.addEventListener("input", (event) => {
    const doc = getActiveDoc();
    if (!doc) {
      return;
    }

    doc.title = sanitizeText(event.target.value, "untitled");
    touchDoc(doc);
    lastLocalEditAt = Date.now();
    renderChannels();
    scheduleDocSync();
  });

  elements.editor.addEventListener("input", () => {
    const doc = getActiveDoc();
    if (!doc) {
      return;
    }

    doc.content = sanitizeEditorHtml(elements.editor.innerHTML);
    touchDoc(doc);
    lastLocalEditAt = Date.now();
    scheduleDocSync();
  });

  elements.boldButton.addEventListener("click", () => {
    if (!isSelectionInsideEditor()) {
      elements.editor.focus();
    }

    document.execCommand("styleWithCSS", false, true);
    document.execCommand("bold");
    syncEditorContentFromDom();
    updateBoldButtonState();
  });

  elements.fontFamilySelect.addEventListener("change", () => {
    updateActiveDocStyle({ fontFamily: elements.fontFamilySelect.value });
  });

  elements.fontSizeSelect.addEventListener("change", () => {
    updateActiveDocStyle({ fontSize: elements.fontSizeSelect.value });
  });

  elements.lineHeightSelect.addEventListener("change", () => {
    updateActiveDocStyle({ lineHeight: elements.lineHeightSelect.value });
  });

  elements.textColorInput.addEventListener("input", () => {
    if (isSelectionInsideEditor() && !window.getSelection().isCollapsed) {
      document.execCommand("styleWithCSS", false, true);
      document.execCommand("foreColor", false, elements.textColorInput.value);
      syncEditorContentFromDom();
      return;
    }

    updateActiveDocStyle({ color: elements.textColorInput.value });
  });

  document.addEventListener("selectionchange", updateBoldButtonState);
}

function render() {
  if (!workspace) {
    renderOfflineState();
    return;
  }

  elements.newChannelButton.disabled = false;
  elements.newDocButton.disabled = false;
  const doc = getActiveDoc();
  elements.workspaceNameInput.disabled = false;
  elements.workspaceNameInput.value = workspace.workspaceName;
  elements.docTitleInput.disabled = false;
  elements.boldButton.disabled = false;
  elements.fontFamilySelect.disabled = false;
  elements.fontSizeSelect.disabled = false;
  elements.lineHeightSelect.disabled = false;
  elements.textColorInput.disabled = false;
  elements.docTitleInput.value = doc.title;
  elements.editor.setAttribute("contenteditable", "true");
  elements.editor.innerHTML = doc.content;

  renderChannels();
  applyDocStyle(doc);
  runIntroAnimation();
}

function renderChannels() {
  elements.channelList.innerHTML = "";

  workspace.channels.forEach((channel) => {
    const folder = document.createElement("section");
    folder.className = "channel-folder";
    const open = Boolean(uiState.openChannelIds[channel.id]);
    const isActiveChannel = channel.id === uiState.activeChannelId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = `channel-button${isActiveChannel ? " active" : ""}`;
    button.innerHTML = `
      <span class="channel-label">
        <span class="folder-icon" aria-hidden="true"></span>
        <span>${escapeHtml(channel.name)}</span>
      </span>
      <span class="folder-mark">${open ? "open" : "closed"}</span>
    `;

    button.addEventListener("click", () => {
      uiState.activeChannelId = channel.id;
      uiState.openChannelIds[channel.id] = !uiState.openChannelIds[channel.id];
      normalizeUiState();
      saveUiState();
      render();
    });

    folder.appendChild(button);

    if (open) {
      const docList = document.createElement("div");
      docList.className = "doc-list";

      channel.docs.forEach((doc) => {
        const docButton = document.createElement("button");
        docButton.type = "button";
        docButton.className = `doc-item${
          doc.id === uiState.activeDocIdByChannel[channel.id] ? " active" : ""
        }`;
        docButton.textContent = doc.title;

        docButton.addEventListener("click", () => {
          uiState.activeChannelId = channel.id;
          uiState.activeDocIdByChannel[channel.id] = doc.id;
          uiState.openChannelIds[channel.id] = true;
          saveUiState();
          render();
        });

        docList.appendChild(docButton);
      });

      folder.appendChild(docList);
    }

    elements.channelList.appendChild(folder);
  });

  if (!collectionAnimated) {
    animateCollection(elements.channelList.children, 30);
  }
}

async function handleCreateChannel() {
  const name = window.prompt("channel name");
  if (!name) {
    return;
  }

  try {
    const payload = await requestJson("/api/channels", {
      method: "POST",
      body: JSON.stringify({ name }),
    });

    workspace = normalizeWorkspace(payload.workspace);
    uiState.activeChannelId = payload.channelId;
    uiState.activeDocIdByChannel[payload.channelId] = payload.docId;
    uiState.openChannelIds[payload.channelId] = true;
    normalizeUiState();
    saveUiState();
    render();
    setSyncStatus("live");
  } catch (error) {
    console.error("Unable to create channel.", error);
    setSyncStatus("error");
  }
}

async function handleCreateDoc() {
  const activeChannel = getActiveChannel();
  const title = window.prompt("document name");
  if (!title) {
    return;
  }

  try {
    const payload = await requestJson("/api/docs", {
      method: "POST",
      body: JSON.stringify({ channelId: activeChannel.id, title }),
    });

    workspace = normalizeWorkspace(payload.workspace);
    uiState.activeDocIdByChannel[activeChannel.id] = payload.docId;
    uiState.openChannelIds[activeChannel.id] = true;
    normalizeUiState();
    saveUiState();
    render();
    setSyncStatus("live");
  } catch (error) {
    console.error("Unable to create document.", error);
    setSyncStatus("error");
  }
}

function updateActiveDocStyle(stylePatch) {
  const doc = getActiveDoc();
  if (!doc) {
    return;
  }

  doc.style = {
    ...defaultDocStyle,
    ...doc.style,
    ...stylePatch,
  };

  touchDoc(doc);
  lastLocalEditAt = Date.now();
  applyDocStyle(doc);
  scheduleDocSync();
}

function applyDocStyle(doc) {
  const style = {
    ...defaultDocStyle,
    ...(doc.style || {}),
  };

  elements.editor.style.fontFamily = style.fontFamily;
  elements.editor.style.fontSize = style.fontSize;
  elements.editor.style.lineHeight = style.lineHeight;
  elements.editor.style.color = style.color;

  elements.fontFamilySelect.value = style.fontFamily;
  elements.fontSizeSelect.value = style.fontSize;
  elements.lineHeightSelect.value = style.lineHeight;
  elements.textColorInput.value = normalizeColor(style.color);
  updateBoldButtonState();
}

function syncEditorContentFromDom() {
  const doc = getActiveDoc();
  if (!doc) {
    return;
  }

  doc.content = sanitizeEditorHtml(elements.editor.innerHTML);
  touchDoc(doc);
  lastLocalEditAt = Date.now();
  scheduleDocSync();
}

function updateBoldButtonState() {
  if (!document.queryCommandSupported || !document.queryCommandSupported("bold")) {
    return;
  }

  const active = isSelectionInsideEditor() && document.queryCommandState("bold");
  elements.boldButton.classList.toggle("active", active);
}

function isSelectionInsideEditor() {
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) {
    return false;
  }

  const anchorNode = selection.anchorNode;
  return anchorNode ? elements.editor.contains(anchorNode) : false;
}

function scheduleWorkspaceSync() {
  window.clearTimeout(workspaceSaveTimeoutId);
  setSyncStatus("saving");
  workspaceSaveTimeoutId = window.setTimeout(() => {
    syncWorkspaceName();
  }, 250);
}

async function syncWorkspaceName() {
  try {
    await requestJson("/api/workspace", {
      method: "PUT",
      body: JSON.stringify({ workspaceName: workspace.workspaceName }),
    });

    setSyncStatus("live");
  } catch (error) {
    console.error("Unable to save workspace.", error);
    setSyncStatus("error");
  }
}

function scheduleDocSync() {
  window.clearTimeout(docSaveTimeoutId);
  setSyncStatus("saving");
  docSaveTimeoutId = window.setTimeout(() => {
    syncActiveDoc();
  }, 220);
}

async function syncActiveDoc() {
  const activeChannel = getActiveChannel();
  const doc = getActiveDoc();

  try {
    await requestJson(`/api/docs/${doc.id}`, {
      method: "PUT",
      body: JSON.stringify({
        channelId: activeChannel.id,
        title: doc.title,
        content: doc.content,
        style: doc.style,
        lastEdited: doc.lastEdited,
      }),
    });

    setSyncStatus("live");
  } catch (error) {
    console.error("Unable to save document.", error);
    setSyncStatus("error");
  }
}

function applyRemoteWorkspace(nextWorkspace) {
  workspace = nextWorkspace;
  normalizeUiState();
  saveUiState();
  render();
}

function schedulePendingRemoteApply() {
  window.clearTimeout(remoteApplyTimeoutId);
  remoteApplyTimeoutId = window.setTimeout(() => {
    if (!pendingRemoteWorkspace) {
      return;
    }

    if (Date.now() - lastLocalEditAt < 900) {
      schedulePendingRemoteApply();
      return;
    }

    const nextWorkspace = pendingRemoteWorkspace;
    pendingRemoteWorkspace = null;
    applyRemoteWorkspace(nextWorkspace);
  }, 900);
}

function normalizeWorkspace(input) {
  const safeWorkspace = {
    workspaceName: sanitizeText(input.workspaceName, "workspace"),
    channels: Array.isArray(input.channels) && input.channels.length ? input.channels : [createFallbackChannel()],
  };

  safeWorkspace.channels = safeWorkspace.channels.map((channel, index) => {
    const safeChannel = {
      id: channel.id || `channel-${index + 1}`,
      name: sanitizeText(channel.name, `channel-${index + 1}`),
      docs: Array.isArray(channel.docs) && channel.docs.length ? channel.docs : [createFallbackDoc()],
    };

    safeChannel.docs = safeChannel.docs.map((doc, docIndex) => ({
      id: doc.id || `${safeChannel.id}-doc-${docIndex + 1}`,
      title: sanitizeText(doc.title, "untitled"),
      content: sanitizeEditorHtml(doc.content || ""),
      lastEdited: doc.lastEdited || new Date().toISOString(),
      style: {
        ...defaultDocStyle,
        ...(doc.style || {}),
      },
    }));

    return safeChannel;
  });

  return safeWorkspace;
}

function normalizeUiState() {
  if (!workspace || !workspace.channels.length) {
    return;
  }

  if (!workspace.channels.some((channel) => channel.id === uiState.activeChannelId)) {
    uiState.activeChannelId = workspace.channels[0].id;
  }

  uiState.activeDocIdByChannel ||= {};
  uiState.openChannelIds ||= {};

  workspace.channels.forEach((channel) => {
    if (
      !uiState.activeDocIdByChannel[channel.id] ||
      !channel.docs.some((doc) => doc.id === uiState.activeDocIdByChannel[channel.id])
    ) {
      uiState.activeDocIdByChannel[channel.id] = channel.docs[0].id;
    }

    if (typeof uiState.openChannelIds[channel.id] !== "boolean") {
      uiState.openChannelIds[channel.id] = channel.id === uiState.activeChannelId;
    }
  });
}

function getActiveChannel() {
  return workspace.channels.find((channel) => channel.id === uiState.activeChannelId) || workspace.channels[0];
}

function getActiveDoc() {
  const channel = getActiveChannel();
  const activeDocId = uiState.activeDocIdByChannel[channel.id];
  return channel.docs.find((doc) => doc.id === activeDocId) || channel.docs[0];
}

function renderOfflineState() {
  elements.newChannelButton.disabled = true;
  elements.newDocButton.disabled = true;
  elements.workspaceNameInput.value = "workspace";
  elements.workspaceNameInput.disabled = true;
  elements.docTitleInput.value = "untitled";
  elements.docTitleInput.disabled = true;
  elements.boldButton.disabled = true;
  elements.fontFamilySelect.disabled = true;
  elements.fontSizeSelect.disabled = true;
  elements.lineHeightSelect.disabled = true;
  elements.textColorInput.disabled = true;
  elements.channelList.innerHTML = "";
  elements.editor.innerHTML = "";
  elements.editor.setAttribute("contenteditable", "false");
}

function runIntroAnimation() {
  if (!window.anime) {
    return;
  }

  if (!introAnimated) {
    introAnimated = true;
    collectionAnimated = true;
    window.anime({
      targets: "[data-animate='intro']",
      opacity: [0, 1],
      translateY: [18, 0],
      duration: 700,
      easing: "easeOutExpo",
      delay: window.anime.stagger(70),
    });
  }
}

function animateCollection(items, offset) {
  if (!window.anime || !items.length) {
    collectionAnimated = true;
    return;
  }

  collectionAnimated = true;
  window.anime.remove(items);
  window.anime({
    targets: items,
    opacity: [0, 1],
    translateY: [offset, 0],
    duration: 420,
    delay: window.anime.stagger(40),
    easing: "easeOutQuad",
  });
}

function setSyncStatus(message) {
  elements.syncStatus.textContent = message;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "X-Client-Id": clientId,
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  return response.json();
}

function createFallbackChannel() {
  return {
    id: "channel-main",
    name: "main",
    docs: [createFallbackDoc()],
  };
}

function createFallbackDoc() {
  return {
    id: createId("doc"),
    title: "untitled",
    content: "",
    lastEdited: new Date().toISOString(),
    style: { ...defaultDocStyle },
  };
}

function touchDoc(doc) {
  doc.lastEdited = new Date().toISOString();
}

function loadUiState() {
  try {
    const saved = window.localStorage.getItem(UI_STORAGE_KEY);
    if (!saved) {
      return { activeChannelId: "", activeDocIdByChannel: {}, openChannelIds: {} };
    }

    const parsed = JSON.parse(saved);
    return {
      activeChannelId: parsed.activeChannelId || "",
      activeDocIdByChannel: parsed.activeDocIdByChannel || {},
      openChannelIds: parsed.openChannelIds || {},
    };
  } catch (error) {
    return { activeChannelId: "", activeDocIdByChannel: {}, openChannelIds: {} };
  }
}

function saveUiState() {
  window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify(uiState));
}

function loadClientId() {
  const existing = window.localStorage.getItem(CLIENT_STORAGE_KEY);
  if (existing) {
    return existing;
  }

  const next = createId("client");
  window.localStorage.setItem(CLIENT_STORAGE_KEY, next);
  return next;
}

function createId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeText(value, fallback) {
  const next = String(value || "").trim();
  return next || fallback;
}

function sanitizeEditorHtml(value) {
  if (!value || value === "<br>") {
    return "";
  }

  return value;
}

function normalizeColor(value) {
  if (/^#[0-9a-f]{6}$/i.test(value)) {
    return value;
  }

  const probe = document.createElement("span");
  probe.style.color = value;
  document.body.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();

  const match = resolved.match(/\d+/g);
  if (!match || match.length < 3) {
    return "#ffffff";
  }

  return `#${match
    .slice(0, 3)
    .map((part) => Number(part).toString(16).padStart(2, "0"))
    .join("")}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
