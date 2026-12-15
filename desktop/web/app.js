(function () {
  "use strict";

  var CURSOR_KEY = "omnidesk.sse.cursors.v1";
  var SESSION_CATEGORIES_KEY = "omnidesk.sessionCategories";
  var CLASSIFIER_SESSION_KEY = "omnidesk.classifierSession";
  var INTERNAL_CATEGORY = "__internal__";
  var COLLAPSED_CATEGORIES_KEY = "omnidesk.collapsedCategories";
  var TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted", "unknown"]);

  var state = {
    csrf: null,
    sessionId: null,
    initialized: false,
    appVisible: false,
    currentSession: null,
    currentTask: null,
    currentView: "chat",
    sessions: [],
    tasks: [],
    sessionTasks: {},
    sessionTurns: {},
    sessionResultAttempts: {},
    workRecords: [],
    taskItems: [],
    kbNotes: [],
    pendingIdem: null,
    pendingIdemSig: null,
    workspaces: [],
    fileFilter: { query: "", scope: "all" },
    filesLoaded: false,
    kbLoaded: false,
    taskItemsLoaded: false,
    worklogLoaded: false,
    writingLoaded: false,
    writingTasks: [],
    writingDetail: null,
    writingSectionNo: null,
    writingMode: "light",
    writingDirty: false,
    writingSaving: false,
    writingSaveTimer: null,
    writingTitleTimer: null,
    writingConflict: false,
    writingAssistant: {
      open: false,
      busy: false,
      taskId: null,
      sessionId: null,
      messages: [],
      error: null,
      selection: null,
      stopping: false,
      raf: null,
      writingId: null
    },
    writingSources: [],
    writingSourcesBusy: false,
    writingSourcesFor: null,
    writingSourceResults: [],
    writingSourceSearchOpen: false,
    writingExportBusy: false,
    models: [],
    profiles: null,
    profileCurrent: "",
    categories: [],
    category: "plain",
    sessionCategories: loadSessionCategories(),
    classifierSessionId: loadClassifierSessionId(),
    worklogAnalyzing: false,
    sessionQuery: "",
    collapsedCategories: loadCollapsedCategories(),
    collapsedReady: false,
    categoriesLoaded: false,
    statuses: {},
    transcripts: {},
    resultTexts: {},
    persistedAssistantTurns: {},
    categoryBackfillAttempted: {},
    pending: new Map(),
    events: [],
    cursors: loadCursors(),
    es: null,
    eventErrors: 0,
    toastTimer: null,
    activeDetail: null
  };

  var renderMessagesQueued = false;

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function loadCursors() {
    try {
      var value = JSON.parse(localStorage.getItem(CURSOR_KEY) || "{}");
      return value && typeof value === "object" ? value : {};
    } catch (error) {
      return {};
    }
  }

  function saveCursors() {
    try {
      localStorage.setItem(CURSOR_KEY, JSON.stringify(state.cursors));
    } catch (error) {
      // localStorage 不可用时只影响断线补漏，不影响当前订阅。
    }
  }

  function loadSessionCategories() {
    try {
      var value = JSON.parse(localStorage.getItem(SESSION_CATEGORIES_KEY) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (error) {
      return {};
    }
  }

  function loadClassifierSessionId() {
    try {
      return localStorage.getItem(CLASSIFIER_SESSION_KEY) || "";
    } catch (error) {
      return "";
    }
  }

  function saveClassifierSessionId(sessionId) {
    state.classifierSessionId = sessionId;
    try {
      localStorage.setItem(CLASSIFIER_SESSION_KEY, sessionId);
    } catch (error) {
      // localStorage 不可用时只影响后续分析复用，不影响当前判断。
    }
  }

  function saveSessionCategories() {
    try {
      localStorage.setItem(SESSION_CATEGORIES_KEY, JSON.stringify(state.sessionCategories));
    } catch (error) {
      // localStorage 不可用时只影响本机分类记忆。
    }
  }

  function loadCollapsedCategories() {
    try {
      var value = JSON.parse(localStorage.getItem(COLLAPSED_CATEGORIES_KEY) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (error) {
      return [];
    }
  }

  function saveCollapsedCategories() {
    try {
      localStorage.setItem(COLLAPSED_CATEGORIES_KEY, JSON.stringify(state.collapsedCategories));
    } catch (error) {
      // localStorage 不可用时只影响折叠记忆。
    }
  }

  function ApiError(status, code, message, detail) {
    this.status = status;
    this.code = code || "";
    this.message = message || ("HTTP " + status);
    this.detail = detail || {};
  }
  ApiError.prototype = Object.create(Error.prototype);

  async function request(method, path, body) {
    var headers = { "Accept": "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && state.csrf) headers["X-Omni-CSRF"] = state.csrf;
    var response;
    try {
      response = await fetch(path, {
        method: method,
        headers: headers,
        credentials: "same-origin",
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      if (isCfHost()) {
        showCfExpired();
        throw new ApiError(0, "CF_ACCESS_REQUIRED", "访问认证已过期");
      }
      throw new ApiError(0, "NETWORK", "无法连接 Gateway，请检查服务是否运行");
    }
    var payload = null;
    try { payload = await response.json(); } catch (error) { payload = null; }
    if (response.status === 401) {
      var errorCode = payload && payload.error ? payload.error.code : "";
      if (errorCode === "CF_ACCESS_REQUIRED") {
        showCfExpired();
        throw new ApiError(401, "CF_ACCESS_REQUIRED", "访问认证已过期");
      }
      showLogin("会话已失效，请重新输入 Token");
      throw new ApiError(401, "UNAUTHORIZED", "需要重新登录");
    }
    if (!response.ok) {
      var err = payload && payload.error ? payload.error : {};
      throw new ApiError(response.status, err.code, err.message || ("HTTP " + response.status), err.detail);
    }
    return payload || {};
  }

  function showToast(message, kind) {
    var node = $("toast");
    node.textContent = message;
    node.className = "toast" + (kind === "error" ? " error" : "");
    node.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { node.hidden = true; }, 4200);
  }

  function setConnection(label, kind) {
    $("connection-label").textContent = label;
    $("connection-state").className = "status-pill" + (kind ? " " + kind : "");
  }

  function isCfHost() {
    return /\.cloudflareaccess\.com|cf-access/i.test(window.location.hostname) === false && window.location.protocol === "https:" && window.location.hostname.indexOf("127.") !== 0 && window.location.hostname.indexOf("localhost") !== 0 && window.location.hostname.indexOf(".ts.net") === -1;
  }

  function showCfExpired() {
    // Cloudflare Access 边缘会话过期：提示刷新重新走 Access 验证，
    // 不弹静态 Token 输入框（公网通道不使用静态 Token）。
    state.appVisible = false;
    state.csrf = null;
    state.initialized = false;
    if (state.es) { state.es.close(); state.es = null; }
    var bootView = $("boot-view");
    if (bootView) bootView.hidden = true;
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    var hint = $("login-hint") || document.querySelector("#login-view .login-hint");
    if (hint) hint.style.display = "none";
    $("login-form").style.display = "none";
    var card = $("login-form").parentNode;
    var cfMsg = document.getElementById("cf-expired-msg");
    if (!cfMsg) {
      cfMsg = document.createElement("p");
      cfMsg.id = "cf-expired-msg";
      cfMsg.className = "login-hint";
      card.appendChild(cfMsg);
    }
    cfMsg.textContent = "访问认证已过期或网络中断，请点击重新验证。";
    cfMsg.style.display = "";
    if (!document.getElementById("cf-refresh-button")) {
      var refreshBtn = document.createElement("button");
      refreshBtn.id = "cf-refresh-button";
      refreshBtn.className = "btn-accent";
      refreshBtn.type = "button";
      refreshBtn.textContent = "重新验证";
      refreshBtn.addEventListener("click", function () {
        window.location.replace(window.location.pathname + "?reauth=" + Date.now());
      });
      card.appendChild(refreshBtn);
    }
  }

  function showLogin(message) {
    state.appVisible = false;
    state.csrf = null;
    state.initialized = false;
    if (state.es) { state.es.close(); state.es = null; }
    var bootView = $("boot-view");
    if (bootView) bootView.hidden = true;
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    $("login-error").textContent = message || "";
    // 公网通道（Cloudflare Access）不使用静态 Token：转"重新验证"页。
    if (isCfHost()) {
      showCfExpired();
      return;
    }
    var hint = $("login-hint") || document.querySelector("#login-view .login-hint");
    if (hint) hint.style.display = "";
    var cfMsg = document.getElementById("cf-expired-msg");
    if (cfMsg) cfMsg.style.display = "none";
    $("login-form").style.display = "";
    var stale = document.getElementById("cf-refresh-button");
    if (stale) stale.remove();
    $("token-input").focus();
  }

  async function enterApp(csrf) {
    state.csrf = csrf;
    state.filesLoaded = false;
    state.appVisible = true;
    var bootView = $("boot-view");
    if (bootView) bootView.hidden = true;
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    $("login-error").textContent = "";
    setConnection("连接中", "working");
    var ready = await ensureEngine(true);
    if (!ready) setConnection("引擎不可用", "offline");
    await Promise.allSettled([loadModels(), loadProfiles(), loadCategories(), loadSessions(), loadTasks()]);
    loadWorkspaces();
    loadWorkRecords();
    loadTaskItems();
    loadKnowledge();
    if (ready) connectEvents();
  }

  async function ensureEngine(silent) {
    setConnection("初始化引擎", "working");
    try {
      var result = await request("POST", "/api/init", {});
      state.initialized = true;
      setConnection("引擎就绪", "connected");
      if (!silent) showToast("引擎已初始化");
      return true;
    } catch (error) {
      state.initialized = false;
      setConnection("引擎不可用", "offline");
      if (!silent) showToast("初始化失败：" + error.message, "error");
      return false;
    }
  }

  async function logout() {
    var logoutUrl = null;
    try {
      var data = await request("POST", "/api/auth/logout", {});
      if (data && data.logout_url) logoutUrl = data.logout_url;
    } catch (error) {
      // 服务端会话已失效时同样按已退出处理。
    }
    if (logoutUrl) {
      // 公网通道：跳转 Cloudflare Access 边缘登出，一并清除边缘会话。
      window.location.assign(logoutUrl);
      return;
    }
    showLogin("已退出登录");
  }

  async function loadModels() {
    try {
      var data = await request("GET", "/api/models");
      state.models = Array.isArray(data.models) ? data.models : [];
      populateModels();
    } catch (error) {
      if (error.status !== 401) $("model-select").disabled = true;
    }
  }

  async function loadProfiles() {
    try {
      var data = await request("GET", "/api/profiles");
      state.profiles = data;
      state.profileCurrent = typeof data.current === "string" ? data.current : "";
      populateProfiles();
    } catch (error) {
      state.profiles = null;
      hideProfileSelects();
    }
  }

  async function loadCategories() {
    var select = $("category-select");
    try {
      var data = await request("GET", "/api/categories");
      var categories = Array.isArray(data.categories) ? data.categories.filter(function (item) {
        return item && typeof item.key === "string" && item.key.trim() &&
          typeof item.label === "string" && item.label.trim();
      }) : [];
      if (!categories.length) throw new Error("分类清单为空");
      state.categories = categories;
      state.categoriesLoaded = true;
      populateCategories();
    } catch (error) {
      state.categories = [];
      if (select) {
        var capsule = select.closest(".capsule");
        if (capsule) capsule.style.display = "none";
        else select.style.display = "none";
      }
      renderSessions();
    }
  }

  function populateCategories() {
    var select = $("category-select");
    if (!select) return;
    select.textContent = "";
    state.categories.forEach(function (item) {
      var option = el("option", null, item.label);
      option.value = item.key;
      select.appendChild(option);
    });
    var keys = state.categories.map(function (item) { return item.key; });
    if (keys.indexOf(state.category) === -1) {
      state.category = keys.indexOf("plain") === -1 ? keys[0] : "plain";
    }
    select.value = state.category;
    var capsule = select.closest(".capsule");
    if (capsule) capsule.style.display = "";
    renderSessions();
    if (state.currentSession) updateHeader();
  }

  function profileSelects() {
    return ["profile-select", "profile-select-mobile"].map($).filter(Boolean);
  }

  function hideProfileSelects() {
    profileSelects().forEach(function (select) {
      var capsule = select.closest(".capsule");
      if (capsule) capsule.style.display = "none";
    });
  }

  function populateProfiles() {
    var data = state.profiles || {};
    var options = Array.isArray(data.options) ? data.options : [];
    var current = state.profileCurrent;
    var names = options.map(function (option) { return option.name; });
    profileSelects().forEach(function (select) {
      select.textContent = "";
      if (current && names.indexOf(current) === -1) {
        var stale = el("option", null, "当前：" + current + "（不在清单）");
        stale.value = current;
        stale.disabled = true;
        select.appendChild(stale);
      }
      options.forEach(function (option) {
        if (!option || !option.name) return;
        var node = el("option", null, option.label || option.name);
        node.value = option.name;
        select.appendChild(node);
      });
      if (current) select.value = current;
      else if (data.standard) select.value = data.standard;
      select.disabled = false;
    });
  }

  function profileLabel(name) {
    var data = state.profiles || {};
    var options = Array.isArray(data.options) ? data.options : [];
    for (var i = 0; i < options.length; i += 1) {
      if (options[i] && options[i].name === name) return options[i].label || name;
    }
    return name;
  }

  function onProfileChange(id) {
    if (!state.profileCurrent) return;
    var select = $(id);
    if (!select) return;
    var next = select.value;
    var previous = state.profileCurrent;
    if (!next || next === previous) return;
    var label = profileLabel(next);
    profileSelects().forEach(function (node) { node.value = previous; });
    confirmDialog("切换版本会重启引擎，正在运行的任务会中断。继续？", function () {
      applyProfile(next, previous, label);
    });
  }

  async function applyProfile(profile, previous, label) {
    profileSelects().forEach(function (node) { node.disabled = true; });
    try {
      var result = await request("POST", "/api/profiles/select", { profile: profile });
      state.profileCurrent = profile;
      profileSelects().forEach(function (node) { node.value = profile; });
      var actualLabel = result && result.label ? result.label : label;
      showToast("已切换到 " + actualLabel + "，页面即将刷新");
      setTimeout(function () { location.reload(); }, 600);
    } catch (error) {
      profileSelects().forEach(function (node) {
        node.disabled = false;
        node.value = previous;
      });
      showToast("切换失败：" + (error && error.message ? error.message : "未知错误"), "error");
    }
  }

  function populateModels() {
    ["model-select", "model-select-mobile", "writing-model-select"].forEach(function (id) {
      var select = $(id);
      if (!select) return;
      select.textContent = "";
      var follow = el("option", null, "跟随会话");
      follow.value = "";
      select.appendChild(follow);
      state.models.forEach(function (model) {
        if (!model || !model.id) return;
        var option = el("option", null, (model.provider_name || model.provider || "") + " · " + (model.name || model.id));
        option.value = model.id;
        select.appendChild(option);
      });
      select.disabled = false;
    });
    populateEfforts();
    populateWritingEfforts();
  }

  function populateEfforts() {
    var select = $("effort-select");
    select.textContent = "";
    var none = el("option", null, "推理强度");
    none.value = "";
    select.appendChild(none);
    var model = state.models.find(function (item) { return item.id === $("model-select").value; });
    if (!model || !Array.isArray(model.efforts)) return;
    model.efforts.forEach(function (effort) {
      if (!effort || !effort.id) return;
      var option = el("option", null, effort.name || effort.id);
      option.value = effort.id;
      select.appendChild(option);
    });
  }

  function populateWritingEfforts() {
    var select = $("writing-effort-select");
    if (!select) return;
    var previous = select.value;
    var modelId = $("writing-model-select") ? $("writing-model-select").value : "";
    if (!modelId) {
      var chatMobile = $("model-select-mobile");
      var chatDesktop = $("model-select");
      modelId = (chatMobile && chatMobile.value) || (chatDesktop && chatDesktop.value) || "";
    }
    select.textContent = "";
    var follow = el("option", null, "思考等级：跟随");
    follow.value = "";
    select.appendChild(follow);
    var model = state.models.find(function (item) { return item.id === modelId; });
    if (!model || !Array.isArray(model.efforts)) {
      select.disabled = true;
      return;
    }
    model.efforts.forEach(function (effort) {
      if (!effort || !effort.id) return;
      var option = el("option", null, effort.name || effort.id);
      option.value = effort.id;
      select.appendChild(option);
    });
    if (previous) select.value = previous;
    select.disabled = false;
  }

  async function loadSessions() {
    try {
      var data = await request("GET", "/api/sessions");
      state.sessions = Array.isArray(data.groups) ? data.groups : [];
      renderSessions();
      await backfillSessionCategories();
    } catch (error) {
      if (error.status !== 401) showToast("读取会话失败：" + error.message, "error");
    }
  }

  async function onSessionCategoryChange() {
    var select = $("session-category-select");
    var session = state.currentSession;
    if (!select || !session) return;
    var sessionId = session.engine_session_id;
    if (!sessionId) return;
    var category = select.value || "plain";
    select.disabled = true;
    try {
      await request("POST", "/api/sessions/" + encodeURIComponent(sessionId) + "/category", {
        category: category
      });
      session.category = category;
      state.sessionCategories[sessionId] = category;
      state.categoryBackfillAttempted[sessionId] = true;
      saveSessionCategories();
      renderSessions();
      updateHeader();
      showToast("已归类为 " + (categoryLabelForKey(category) || category));
    } catch (error) {
      select.value = sessionCategoryKey(session);
      handleWriteError(error);
    } finally {
      syncSessionCategorySelect();
    }
  }

  async function backfillSessionCategories() {
    var requests = [];
    state.sessions.forEach(function (group) {
      var sessions = group && Array.isArray(group.sessions) ? group.sessions : [];
      sessions.forEach(function (session) {
        var sessionId = session && session.engine_session_id;
        if (!sessionId || state.categoryBackfillAttempted[sessionId]) return;
        var serverCategory = typeof session.category === "string" ? session.category.trim() : "";
        if (serverCategory === INTERNAL_CATEGORY) return;
        if (serverCategory) return;
        var localCategory = state.sessionCategories[sessionId];
        if (localCategory === INTERNAL_CATEGORY) return;
        if (typeof localCategory !== "string" || !localCategory) return;
        state.categoryBackfillAttempted[sessionId] = true;
        requests.push(
          request("POST", "/api/sessions/" + encodeURIComponent(sessionId) + "/category", { category: localCategory })
            .catch(function () { return null; })
        );
      });
    });
    if (requests.length) await Promise.all(requests);
  }

  function categoryDefinition(key) {
    for (var i = 0; i < state.categories.length; i += 1) {
      if (state.categories[i] && state.categories[i].key === key) return state.categories[i];
    }
    return null;
  }

  function categoryLabelForKey(key) {
    var category = categoryDefinition(key);
    if (category) {
      if (category.key === "weekly" && category.label === "工作记录") return "工作思考";
      return category.label || key;
    }
    return key === "plain" ? "未分类" : "";
  }

  function sessionCategoryKey(session) {
    var sessionId = session && session.engine_session_id;
    var serverCategory = session && typeof session.category === "string" ? session.category.trim() : "";
    if (serverCategory) return serverCategory;
    var assigned = sessionId ? state.sessionCategories[sessionId] : null;
    if (state.categories.length && typeof assigned === "string" && assigned) {
      return categoryDefinition(assigned) ? assigned : "plain";
    }
    return "plain";
  }

  function renderSessions() {
    var root = $("sessions-list");
    root.textContent = "";
    var total = 0;
    // 分类优先：会话跨工作区合并，再按 profile 分类顺序展示。
    var categories = state.categories.length ? state.categories : [{ key: "plain", label: "未分类" }];
    var query = state.sessionQuery.trim().toLowerCase();
    if (!state.collapsedReady && state.categoriesLoaded) {
      var savedCollapsed = null;
      try { savedCollapsed = localStorage.getItem(COLLAPSED_CATEGORIES_KEY); } catch (error) {}
      if (savedCollapsed === null && window.matchMedia("(max-width: 767.98px)").matches) {
        state.collapsedCategories = categories.map(function (category) { return category.key; });
      }
      state.collapsedReady = true;
    }
    var buckets = [];
    var bucketsByKey = {};
    categories.forEach(function (category) {
      if (!category || !category.key || bucketsByKey[category.key]) return;
      var bucket = { key: category.key, label: category.label || category.key, sessions: [] };
      bucketsByKey[category.key] = bucket;
      buckets.push(bucket);
    });
    var unknownBucket = null;

    function bucketFor(key) {
      if (bucketsByKey[key]) return bucketsByKey[key];
      if (bucketsByKey.plain) return bucketsByKey.plain;
      if (!unknownBucket) {
        unknownBucket = { key: "__unknown__", label: "未分类", sessions: [] };
        buckets.push(unknownBucket);
      }
      return unknownBucket;
    }

    state.sessions.forEach(function (group) {
      var sessions = Array.isArray(group.sessions) ? group.sessions : [];
      sessions.forEach(function (session) {
        var categoryKey = sessionCategoryKey(session);
        if (categoryKey === INTERNAL_CATEGORY) return;
        var title = sessionDisplayName(session);
        if (query && title.toLowerCase().indexOf(query) === -1) return;
        bucketFor(categoryKey).sessions.push(session);
        total += 1;
      });
    });

    function buildSessionItem(session) {
      var item = el("button", "side-item");
      item.type = "button";
      var title = el("span", "item-title", sessionDisplayName(session));
      var meta = el("span", "item-meta", session.running ? "进行中" : (session.updated_at ? formatSessionTime(session.updated_at) : ""));
      item.appendChild(title);
      item.appendChild(meta);
      if (state.currentSession && state.currentSession.engine_session_id === session.engine_session_id) {
        item.classList.add("active");
      }
      item.addEventListener("click", function () {
        state.currentSession = session;
        state.currentTask = null;
        closeDrawer();
        switchView("chat");
        updateHeader();
        renderSessions();
        renderTasks();
        renderMessages();
        renderStatus();
        renderResult();
        renderPending();
        var recoverBtn = $("recover-session-button");
        if (recoverBtn) recoverBtn.disabled = false;
        if (!String(session.engine_session_id || "").startsWith("desk-")) {
          recoverSession(true);
        }
        loadSessionTasks(session);
      });
      var remove = el("span", "side-item-remove", "删除");
      remove.setAttribute("role", "button");
      remove.setAttribute("aria-label", "删除会话 " + sessionDisplayName(session));
      remove.addEventListener("click", function (event) {
        event.stopPropagation();
        deleteSession(session);
      });
      item.appendChild(remove);
      return item;
    }

    function deleteSession(session) {
      var sessionId = session && session.engine_session_id;
      if (!sessionId) return;
      confirmDialog("删除会话「" + sessionDisplayName(session) + "」？", function () {
        void (async function () {
          try {
            await request("POST", "/api/sessions/" + encodeURIComponent(sessionId) + "/delete", {});
            showToast("会话已删除");
            if (state.currentSession && state.currentSession.engine_session_id === sessionId) {
              state.currentSession = null;
              state.currentTask = null;
              renderMessages();
              updateHeader();
            }
            await loadSessions();
          } catch (error) {
            if (error.status !== 401) showToast("删除会话失败：" + error.message, "error");
          }
        })();
      });
    }

    buckets.forEach(function (bucket) {
      if (!bucket.sessions.length) return;
      var collapsed = query ? false : state.collapsedCategories.indexOf(bucket.key) >= 0;
      var header = el("button", "side-group-toggle");
      header.type = "button";
      header.setAttribute("aria-expanded", collapsed ? "false" : "true");
      header.appendChild(el("span", "chevron", collapsed ? "▸" : "▾"));
      header.appendChild(el("span", "group-label", bucket.label));
      header.appendChild(el("span", "group-count", String(bucket.sessions.length)));
      header.addEventListener("click", function () {
        if (state.sessionQuery) {
          state.sessionQuery = "";
          var searchInput = $("session-search");
          if (searchInput) searchInput.value = "";
        }
        var index = state.collapsedCategories.indexOf(bucket.key);
        if (index >= 0) state.collapsedCategories.splice(index, 1);
        else state.collapsedCategories.push(bucket.key);
        saveCollapsedCategories();
        renderSessions();
      });
      root.appendChild(header);
      var items = el("div", "side-group-items" + (collapsed ? " collapsed" : ""));
      bucket.sessions.forEach(function (session) { items.appendChild(buildSessionItem(session)); });
      root.appendChild(items);
    });
    if (!total) root.appendChild(el("div", "side-empty", query ? "没有匹配的会话" : "暂无会话"));
    var sessionCount = $("session-count");
    if (sessionCount) sessionCount.textContent = String(total);
  }

  function sessionDisplayName(session) {
    var title = session && typeof session.title === "string" ? session.title.trim() : "";
    if (title) return title;
    return "会话 " + shortId((session && session.engine_session_id) || "");
  }

  function formatSessionTime(epochSeconds) {
    var date = new Date(epochSeconds * 1000);
    var now = new Date();
    var sameDay = date.toDateString() === now.toDateString();
    var hh = String(date.getHours()).padStart(2, "0");
    var mm = String(date.getMinutes()).padStart(2, "0");
    if (sameDay) return hh + ":" + mm;
    return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + hh + ":" + mm;
  }

  function getSelectedWorkspace() {
    var desktopSel = $("workspace-select");
    if (desktopSel && desktopSel.value && desktopSel.value.trim()) return desktopSel.value.trim();
    var mobileSel = $("workspace-select-mobile");
    if (mobileSel && mobileSel.value && mobileSel.value.trim()) return mobileSel.value.trim();
    var legacyInput = $("workspace-input");
    if (legacyInput && legacyInput.value && legacyInput.value.trim()) return legacyInput.value.trim();
    if (state.workspaces.length && state.workspaces[0] && state.workspaces[0].path) {
      return String(state.workspaces[0].path).trim();
    }
    return "";
  }

  async function recoverSession(silent) {
    var session = state.currentSession;
    if (!session) return;
    var body = {};
    if (session.workspace_token) {
      body.workspace_token = session.workspace_token;
    } else {
      var workspace = getSelectedWorkspace();
      if (workspace) body.cwd = workspace;
    }
    try {
      var result = await request(
        "POST",
        "/api/sessions/" + encodeURIComponent(session.engine_session_id) + "/recover",
        body
      );
      if (result.workspace_label) session.workspace_label = result.workspace_label;
      session.resume_status = "resumed";
      renderSessions();
      updateHeader();
      if (!silent) showToast("会话已恢复");
    } catch (error) {
      if (error.status !== 401) showToast("恢复会话失败：" + error.message, "error");
    }
  }

  async function loadSessionTasks(session) {
    var sessionId = session && session.engine_session_id;
    if (!sessionId) return;
    var failure = null;
    try {
      var data = await request("GET", "/api/sessions/" + encodeURIComponent(sessionId) + "/tasks");
      state.sessionTasks[sessionId] = Array.isArray(data.records) ? data.records : [];
    } catch (error) {
      failure = error;
      state.sessionTasks[sessionId] = state.sessionTasks[sessionId] || [];
    }
    try {
      var turnsData = await request("GET", "/api/sessions/" + encodeURIComponent(sessionId) + "/turns");
      state.sessionTurns[sessionId] = Array.isArray(turnsData.turns) ? turnsData.turns : [];
    } catch (error) {
      // turns 接口不可用时保留按任务重建的降级路径。
      delete state.sessionTurns[sessionId];
    }
    if (failure && failure.status !== 401) {
      showToast("读取会话任务失败：" + failure.message, "error");
    }
    if (state.currentSession && state.currentSession.engine_session_id === sessionId) {
      renderMessages();
    }
  }

  async function loadTasks() {
    try {
      var data = await request("GET", "/api/task-records?limit=100");
      state.tasks = Array.isArray(data.records) ? data.records : [];
      renderTasks();
      var taskCount = $("task-count");
      if (taskCount) taskCount.textContent = String(state.tasks.length);
    } catch (error) {
      if (error.status !== 401) return;
    }
  }

  function renderTasks() {
    var root = $("tasks-list");
    if (!root) return;
    root.textContent = "";
    if (!state.tasks.length) {
      root.appendChild(el("div", "side-empty", "暂无任务"));
      return;
    }
    state.tasks.forEach(function (task) {
      var item = el("button", "side-item");
      item.type = "button";
      item.appendChild(el("span", "item-title", shortId(task.omni_task_id)));
      item.appendChild(el("span", "item-meta", task.state || "unknown"));
      if (task.omni_task_id === state.currentTask) item.classList.add("active");
      item.addEventListener("click", function () { selectTask(task.omni_task_id); });
      root.appendChild(item);
    });
  }

  function shortId(id) {
    var value = String(id || "");
    if (value.length <= 22) return value;
    return value.slice(0, 9) + "…" + value.slice(-7);
  }

  async function loadKnowledge() {
    try {
      var data = await request("GET", "/api/knowledge");
      state.kbNotes = [];
      collectNotes(data.tree, "");
      renderKnowledge(state.kbNotes);
    } catch (error) {
      // 未配置知识库根（501）时静默隐藏，不阻塞主流程。
      if (error.status !== 501) showToast("知识库加载失败：" + error.message, "error");
    }
  }

  function collectNotes(node, prefix) {
    if (!node) return;
    var notes = Array.isArray(node.notes) ? node.notes : [];
    notes.forEach(function (n) { n.rel_path = n.rel_path || (prefix ? prefix + "/" + n.path : n.path); });
    state.kbNotes = state.kbNotes.concat(notes);
    var dirs = node.dirs || {};
    Object.keys(dirs).forEach(function (name) {
      collectNotes(dirs[name], prefix ? prefix + "/" + name : name);
    });
  }

  function renderKnowledge(notes) {
    var root = $("kb-list");
    if (!root) return;
    root.textContent = "";
    var kbCount = $("kb-count");
    if (kbCount) kbCount.textContent = String(notes.length);
    if (!notes.length) {
      root.appendChild(el("div", "side-empty", "知识库为空"));
      return;
    }
    notes.forEach(function (note) {
      var item = el("button", "side-item");
      item.type = "button";
      item.appendChild(el("span", "item-title", note.title || note.rel_path));
      item.appendChild(el("span", "item-meta", note.excerpt ? note.excerpt.slice(0, 30) : note.rel_path));
      item.addEventListener("click", async function () {
        try {
          var data = await request("GET", "/api/knowledge/" + encodeURIComponent(note.rel_path));
          showKnowledgeNote(data.note);
        } catch (error) {
          showToast("读取笔记失败：" + error.message, "error");
        }
      });
      root.appendChild(item);
    });
  }

  var SYNC_SCOPE_LABELS = [
    ["knowledge", "知识库"],
    ["writing", "写作"],
    ["worklog", "工作思考"],
    ["tasks", "任务"],
    ["materials", "素材"]
  ];

  function fileDownloadUrl(scope, relPath) {
    return "/api/files/download?scope=" + encodeURIComponent(scope) +
      "&path=" + encodeURIComponent(relPath);
  }

  function formatFileSize(size) {
    var value = Number(size);
    if (!isFinite(value) || value < 0) return "0 KB";
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + " MB";
    return (value / 1024).toFixed(1) + " KB";
  }

  function relativeEpochTime(epochSeconds) {
    var value = Number(epochSeconds);
    if (!isFinite(value) || value <= 0) return "";
    var seconds = Math.max(0, Date.now() / 1000 - value);
    if (seconds < 60) return "刚刚";
    if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
    if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
    if (seconds < 86400 * 7) return Math.floor(seconds / 86400) + " 天前";
    var date = new Date(value * 1000);
    return (date.getMonth() + 1) + "月" + date.getDate() + "日";
  }

  // 重放各 scope 的缓存数据（应用当前筛选）；数据模型存于 state.fileCache。
  function applyFileFilter() {
    var cache = state.fileCache || {};
    renderFiles("files-deliverables", "deliverables", cache.deliverables || []);
    renderFiles("files-artifacts", "artifacts", cache.artifacts || []);
    renderFiles("files-exports", "exports", cache.exports || []);
    renderFiles("files-materials", "materials", cache.materials || []);
    renderFiles("files-writing", "writing", cache.writing || []);
    loadSyncOverview();
    // 全局空态：所有分组都不可见时显示
    var sections = document.querySelectorAll("#files-sections .files-section");
    var anyVisible = Array.prototype.some.call(sections, function (s) { return !s.hidden; });
    var emptyEl = $("files-empty");
    if (emptyEl) emptyEl.hidden = anyVisible;
  }

  var FILE_ICONS = {
    md: "📝", txt: "📄", pdf: "📕", doc: "📘", docx: "📘",
    xls: "📗", xlsx: "📗", csv: "📗", ppt: "📙", pptx: "📙",
    png: "🖼", jpg: "🖼", jpeg: "🖼", gif: "🖼", webp: "🖼", svg: "🖼",
    zip: "🗜", gz: "🗜", tar: "🗜", "7z": "🗜",
    js: "📜", py: "📜", json: "📜", html: "📜", css: "📜", yml: "📜", yaml: "📜"
  };

  function fileIcon(name) {
    var ext = String(name || "").split(".").pop().toLowerCase();
    return FILE_ICONS[ext] || "📄";
  }

  function fileMatchesFilter(item, scope) {
    var f = state.fileFilter;
    if (f.scope !== "all" && f.scope !== scope) return false;
    if (!f.query) return true;
    return String(item.rel_path || "").toLowerCase().indexOf(f.query) >= 0;
  }

  function renderFiles(rootId, scope, items) {
    var root = $(rootId);
    if (!root) return;
    root.textContent = "";
    var visible = items.filter(function (item) { return fileMatchesFilter(item, scope); });
    var countEl = $(rootId + "-count");
    if (countEl) countEl.textContent = String(items.length);
    var section = root.closest(".files-section");
    if (section) section.hidden = visible.length === 0 && items.length > 0;
    if (!visible.length) {
      root.appendChild(el("div", "side-empty", items.length ? "本组无匹配文件" : "暂无文件"));
      return;
    }
    var query = state.fileFilter.query;
    visible.forEach(function (item) {
      var row = el("div", "file-row");
      row.appendChild(el("span", "file-icon", fileIcon(item.rel_path)));
      var name = el("span", "file-name");
      if (query) {
        // 命中片段高亮（大小写不敏感）
        var text = String(item.rel_path);
        var lower = text.toLowerCase();
        var q = query.toLowerCase();
        var at = lower.indexOf(q);
        if (at >= 0) {
          if (at > 0) name.appendChild(document.createTextNode(text.slice(0, at)));
          name.appendChild(el("mark", "file-hit", text.slice(at, at + q.length)));
          name.appendChild(document.createTextNode(text.slice(at + q.length)));
        } else {
          name.textContent = text;
        }
      } else {
        name.textContent = String(item.rel_path);
      }
      var link = el("a", "file-link", "下载");
      link.href = fileDownloadUrl(scope, item.rel_path);
      link.setAttribute("download", "");
      row.appendChild(name);
      row.appendChild(el("span", "file-meta", formatFileSize(item.size)));
      row.appendChild(link);
      root.appendChild(row);
    });
  }

  async function loadSyncOverview() {
    var root = $("files-sync");
    if (!root) return;
    root.textContent = "";
    var section = root.closest(".files-section");
    if (section) section.hidden = state.fileFilter.scope !== "all" && state.fileFilter.scope !== "sync";
    if (section && section.hidden) return;
    root.appendChild(el("div", "side-empty", "正在读取同步状态…"));
    var payload = null;
    try {
      var response = await fetch("/api/sync/manifest", {
        method: "GET",
        headers: { "Accept": "application/json" },
        credentials: "same-origin"
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      payload = await response.json();
    } catch (error) {
      root.textContent = "";
      root.appendChild(el("div", "side-empty", "同步状态不可用"));
      return;
    }
    var scopes = payload && payload.scopes ? payload.scopes : {};
    root.textContent = "";
    SYNC_SCOPE_LABELS.forEach(function (entry) {
      var scope = entry[0];
      var items = Array.isArray(scopes[scope]) ? scopes[scope] : [];
      var latest = 0;
      items.forEach(function (item) {
        var mtime = Number(item && item.mtime);
        if (isFinite(mtime) && mtime > latest) latest = mtime;
      });
      var row = el("div", "file-row sync-row");
      row.appendChild(el("span", "file-name", entry[1]));
      var detail = items.length + " 个文件";
      if (latest) detail += " · 最近写入 " + relativeEpochTime(latest);
      row.appendChild(el("span", "file-meta", detail));
      root.appendChild(row);
    });
  }

  async function loadFilesOverview(force) {
    if (state.filesLoaded && !force) return;
    var materials = $("files-materials");
    var writing = $("files-writing");
    var deliverables = $("files-deliverables");
    var artifacts = $("files-artifacts");
    var exportsList = $("files-exports");
    if (materials) materials.textContent = "正在读取素材…";
    if (writing) writing.textContent = "正在读取写作目录…";
    if (deliverables) deliverables.textContent = "正在读取交付物…";
    if (artifacts) artifacts.textContent = "正在读取成果附件…";
    if (exportsList) exportsList.textContent = "正在读取写作导出…";
    var results = await Promise.allSettled([
      request("GET", "/api/files/list?scope=materials"),
      request("GET", "/api/files/list?scope=writing"),
      request("GET", "/api/files/list?scope=deliverables"),
      request("GET", "/api/files/list?scope=artifacts"),
      request("GET", "/api/files/list?scope=exports")
    ]);
    var materialItems = [];
    var writingItems = [];
    var deliverableItems = [];
    var artifactItems = [];
    var exportItems = [];
    if (results[0].status === "fulfilled") {
      materialItems = Array.isArray(results[0].value.items) ? results[0].value.items : [];
    } else if (results[0].reason && results[0].reason.status !== 401) {
      showToast("素材列表加载失败：" + results[0].reason.message, "error");
    }
    if (results[1].status === "fulfilled") {
      writingItems = Array.isArray(results[1].value.items) ? results[1].value.items : [];
    } else if (results[1].reason && results[1].reason.status !== 401) {
      showToast("写作目录加载失败：" + results[1].reason.message, "error");
    }
    if (results[2].status === "fulfilled") {
      deliverableItems = Array.isArray(results[2].value.items) ? results[2].value.items : [];
    } else if (results[2].reason && results[2].reason.status !== 401) {
      showToast("交付物加载失败：" + results[2].reason.message, "error");
    }
    if (results[3].status === "fulfilled") {
      artifactItems = Array.isArray(results[3].value.items) ? results[3].value.items : [];
    } else if (results[3].reason && results[3].reason.status !== 401) {
      showToast("成果附件加载失败：" + results[3].reason.message, "error");
    }
    if (results[4].status === "fulfilled") {
      exportItems = Array.isArray(results[4].value.items) ? results[4].value.items : [];
    } else if (results[4].reason && results[4].reason.status !== 401) {
      showToast("写作导出加载失败：" + results[4].reason.message, "error");
    }
    state.fileCache = {
      deliverables: deliverableItems,
      artifacts: artifactItems,
      exports: exportItems,
      materials: materialItems,
      writing: writingItems
    };
    applyFileFilter();
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || "");
        var comma = text.indexOf(",");
        resolve(comma >= 0 ? text.slice(comma + 1) : "");
      };
      reader.onerror = function () { reject(reader.error || new Error("读取文件失败")); };
      reader.readAsDataURL(file);
    });
  }

  async function uploadSelectedFiles() {
    var input = $("files-input");
    var files = input && input.files ? Array.from(input.files) : [];
    if (!files.length) {
      showToast("请先选择文件", "error");
      return;
    }
    var button = $("files-upload-button");
    var uploaded = false;
    if (button) button.disabled = true;
    try {
      for (var index = 0; index < files.length; index += 1) {
        var file = files[index];
        try {
          var contentB64 = await fileToBase64(file);
          var data = await request("POST", "/api/files/upload", {
            filename: file.name,
            content_b64: contentB64
          });
          showToast("已上传：" + (data.rel_path || file.name));
          uploaded = true;
        } catch (error) {
          showToast("上传失败 " + file.name + "：" + error.message, "error");
        }
      }
    } finally {
      if (button) button.disabled = false;
      if (input) input.value = "";
    }
    if (uploaded) await loadFilesOverview(true);
  }

  function showKnowledgeNote(note) {
    var root = $("kb-detail");
    if (!root) return;
    state.activeDetail = { kind: "kb", id: note.rel_path || note.path };
    root.textContent = "";
    var card = el("div", "detail-card");
    card.appendChild(detailBackButton(root));
    var actions = el("div", "detail-actions");
    var editBtn = el("button", "accent", "编辑");
    editBtn.type = "button";
    editBtn.addEventListener("click", function () { enterKbEditMode(note); });
    var downloadBtn = el("button", null, "下载 .md");
    downloadBtn.type = "button";
    downloadBtn.dataset.url = fileDownloadUrl("knowledge", note.rel_path || note.path);
    downloadBtn.addEventListener("click", function () {
      window.location.assign(downloadBtn.dataset.url);
    });
    var deleteBtn = el("button", "danger", "删除");
    deleteBtn.type = "button";
    deleteBtn.addEventListener("click", function () {
      confirmDialog("把笔记「" + (note.title || note.path) + "」移入回收站？", async function () {
        try {
          await request("POST", "/api/knowledge-delete", {
            rel_path: note.rel_path || note.path,
            expected_sha256: note.sha256
          });
          showToast("已移入回收站");
          root.textContent = "";
          state.activeDetail = null;
          state.kbLoaded = false;
          await loadKnowledge();
        } catch (error) { handleWriteError(error); }
      });
    });
    actions.appendChild(editBtn); actions.appendChild(downloadBtn); actions.appendChild(deleteBtn);
    card.appendChild(actions);
    var head = el("div", "worklog-head");
    head.appendChild(el("h2", null, note.title || note.path));
    var metaBits = [];
    var meta = note.meta || {};
    if (meta.tags && meta.tags.length) metaBits.push(meta.tags.join(" / "));
    if (meta.date) metaBits.push(meta.date);
    head.appendChild(el("span", "item-meta", metaBits.join(" · ") || note.path));
    card.appendChild(head);
    var body = el("pre", "worklog-body");
    renderWikilinks(body, note.body || "");
    card.appendChild(body);
    root.appendChild(card);
  }

  function renderWikilinks(container, text) {
    String(text).split(/(\[\[[^\]]+\]\])/g).forEach(function (part) {
      if (!part) return;
      var match = /^\[\[([^\]]+)\]\]$/.exec(part);
      if (!match) {
        container.appendChild(document.createTextNode(part));
        return;
      }
      var inner = match[1];
      var separator = inner.indexOf("|");
      var target = (separator >= 0 ? inner.slice(0, separator) : inner).trim();
      var label = (separator >= 0 ? inner.slice(separator + 1) : target).trim() || target;
      if (!target) {
        container.appendChild(document.createTextNode(part));
        return;
      }
      var link = el("button", "wikilink", label);
      link.type = "button";
      link.dataset.target = target;
      link.addEventListener("click", function () { openWikilink(target); });
      container.appendChild(link);
    });
  }

  function findKnowledgeNote(target) {
    var notes = Array.isArray(state.kbNotes) ? state.kbNotes : [];
    var byPath = notes.find(function (note) {
      return String(note.rel_path || note.path || "") === target;
    });
    if (byPath) return byPath;
    var byTitle = notes.find(function (note) { return String(note.title || "") === target; });
    if (byTitle) return byTitle;
    return notes.find(function (note) { return noteStem(note) === target; });
  }

  function noteStem(note) {
    var relPath = String(note.rel_path || note.path || "");
    var name = relPath.split("/").pop() || "";
    return name.replace(/\.[^./]+$/, "");
  }

  async function openWikilink(target) {
    var note = findKnowledgeNote(target);
    if (!note) {
      showToast("未找到笔记：" + target, "error");
      return;
    }
    try {
      var data = await request("GET", "/api/knowledge/" + encodeURIComponent(note.rel_path || note.path));
      showKnowledgeNote(data.note);
    } catch (error) {
      showToast("读取笔记失败：" + error.message, "error");
    }
  }

  async function searchKnowledge(keyword) {
    try {
      var data = await request("GET", "/api/knowledge?q=" + encodeURIComponent(keyword));
      renderKnowledge(Array.isArray(data.results) ? data.results : []);
    } catch (error) {
      showToast("搜索失败：" + error.message, "error");
    }
  }

  async function loadTaskItems() {
    try {
      var data = await request("GET", "/api/task-items");
      state.taskItems = Array.isArray(data.items) ? data.items : [];
      renderTaskItems();
    } catch (error) {
      // 任务管理只读列表加载失败不阻塞主流程。
    }
  }

  var QUADRANT_LABELS = { Q1: "紧急重要", Q2: "重要", Q3: "紧急", Q4: "其他" };

  var taskQuadrantFilter = "all";

  function renderTaskItems() {
    var root = $("taskitem-list");
    if (!root) return;
    root.textContent = "";
    var filtered = taskQuadrantFilter === "all"
      ? state.taskItems
      : state.taskItems.filter(function (t) { return t.quadrant === taskQuadrantFilter && t.active !== false; });
    if (!filtered.length) {
      root.appendChild(el("div", "side-empty", "暂无任务"));
      return;
    }
    filtered.forEach(function (task) {
      var item = el("button", "side-item");
      item.type = "button";
      item.appendChild(el("span", "item-title", task.title || task.id));
      item.appendChild(el("span", "item-meta", (QUADRANT_LABELS[task.quadrant] || task.quadrant) + " · " + (task.state || "")));
      item.addEventListener("click", async function () {
        try {
          var data = await request("GET", "/api/task-items/" + encodeURIComponent(task.id));
          showTaskItem(data.task);
          item.classList.add("active");
        } catch (error) {
          showToast("读取任务失败：" + error.message, "error");
        }
      });
      root.appendChild(item);
    });
  }

  function showTaskItem(task) {
    var root = $("taskitem-detail");
    if (!root) return;
    state.activeDetail = { kind: "task", id: task.id };
    root.textContent = "";
    var card = el("div", "detail-card");
    card.appendChild(detailBackButton(root));
    var actions = el("div", "detail-actions");
    if (task.active !== false && ["已完成", "已取消", "已搁置"].indexOf(task.state) < 0) {
      var completeBtn = el("button", "accent", "完成任务");
      completeBtn.type = "button";
      completeBtn.addEventListener("click", function () {
        transitionTaskItem(task.id, "已完成", task.sha256);
      });
      actions.appendChild(completeBtn);
    }
    var editBtn = el("button", "accent", "编辑");
    editBtn.type = "button";
    editBtn.addEventListener("click", function () { openTaskEditModal(task); });
    var deleteBtn = el("button", "danger", "删除");
    deleteBtn.type = "button";
    deleteBtn.addEventListener("click", function () { deleteTaskItem(task); });
    actions.appendChild(editBtn); actions.appendChild(deleteBtn);
    card.appendChild(actions);
    card.appendChild(el("h2", null, task.title || task.id));
    card.appendChild(el("div", "d-meta",
      (task.state || "") + " · " + (QUADRANT_LABELS[task.quadrant] || task.quadrant || "待评估") +
      (task.due_date ? " · 截止 " + task.due_date : "") +
      (task.importance ? " · 重要度 " + task.importance : "")));
    var nextStates = TASK_STATES_NEXT[task.state] || [];
    if (nextStates.length) {
      var stateRow = el("div", "state-pills");
      nextStates.forEach(function (next) {
        var pill = el("button", "od-pill", next);
        pill.type = "button";
        pill.addEventListener("click", function () { transitionTaskItem(task.id, next, task.sha256); });
        stateRow.appendChild(pill);
      });
      card.appendChild(stateRow);
    }
    var progressRow = el("div", "progress-row");
    var progressInput = el("input");
    progressInput.placeholder = "追加进展…";
    progressRow.appendChild(progressInput);
    var progressBtn = el("button", null, "追加");
    progressBtn.type = "button";
    progressBtn.addEventListener("click", function () { submitTaskProgress(task.id, progressInput, task.sha256); });
    progressRow.appendChild(progressBtn);
    card.appendChild(progressRow);
    if (task.progress_text) {
      card.appendChild(el("div", "d-meta", "进展"));
      card.appendChild(el("div", "d-body", task.progress_text));
    }
    if (task.history && task.history.length) {
      card.appendChild(el("div", "d-meta", "状态历史"));
      card.appendChild(el("div", "d-body", task.history.join("\n")));
    }
    root.appendChild(card);
  }
  async function loadWorkRecords() {
    try {
      var data = await request("GET", "/api/work-records");
      state.workRecords = Array.isArray(data.records) ? data.records : [];
      renderWorkRecords();
    } catch (error) {
      // 工作记录只读列表加载失败不阻塞主流程。
    }
  }

  function renderWorkRecords() {
    var root = $("worklog-list");
    if (!root) return;
    root.textContent = "";
    var records = state.workRecords.filter(function (r) { return r.id; });
    if (!records.length) {
      root.appendChild(el("div", "side-empty", "暂无工作记录"));
      $("worklog-count").textContent = "0";
      return;
    }
    records.forEach(function (record) {
      var item = el("button", "side-item");
      item.type = "button";
      item.appendChild(el("span", "item-title", record.title || record.id));
      var metaParts = [];
      if (record.record_date) metaParts.push(record.record_date);
      var recordCategory = workRecordCategoryLabel(record.category);
      if (recordCategory) metaParts.push(recordCategory);
      var recordTags = Array.isArray(record.tags) ? record.tags.filter(Boolean) : [];
      if (recordTags.length) metaParts.push(recordTags.slice(0, 2).join(" / "));
      item.appendChild(el("span", "item-meta", metaParts.join(" · ")));
      item.addEventListener("click", async function () {
        try {
          var data = await request("GET", "/api/work-records/" + encodeURIComponent(record.id));
          showWorkRecord(data.record);
        } catch (error) {
          showToast("读取工作记录失败：" + error.message, "error");
        }
      });
      root.appendChild(item);
    });
    $("worklog-count").textContent = String(records.length);
  }

  function showWorkRecord(record) {
    var root = $("worklog-detail");
    if (!root) return;
    state.activeDetail = { kind: "worklog", id: record.id };
    root.textContent = "";
    var card = el("div", "detail-card");
    card.appendChild(detailBackButton(root));
    var actions = el("div", "detail-actions");
    var editBtn = el("button", "accent", "编辑");
    editBtn.type = "button";
    editBtn.addEventListener("click", function () { openNoteEditModal(record); });
    var deleteBtn = el("button", "danger", "删除");
    deleteBtn.type = "button";
    deleteBtn.addEventListener("click", function () { deleteWorkRecord(record); });
    actions.appendChild(editBtn); actions.appendChild(deleteBtn);
    card.appendChild(actions);
    var head = el("div", "worklog-head");
    head.appendChild(el("h2", null, record.title || record.id));
    head.appendChild(el("span", "item-meta", (record.record_date || "") + " · " + (record.ai_analysis_status || "")));
    card.appendChild(head);
    var tags = Array.isArray(record.tags) ? record.tags.filter(Boolean) : [];
    if (tags.length) {
      var tagWrap = el("div", "tag-wrap");
      tags.forEach(function (tag) { tagWrap.appendChild(el("span", "tag-pill", tag)); });
      card.appendChild(tagWrap);
    }
    var body = el("pre", "worklog-body", record.body || "");
    card.appendChild(body);
    root.appendChild(card);
  }

  // ================= 写作（OD-WT-900 移动端） =================

  function relativeIsoTime(iso) {
    var at = Date.parse(String(iso || ""));
    if (!isFinite(at)) return "";
    var seconds = Math.max(0, (Date.now() - at) / 1000);
    if (seconds < 60) return "刚刚";
    if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
    if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
    if (seconds < 86400 * 7) return Math.floor(seconds / 86400) + " 天前";
    var date = new Date(at);
    return (date.getMonth() + 1) + "月" + date.getDate() + "日";
  }

  function writingWordCount(sections) {
    return (sections || []).reduce(function (sum, item) {
      return sum + String(item.content || "").replace(/\s/g, "").length;
    }, 0);
  }

  function writingPreview(sections) {
    var list = sections || [];
    for (var i = 0; i < list.length; i += 1) {
      var flat = String(list[i].content || "").replace(/\s+/g, " ").trim();
      if (flat) return flat.slice(0, 72) + (flat.length > 72 ? "…" : "");
    }
    return "";
  }

  function renderWritingShelf() {
    var root = $("writing-shelf");
    if (!root) return;
    root.textContent = "";
    var items = Array.isArray(state.writingTasks) ? state.writingTasks : [];
    var count = $("writing-count");
    if (count) count.textContent = String(items.length);
    var empty = $("writing-empty");
    if (empty) empty.hidden = items.length > 0 || !state.writingLoaded;
    items.slice(0, 6).forEach(function (task) {
      var card = el("button", "writing-card");
      card.type = "button";
      card.setAttribute("data-writing-id", task.writing_id);
      card.appendChild(el("span", "writing-card-title", task.title || "未命名文稿"));
      card.appendChild(
        el("span", "writing-card-preview", task.preview || "还没有开头，打开写第一句。")
      );
      var meta = [];
      if (task.words) meta.push(task.words + " 字");
      if (task.updated_at) meta.push(relativeIsoTime(task.updated_at));
      if (!task.quick_start) meta.push(task.status || "");
      card.appendChild(el("span", "writing-card-meta", meta.filter(Boolean).join(" · ")));
      card.addEventListener("click", function () { openWriting(task.writing_id); });
      var remove = el("span", "writing-card-remove", "删除");
      remove.setAttribute("role", "button");
      remove.setAttribute("aria-label", "删除 " + (task.title || task.writing_id));
      remove.addEventListener("click", function (event) {
        event.stopPropagation();
        deleteWritingTask(task);
      });
      card.appendChild(remove);
      root.appendChild(card);
    });
  }

  function deleteWritingTask(task) {
    if (!task || !task.writing_id) return;
    confirmDialog("删除《" + (task.title || "未命名文稿") + "》？", function () { void deleteWritingTaskRun(task); });
  }

  async function deleteWritingTaskRun(task) {
    try {
      await request("POST", "/api/writing/tasks/" + encodeURIComponent(task.writing_id) + "/delete", {});
      showToast("已删除，可从写作目录回收站找回");
      if (state.writingDetail && state.writingDetail.task.writing_id === task.writing_id) {
        resetWritingAssistant();
        state.writingDetail = null;
        $("writing-editor").hidden = true;
        $("writing-entry").hidden = false;
        $("writing-back").hidden = true;
      }
      state.writingTasks = state.writingTasks.filter(function (item) { return item.writing_id !== task.writing_id; });
      renderWritingShelf();
      state.writingLoaded = false;
    } catch (error) {
      if (error.status !== 401) showToast("删除失败：" + error.message, "error");
    }
  }

  async function loadWriting(force) {
    if (state.writingLoaded && !force) return;
    try {
      var data = await request("GET", "/api/writing/tasks");
      state.writingTasks = Array.isArray(data.items) ? data.items : [];
      state.writingLoaded = true;
      renderWritingShelf();
    } catch (error) {
      if (error.status !== 401) showToast("读取写作列表失败：" + error.message, "error");
    }
  }

  function writingActiveSection() {
    var detail = state.writingDetail;
    if (!detail) return null;
    var list = detail.sections || [];
    for (var i = 0; i < list.length; i += 1) {
      if (Number(list[i].section_no) === Number(state.writingSectionNo)) return list[i];
    }
    return list[0] || null;
  }

  function writingSetNote(text, kind) {
    var note = $("writing-save-note");
    var stateEl = $("writing-save-state");
    if (note) note.textContent = /未保存|保存中|保存失败|版本冲突/.test(text || "") ? text : "";
    if (stateEl) stateEl.textContent = text || "";
    if (note) note.className = "hint" + (kind ? " " + kind : "");
  }

  function renderWritingEditor() {
    var detail = state.writingDetail;
    if (!detail) return;
    var task = detail.task;
    $("writing-entry").hidden = true;
    $("writing-editor").hidden = false;
    $("writing-back").hidden = false;
    $("writing-view-title").textContent = "写作";
    var titleInput = $("writing-title");
    titleInput.value = task.title || "";
    var archived = task.status === "已归档" || task.status === "已取消";
    titleInput.readOnly = archived;
    var idea = $("writing-idea");
    var requirement = String(task.requirements || "").trim();
    idea.hidden = !requirement;
    idea.textContent = requirement ? "灵感：" + requirement : "";
    var chip = $("writing-mode-chip");
    chip.textContent = state.writingMode === "light" ? "轻写作" : "严肃材料";
    var removeBtn = $("writing-delete-button");
    if (removeBtn) removeBtn.hidden = false;
    var sections = detail.outline && detail.outline.sections ? detail.outline.sections : [];
    var select = $("writing-chapters");
    select.textContent = "";
    sections.forEach(function (section) {
      var option = el("option", null, "第 " + section.no + " 章 · " + section.heading);
      option.value = String(section.no);
      select.appendChild(option);
    });
    select.hidden = state.writingMode === "light" || sections.length <= 1;
    select.value = String(state.writingSectionNo || (sections[0] ? sections[0].no : ""));
    var active = writingActiveSection();
    var body = $("writing-body");
    body.value = active ? String(active.content || "") : "";
    body.readOnly = archived;
    $("writing-words").textContent = writingWordCount(detail.sections) + " 字";
    writingSetNote(
      state.writingConflict
        ? "版本冲突，点此重新载入"
        : state.writingDirty
          ? "未保存"
          : "已保存",
      state.writingConflict ? "error" : ""
    );
  }

  function scheduleWritingSave() {
    state.writingDirty = true;
    if (state.writingSaveTimer) clearTimeout(state.writingSaveTimer);
    writingSetNote("未保存");
    state.writingSaveTimer = setTimeout(function () {
      state.writingSaveTimer = null;
      saveWritingDraft();
    }, 1200);
  }

  async function saveWritingDraft() {
    var detail = state.writingDetail;
    if (!detail || !state.writingDirty || state.writingSaving) return true;
    state.writingSaving = true;
    state.writingDirty = false;
    writingSetNote("保存中…");
    try {
      var receipt = await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(detail.task.writing_id) + "/draft",
        { base_version: detail.base_version, sections: detail.sections }
      );
      detail.base_version = receipt.base_version;
      detail.current_version = receipt.current_version;
      detail.has_conflict = false;
      state.writingConflict = false;
      detail.task.words = writingWordCount(detail.sections);
      detail.task.preview = writingPreview(detail.sections);
      detail.task.updated_at = receipt.updated_at;
      state.writingTasks.forEach(function (item) {
        if (item.writing_id === detail.task.writing_id) {
          item.words = detail.task.words;
          item.preview = detail.task.preview;
          item.updated_at = detail.task.updated_at;
        }
      });
      $("writing-words").textContent = detail.task.words + " 字";
      var at = new Date();
      var pad = function (v) { return String(v).padStart(2, "0"); };
      writingSetNote("已保存 " + pad(at.getHours()) + ":" + pad(at.getMinutes()));
      return true;
    } catch (error) {
      state.writingDirty = true;
      if (error.status === 409) {
        state.writingConflict = true;
        writingSetNote("版本冲突，点此重新载入", "error");
      } else {
        writingSetNote("保存失败：" + error.message, "error");
      }
      return false;
    } finally {
      state.writingSaving = false;
    }
  }

  function flushWritingSave() {
    if (state.writingSaveTimer) {
      clearTimeout(state.writingSaveTimer);
      state.writingSaveTimer = null;
    }
    return saveWritingDraft();
  }

  async function openWriting(writingId) {
    await flushWritingSave();
    try {
      var detail = await request(
        "GET",
        "/api/writing/tasks/" + encodeURIComponent(writingId)
      );
      if (state.writingAssistant.writingId && state.writingAssistant.writingId !== writingId) {
        resetWritingAssistant();
      }
      if (state.writingSourcesFor && state.writingSourcesFor !== writingId) {
        state.writingSources = [];
        state.writingSourcesFor = null;
        closeWritingSources();
      }
      state.writingDetail = detail;
      state.writingSectionNo = detail.sections && detail.sections[0] ? detail.sections[0].section_no : 1;
      state.writingMode = detail.task.quick_start ? "light" : "formal";
      state.writingDirty = false;
      state.writingConflict = Boolean(detail.has_conflict);
      renderWritingEditor();
      if (!state.writingAssistant.busy) void loadWritingAssistantHistory();
      void loadWritingSources(true);
    } catch (error) {
      if (error.status !== 401) showToast("打开稿件失败：" + error.message, "error");
    }
  }

  async function showWritingEntry() {
    await flushWritingSave();
    resetWritingAssistant();
    resetWritingSources();
    state.writingDetail = null;
    state.writingSectionNo = null;
    state.writingDirty = false;
    state.writingConflict = false;
    $("writing-editor").hidden = true;
    $("writing-entry").hidden = false;
    $("writing-back").hidden = true;
    $("writing-view-title").textContent = "写作";
    writingSetNote("");
    await loadWriting(true);
    var seed = $("writing-seed");
    if (seed) seed.focus();
  }

  async function startWriting() {
    var button = $("writing-start");
    var seedInput = $("writing-seed");
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      var detail = await request("POST", "/api/writing/quick-start", {
        seed_text: seedInput ? seedInput.value.trim() : ""
      });
      resetWritingAssistant();
      if (seedInput) seedInput.value = "";
      state.writingDetail = detail;
      state.writingTasks.unshift(detail.task);
      state.writingSectionNo = detail.sections && detail.sections[0] ? detail.sections[0].section_no : 1;
      state.writingMode = "light";
      state.writingDirty = false;
      state.writingConflict = false;
      renderWritingEditor();
      renderWritingShelf();
      var body = $("writing-body");
      if (body) body.focus();
    } catch (error) {
      if (error.status !== 401) showToast("开始写作失败：" + error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  async function saveWritingTitle() {
    var detail = state.writingDetail;
    var input = $("writing-title");
    if (!detail || !input) return;
    var next = input.value.trim();
    if (!next) {
      input.value = detail.task.title || "";
      showToast("标题不能为空", "error");
      return;
    }
    if (next === detail.task.title) return;
    try {
      var updated = await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(detail.task.writing_id) + "/title",
        { title: next }
      );
      state.writingDetail.task = updated.task;
      state.writingTasks.forEach(function (item) {
        if (item.writing_id === updated.task.writing_id) item.title = updated.task.title;
      });
      renderWritingEditor();
    } catch (error) {
      input.value = detail.task.title || "";
      if (error.status !== 401) showToast("标题保存失败：" + error.message, "error");
    }
  }

  function toggleWritingMode() {
    state.writingMode = state.writingMode === "light" ? "formal" : "light";
    renderWritingEditor();
  }

  function gotoWritingChat() {
    var detail = state.writingDetail;
    if (!detail) return;
    var text = (detail.sections || []).map(function (item) { return item.content || ""; }).join("\n\n").trim();
    var prompt = "我在写《" + (detail.task.title || "未命名文稿") + "》。\n\n" +
      (text ? "当前正文：\n" + text.slice(0, 1200) + "\n\n" : "") +
      "请帮我继续写一段，保持简洁、第一人称；先给建议，不要直接改我的文件。";
    switchView("chat");
    var input = $("prompt-input");
    if (input) {
      input.value = prompt;
      input.focus();
    }
  }

  function showWritingExports() {
    switchView("files");
    loadFilesOverview(true);
    state.fileFilter.scope = "exports";
    state.fileFilter.query = "";
    document.querySelectorAll("#files-scope-filter .chip").forEach(function (chip) {
      chip.classList.toggle("active", chip.dataset.scope === "exports");
    });
    var search = $("files-search-input");
    if (search) search.value = "";
    applyFileFilter();
  }

  function openWritingExport() {
    var detail = state.writingDetail;
    if (!detail || !detail.task) { showToast("先打开一篇稿子", "error"); return; }
    closeWritingAssistant();
    closeWritingSources();
    var layer = $("writing-export-layer");
    if (layer) layer.hidden = false;
    var status = $("writing-export-status");
    if (status) { status.textContent = ""; status.className = "hint"; }
    var result = $("writing-export-result");
    if (result) result.hidden = true;
  }

  function closeWritingExport() {
    var layer = $("writing-export-layer");
    if (layer) layer.hidden = true;
  }

  async function exportWritingTask(format) {
    var detail = state.writingDetail;
    if (!detail || !detail.task || state.writingExportBusy) return;
    var label = format === "pdf" ? "PDF" : "Word";
    var status = $("writing-export-status");
    var result = $("writing-export-result");
    var docxButton = $("writing-export-docx");
    var pdfButton = $("writing-export-pdf");
    state.writingExportBusy = true;
    if (docxButton) docxButton.disabled = true;
    if (pdfButton) pdfButton.disabled = true;
    if (result) result.hidden = true;
    if (status) { status.textContent = "正在生成 " + label + "…"; status.className = "hint"; }
    try {
      var data = await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(detail.task.writing_id) + "/export",
        { format: format }
      );
      var name = $("writing-export-name");
      var link = $("writing-export-download");
      if (name) name.textContent = data.file_name || (label + " 文件");
      if (link) {
        link.href = data.download_url || "#";
        link.setAttribute("download", data.file_name || "");
      }
      if (result) result.hidden = false;
      if (status) {
        status.textContent = "已生成 " + (data.file_name || label) + (data.simplified ? "（简化版）" : "");
        status.className = "hint";
      }
      state.filesLoaded = false;
      showToast("已生成 " + (data.file_name || label));
    } catch (error) {
      if (status) { status.textContent = "导出失败：" + error.message; status.className = "hint error"; }
    } finally {
      state.writingExportBusy = false;
      if (docxButton) docxButton.disabled = false;
      if (pdfButton) pdfButton.disabled = false;
    }
  }

  async function pickWorkRecordForWriting() {
    if (!state.workRecords.length) await loadWorkRecords();
    var records = (state.workRecords || []).filter(function (item) { return item && item.id; }).slice(0, 12);
    if (!records.length) {
      showToast("还没有可带入的随记。", "error");
      return;
    }
    openModal(function (modal) {
      modal.appendChild(el("h3", null, "从随记带入"));
      var list = el("div", "writing-pick-list");
      records.forEach(function (record) {
        var row = el("button", "writing-pick-item");
        row.type = "button";
        row.appendChild(el("span", "writing-pick-title", record.title || record.id));
        row.appendChild(el("span", "writing-pick-meta", record.record_date || ""));
        row.addEventListener("click", async function () {
          try {
            var data = await request("GET", "/api/work-records/" + encodeURIComponent(record.id));
            var body = String((data.record && data.record.body) || "").trim();
            if (!body) throw new Error("这条随记没有正文");
            var seed = $("writing-seed");
            if (seed) {
              seed.value = body.slice(0, 20000);
              seed.focus();
            }
            closeModal();
            showToast("已带入随记，点「开始」继续。");
          } catch (error) {
            showToast("带入随记失败：" + error.message, "error");
          }
        });
        list.appendChild(row);
      });
      modal.appendChild(list);
    });
  }

  function writingAssistantCaptureSelection() {
    var body = $("writing-body");
    if (!body) return null;
    var start = body.selectionStart;
    var end = body.selectionEnd;
    if (typeof start !== "number" || typeof end !== "number" || end <= start) return null;
    var text = body.value.slice(start, end);
    if (!text.trim()) return null;
    return { start: start, end: end, text: text };
  }

  function writingCategoryKey() {
    var hit = (state.categories || []).find(function (item) {
      return item && (item.key === "writing" || item.label === "文案写作");
    });
    return hit ? hit.key : "plain";
  }

  async function loadWritingAssistantHistory() {
    var detail = state.writingDetail;
    var assistant = state.writingAssistant;
    if (!detail || assistant.busy) return;
    var writingId = detail.task.writing_id;
    var beforeCount = assistant.messages.length;
    try {
      var data = await request(
        "GET",
        "/api/writing/tasks/" + encodeURIComponent(writingId) + "/assistant"
      );
      if (!state.writingDetail || state.writingDetail.task.writing_id !== writingId) return;
      if (assistant.busy || assistant.messages.length !== beforeCount) return;
      assistant.messages = (Array.isArray(data.messages) ? data.messages : []).map(function (item) {
        return { role: item.role === "user" ? "user" : "assistant", text: String(item.text || "") };
      });
      assistant.writingId = writingId;
      if (assistant.open) renderWritingAssistant();
    } catch (error) {
      if (error.status !== 401 && error.status !== 404) {
        // 历史读取失败不阻塞继续写作。
        console.warn("读取写作搭档历史失败", error.message);
      }
    }
  }

  async function appendWritingAssistantHistory(role, text, model) {
    var detail = state.writingDetail;
    if (!detail || !text.trim()) return false;
    try {
      await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(detail.task.writing_id) + "/assistant",
        { role: role, text: text, model: model || null }
      );
      return true;
    } catch (error) {
      if (error.status !== 401) showToast("搭档历史保存失败：" + error.message, "error");
      return false;
    }
  }

  function resetWritingAssistant() {
    var assistant = state.writingAssistant;
    if (assistant.taskId) {
      request("POST", "/api/tasks/" + encodeURIComponent(assistant.taskId) + "/cancel", { timeout_seconds: 5 }).catch(function () {});
      delete state.cursors[assistant.taskId];
      saveCursors();
    }
    assistant.open = false;
    assistant.busy = false;
    assistant.taskId = null;
    assistant.sessionId = null;
    assistant.messages = [];
    assistant.error = null;
    assistant.selection = null;
    assistant.stopping = false;
    assistant.writingId = null;
    var layer = $("writing-assistant");
    if (layer) layer.hidden = true;
  }

  function openWritingAssistant(prefill) {
    if (!state.writingDetail) return;
    var assistant = state.writingAssistant;
    assistant.selection = writingAssistantCaptureSelection();
    if (assistant.selection) {
      assistant.selection = { start: assistant.selection.start, end: assistant.selection.end, text: assistant.selection.text };
    }
    assistant.open = true;
    var modelSelect = $("writing-model-select");
    if (modelSelect && !modelSelect.value) {
      var chatMobile = $("model-select-mobile");
      var chatDesktop = $("model-select");
      var inherited = (chatMobile && chatMobile.value) || (chatDesktop && chatDesktop.value) || "";
      if (inherited) modelSelect.value = inherited;
    }
    populateWritingEfforts();
    if (typeof prefill === "string" && prefill.trim()) {
      assistant.input = prefill;
    }
    if (!assistant.busy) void loadWritingAssistantHistory();
    renderWritingAssistant();
    var input = $("writing-assistant-input");
    if (input) setTimeout(function () { input.focus(); }, 40);
  }

  function closeWritingAssistant() {
    state.writingAssistant.open = false;
    renderWritingAssistant();
  }

  function scheduleRenderWritingAssistant() {
    var assistant = state.writingAssistant;
    if (assistant.raf) return;
    assistant.raf = (window.requestAnimationFrame || function (fn) { return setTimeout(fn, 40); })(function () {
      assistant.raf = null;
      if (assistant.open) renderWritingAssistant();
    });
  }

  function renderWritingAssistant() {
    var assistant = state.writingAssistant;
    var layer = $("writing-assistant");
    if (!layer) return;
    layer.hidden = !assistant.open;
    if (!assistant.open) return;
    var context = $("writing-assistant-context");
    var detail = state.writingDetail;
    if (context) {
      var section = writingActiveSection();
      var bits = [];
      if (detail && detail.task) bits.push(detail.task.title || "未命名文稿");
      if (section) bits.push("第 " + state.writingSectionNo + " 章");
      bits.push(assistant.selection ? "选中 " + assistant.selection.text.replace(/\s/g, "").length + " 字，可替换" : "整章上下文");
      context.textContent = bits.join(" · ");
    }
    var root = $("writing-assistant-messages");
    if (root) {
      root.textContent = "";
      if (!assistant.messages.length) {
        root.appendChild(el("p", "wa-empty", "说说你想写什么，或者让我续写、润色、改写。我会读当前这一章，不会直接改文件。"));
      }
      assistant.messages.forEach(function (message, index) {
        var article = el("article", "wa-msg is-" + (message.role === "user" ? "user" : "assistant"));
        article.appendChild(el("span", "wa-msg-role", message.role === "user" ? "你" : "搭档"));
        article.appendChild(el("p", "wa-msg-text", message.text || (assistant.busy && index === assistant.messages.length - 1 ? "正在写…" : "")));
        if (message.role === "assistant" && message.text && !assistant.busy) {
          var actions = el("div", "wa-actions");
          var insert = el("button", "quiet", "插入正文");
          insert.type = "button";
          insert.addEventListener("click", function () { writingAssistantInsert(index, false); });
          actions.appendChild(insert);
          if (assistant.selection) {
            var replace = el("button", "quiet", "替换选中");
            replace.type = "button";
            replace.addEventListener("click", function () { writingAssistantInsert(index, true); });
            actions.appendChild(replace);
          }
          var copy = el("button", "quiet", "复制");
          copy.type = "button";
          copy.addEventListener("click", function () { writingAssistantCopy(message.text); });
          actions.appendChild(copy);
          article.appendChild(actions);
        }
        root.appendChild(article);
      });
      root.scrollTop = root.scrollHeight;
    }
    var quick = $("writing-assistant-quick");
    if (quick) quick.hidden = assistant.busy;
    var status = $("writing-assistant-status");
    if (status) {
      status.textContent = assistant.busy
        ? (assistant.stopping ? "正在停止…" : "正在写…")
        : (assistant.error || "");
      status.className = "hint" + (assistant.error ? " error" : "");
    }
    var send = $("writing-assistant-send");
    var input = $("writing-assistant-input");
    if (send) send.disabled = assistant.busy || !(input && input.value.trim());
    var stop = $("writing-assistant-stop");
    if (stop) stop.hidden = !assistant.busy;
  }

  function writingAssistantCopy(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast("已复制");
      }).catch(function () {
        showToast("复制失败，请长按选择文本", "error");
      });
    } else {
      showToast("当前浏览器不支持一键复制，请长按选择文本", "error");
    }
  }

  function writingAssistantPrompt(userText) {
    var detail = state.writingDetail;
    var section = writingActiveSection();
    var selection = state.writingAssistant.selection;
    var body = section ? String(section.content || "").trim() : "";
    var chunks = [
      "你是中文写作搭档，正在和作者一起写一篇稿子。",
      "标题：" + ((detail && detail.task && detail.task.title) || "未命名文稿"),
      "体裁：" + ((detail && detail.task && detail.task.document_type) || "随笔"),
      "当前章节：" + (section ? "第 " + state.writingSectionNo + " 章 · " + section.heading : "未选章节")
    ];
    if (detail && detail.task && detail.task.requirements) {
      chunks.push("作者最初的想法：" + String(detail.task.requirements).slice(0, 600));
    }
    chunks.push("当前正文：\n" + (body ? body.slice(0, 12000) : "（还没有正文）"));
    if (selection) {
      chunks.push("作者选中的片段（只改这一段，保持其余不动）：\n" + selection.text.slice(0, 4000));
    }
    chunks.push("作者的请求：" + userText);
    chunks.push(
      "输出要求：直接给出可用的中文正文或具体改法，不要解释你的思考过程；保持作者原有语气；优先使用下方「本稿已选来源正文」，不确定的事实要标明，不要编造。"
    );
    return chunks.join("\n\n");
  }

  function writingSourceLabel(type) {
    if (type === "knowledge") return "知识库";
    if (type === "work_record") return "随记";
    if (type === "task") return "任务";
    if (type === "project") return "项目";
    return "用户";
  }

  function writingSourceChannelLabel(channel) {
    if (channel === "knowledge") return "知识库";
    if (channel === "work") return "随记";
    if (channel === "task") return "任务";
    return "全网";
  }

  function writingSourcesContext() {
    var sources = state.writingSources || [];
    if (!sources.length) return "";
    var limit = 60000;
    var perSource = 12000;
    var used = 0;
    var blocks = [];
    var truncated = false;
    sources.forEach(function (source, index) {
      var body = String(source.content || "").trim();
      if (!body) return;
      var block = "### [S" + (index + 1) + "] " + (source.title || "未命名来源") +
        "（" + writingSourceLabel(source.source_type) + " · " + (source.source_location || "来源未知") + "）\n" +
        body.slice(0, perSource);
      if (used + block.length > limit) {
        truncated = true;
        return;
      }
      blocks.push(block);
      used += block.length;
    });
    if (!blocks.length) return "";
    return "【本稿已选来源正文】\n" + blocks.join("\n\n") +
      (truncated ? "\n\n（来源较多，已按移动端上下文预算截断。）" : "");
  }

  function renderWritingSources() {
    var list = $("writing-sources-list");
    var count = $("writing-sources-count");
    var summary = $("writing-sources-summary");
    var write = $("writing-sources-write");
    var sources = state.writingSources || [];
    if (count) count.textContent = String(sources.length);
    if (summary) summary.textContent = sources.length ? sources.length + " 份" : "还没有来源";
    if (write) write.disabled = state.writingSourcesBusy || sources.length === 0;
    if (!list) return;
    list.textContent = "";
    if (!sources.length) {
      list.appendChild(el("p", "wsrc-empty", "从搜索、上传或粘贴加入来源；AI 搭档会读到这些正文。"));
      return;
    }
    sources.forEach(function (source) {
      var item = el("div", "wsrc-item");
      var main = el("div", "wsrc-item-main");
      main.appendChild(el("span", "wsrc-item-title", source.title || "未命名来源"));
      main.appendChild(el("span", "wsrc-item-meta",
        writingSourceLabel(source.source_type) + " · " + (source.source_location || source.source_id || "来源未知")));
      if (source.excerpt) main.appendChild(el("span", "wsrc-item-excerpt", source.excerpt));
      item.appendChild(main);
      var remove = el("button", "quiet wsrc-remove", "移除");
      remove.type = "button";
      remove.addEventListener("click", function () { removeWritingSource(source.material_id); });
      item.appendChild(remove);
      list.appendChild(item);
    });
  }

  async function loadWritingSources(force) {
    var detail = state.writingDetail;
    if (!detail || !detail.task) return;
    var writingId = detail.task.writing_id;
    if (!force && state.writingSourcesFor === writingId) {
      renderWritingSources();
      return;
    }
    state.writingSourcesBusy = true;
    renderWritingSources();
    try {
      var data = await request("GET", "/api/writing/tasks/" + encodeURIComponent(writingId) + "/sources");
      if (state.writingDetail && state.writingDetail.task.writing_id === writingId) {
        state.writingSources = Array.isArray(data.sources) ? data.sources : [];
        state.writingSourcesFor = writingId;
      }
    } catch (error) {
      if (error.status !== 401) showToast("读取来源失败：" + error.message, "error");
    } finally {
      state.writingSourcesBusy = false;
      renderWritingSources();
    }
  }

  function resetWritingSources() {
    state.writingSources = [];
    state.writingSourcesFor = null;
    state.writingSourceResults = [];
    state.writingSourceSearchOpen = false;
    closeWritingSources();
    renderWritingSources();
    renderWritingSourceResults();
  }

  function openWritingSources() {
    closeWritingAssistant();
    var layer = $("writing-sources");
    if (layer) layer.hidden = false;
    renderWritingSources();
    void loadWritingSources(true);
  }

  function closeWritingSources() {
    var layer = $("writing-sources");
    if (layer) layer.hidden = true;
  }

  async function addWritingSources(items) {
    var detail = state.writingDetail;
    if (!detail || !detail.task || !items.length) return false;
    var writingId = detail.task.writing_id;
    state.writingSourcesBusy = true;
    renderWritingSources();
    try {
      var data = await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(writingId) + "/sources",
        items.length === 1 ? items[0] : { sources: items }
      );
      state.writingSources = Array.isArray(data.sources) ? data.sources : [];
      state.writingSourcesFor = writingId;
      var added = Array.isArray(data.added) ? data.added.length : items.length;
      var skipped = Array.isArray(data.skipped) ? data.skipped.length : 0;
      var failed = Array.isArray(data.failed) ? data.failed.length : 0;
      var note = "已加入 " + added + " 份来源";
      if (skipped) note += "，跳过 " + skipped + " 份重复";
      if (failed) note += "，" + failed + " 份失败";
      showToast(note, failed ? "error" : undefined);
      return added > 0;
    } catch (error) {
      showToast("加入来源失败：" + error.message, "error");
      return false;
    } finally {
      state.writingSourcesBusy = false;
      renderWritingSources();
    }
  }

  async function removeWritingSource(materialId) {
    var detail = state.writingDetail;
    if (!detail || !detail.task || !materialId) return;
    try {
      var data = await request(
        "POST",
        "/api/writing/tasks/" + encodeURIComponent(detail.task.writing_id) + "/sources/remove",
        { material_id: materialId }
      );
      state.writingSources = Array.isArray(data.sources) ? data.sources : [];
      renderWritingSources();
      showToast("已移除来源");
    } catch (error) {
      showToast("移除来源失败：" + error.message, "error");
    }
  }

  function renderWritingSourceResults() {
    var root = $("writing-sources-results");
    var adopt = $("writing-sources-adopt");
    var results = state.writingSourceResults || [];
    var selected = results.filter(function (item) { return item.selected; }).length;
    if (adopt) {
      adopt.disabled = selected === 0;
      adopt.textContent = selected ? "加入所选 " + selected + " 份来源" : "加入所选来源";
    }
    if (!root) return;
    root.textContent = "";
    results.forEach(function (result) {
      var row = el("label", "wsrc-result");
      var box = document.createElement("input");
      box.type = "checkbox";
      box.checked = Boolean(result.selected);
      box.addEventListener("change", function () {
        result.selected = box.checked;
        renderWritingSourceResults();
      });
      row.appendChild(box);
      var main = el("span", "wsrc-result-main");
      main.appendChild(el("span", "wsrc-result-title", result.title || "未命名来源"));
      main.appendChild(el("span", "wsrc-result-meta", writingSourceChannelLabel(result.channel)));
      if (result.excerpt) main.appendChild(el("span", "wsrc-result-meta", result.excerpt));
      row.appendChild(main);
      root.appendChild(row);
    });
    if (!results.length) root.appendChild(el("div", "hint", "还没有搜索结果。"));
  }

  async function searchWritingSourceCandidates() {
    var queryInput = $("writing-sources-query");
    var query = queryInput ? queryInput.value.trim() : "";
    if (!query) { showToast("先输入检索词", "error"); return; }
    var channels = [];
    document.querySelectorAll("[data-wsrc-channel]").forEach(function (box) {
      if (box.checked) channels.push(box.dataset.wsrcChannel);
    });
    if (!channels.length) { showToast("至少选择一个检索渠道", "error"); return; }
    var status = $("writing-sources-search-status");
    if (status) status.textContent = "正在检索…";
    var results = [];
    var failures = [];
    if (channels.indexOf("web") >= 0) {
      try {
        var web = await request("POST", "/api/writing/search", { query: query.slice(0, 200), max_results: 8 });
        (web.items || []).forEach(function (item) {
          results.push({
            selected: false,
            channel: "web",
            title: item.title || item.url || "网页来源",
            excerpt: item.snippet || "",
            content: [item.title || "", item.snippet || "", item.url || ""].filter(Boolean).join("\n"),
            source_type: "user",
            source_id: item.url || "web",
            source_location: item.url || "全网搜索"
          });
        });
      } catch (error) { failures.push("全网：" + error.message); }
    }
    if (channels.indexOf("knowledge") >= 0) {
      try {
        var kb = await request("GET", "/api/knowledge?q=" + encodeURIComponent(query.slice(0, 80)));
        (kb.results || []).forEach(function (item) {
          results.push({
            selected: false,
            channel: "knowledge",
            rel_path: item.rel_path || item.path || "",
            title: item.title || item.rel_path || "知识库条目",
            excerpt: item.excerpt || "",
            content: item.excerpt || "",
            source_type: "knowledge",
            source_id: item.rel_path || item.path || "knowledge",
            source_location: item.rel_path || item.path || "知识库"
          });
        });
      } catch (error) { failures.push("知识库：" + error.message); }
    }
    if (channels.indexOf("work") >= 0) {
      try {
        if (!state.workRecords.length) await loadWorkRecords();
        var needle = query.slice(0, 24);
        (state.workRecords || []).filter(function (record) {
          var text = String((record.title || "") + " " + (record.body || ""));
          return record && record.id && text.indexOf(needle) >= 0;
        }).slice(0, 6).forEach(function (record) {
          var content = String(record.body || record.title || "").trim();
          results.push({
            selected: false,
            channel: "work",
            title: record.title || record.id,
            excerpt: content.slice(0, 180),
            content: content,
            source_type: "work_record",
            source_id: record.id,
            source_location: record.record_date ? "随记 " + record.record_date : "随记"
          });
        });
      } catch (error) { failures.push("随记：" + error.message); }
    }
    if (channels.indexOf("task") >= 0) {
      try {
        if (!state.taskItems.length) await loadTaskItems();
        var taskNeedle = query.slice(0, 24);
        (state.taskItems || []).filter(function (task) {
          return task && task.id && String(task.title || "").indexOf(taskNeedle) >= 0;
        }).slice(0, 6).forEach(function (task) {
          var content = [task.title || "", task.state ? "状态：" + task.state : "", task.due_date ? "截止：" + task.due_date : ""].filter(Boolean).join("\n");
          results.push({
            selected: false,
            channel: "task",
            title: task.title || task.id,
            excerpt: content.slice(0, 180),
            content: content,
            source_type: "task",
            source_id: task.id,
            source_location: "工作任务"
          });
        });
      } catch (error) { failures.push("任务：" + error.message); }
    }
    state.writingSourceResults = results;
    renderWritingSourceResults();
    if (status) {
      status.textContent = results.length
        ? "找到 " + results.length + " 条" + (failures.length ? "；部分渠道失败：" + failures.join("；") : "")
        : "没有找到结果" + (failures.length ? "；" + failures.join("；") : "");
    }
  }

  async function adoptSelectedWritingSources() {
    var selected = (state.writingSourceResults || []).filter(function (item) { return item.selected; });
    if (!selected.length) { showToast("先勾选要加入的来源", "error"); return; }
    var payloads = [];
    for (var index = 0; index < selected.length; index += 1) {
      var item = selected[index];
      var content = String(item.content || item.excerpt || "").trim();
      if (item.channel === "knowledge" && item.rel_path) {
        try {
          var data = await request("GET", "/api/knowledge/" + encodeURIComponent(item.rel_path));
          var note = data && data.note ? data.note : null;
          if (note && note.body) content = String(note.body);
        } catch (error) {
          // 单条正文抓取失败时保留搜索摘要。
        }
      }
      if (!content) continue;
      payloads.push({
        title: item.title || "未命名来源",
        content: content.slice(0, 200000),
        source_type: item.source_type || "user",
        source_id: item.source_id || "user",
        source_location: item.source_location || "",
        source_quote: content.slice(0, 2000),
        tags: ["移动端来源"]
      });
    }
    if (!payloads.length) { showToast("所选来源没有正文", "error"); return; }
    var ok = await addWritingSources(payloads);
    if (ok) {
      state.writingSourceResults = [];
      renderWritingSourceResults();
    }
  }

  function readTextFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(reader.error || new Error("读取文件失败")); };
      reader.readAsText(file);
    });
  }

  async function uploadWritingSourceFiles(files) {
    if (!files || !files.length) return;
    var allowed = /^(md|markdown|txt|csv|json|html|htm)$/i;
    var payloads = [];
    for (var index = 0; index < files.length; index += 1) {
      var file = files[index];
      var ext = (file.name.split(".").pop() || "").toLowerCase();
      if (!allowed.test(ext)) {
        showToast("跳过不支持的文件：" + file.name, "error");
        continue;
      }
      try {
        var text = await readTextFile(file);
        if (!text.trim()) continue;
        payloads.push({
          title: file.name,
          content: text.slice(0, 200000),
          source_type: "user",
          source_id: "upload:" + file.name,
          source_location: "本地上传 · " + file.name,
          source_quote: text.slice(0, 2000),
          tags: ["本地上传"]
        });
      } catch (error) {
        showToast("读取失败 " + file.name + "：" + error.message, "error");
      }
    }
    if (payloads.length) await addWritingSources(payloads);
  }

  async function addPastedWritingSource() {
    var titleInput = $("writing-sources-paste-title");
    var bodyInput = $("writing-sources-paste-body");
    var content = bodyInput ? bodyInput.value.trim() : "";
    if (!content) { showToast("先粘贴正文", "error"); return; }
    var title = titleInput && titleInput.value.trim() ? titleInput.value.trim() : content.slice(0, 30);
    var ok = await addWritingSources([{
      title: title,
      content: content.slice(0, 200000),
      source_type: "user",
      source_id: "paste:" + Date.now(),
      source_location: "用户粘贴",
      source_quote: content.slice(0, 2000),
      tags: ["手工来源"]
    }]);
    if (ok) {
      if (bodyInput) bodyInput.value = "";
      if (titleInput) titleInput.value = "";
      var paste = $("writing-sources-paste");
      if (paste) paste.hidden = true;
    }
  }

  async function startWritingFromSources() {
    if (!(state.writingSources || []).length) { showToast("先加入来源", "error"); return; }
    closeWritingSources();
    openWritingAssistant("");
    await sendWritingAssistant("请先通读本稿已选来源，提炼可用的信息和结构，然后直接开始写正文。只使用来源中出现的事实和数字，不要编造。");
  }

  async function searchWritingMaterials() {
    var detail = state.writingDetail;
    var section = writingActiveSection();
    var selection = state.writingAssistant.selection;
    var query = (selection && selection.text) ||
      (detail && detail.task && detail.task.title) ||
      (section && String(section.content || "").slice(0, 80)) || "";
    query = query.replace(/\s+/g, " ").trim();
    if (!query) return "【检索结果】没有可用检索词；请直接说明无法检索，不要编造来源。";
    var lines = ["【知识库检索】"];
    try {
      var knowledge = await request("GET", "/api/knowledge?q=" + encodeURIComponent(query.slice(0, 60)));
      var knowledgeResults = Array.isArray(knowledge.results) ? knowledge.results : [];
      if (!knowledgeResults.length) lines.push("- 没有找到相关知识库条目。");
      knowledgeResults.slice(0, 5).forEach(function (item) {
        lines.push("- 知识《" + (item.title || item.rel_path || "未命名") + "》：" + (item.excerpt || "") + (item.rel_path ? "（" + item.rel_path + "）" : ""));
      });
    } catch (error) {
      lines.push("- 知识库检索失败：" + error.message);
    }
    lines.push("", "【互联网检索】");
    try {
      var web = await request("POST", "/api/writing/search", {
        query: query.slice(0, 200),
        max_results: 6
      });
      var webItems = Array.isArray(web.items) ? web.items : [];
      webItems.forEach(function (item) {
        lines.push(
          "- 网页《" + (item.title || "未命名") + "》：" + (item.snippet || "") +
          (item.url ? "（" + item.url + "）" : "") +
          (item.date ? " · " + item.date : "")
        );
      });
      if (!webItems.length) lines.push("- 联网检索没有返回结果" + (web.note ? "：" + web.note : "。"));
    } catch (error) {
      lines.push("- 互联网检索失败：" + error.message);
    }
    lines.push("", "【工作记录】（补充）");
    try {
      if (!state.workRecords.length) await loadWorkRecords();
      var needle = query.slice(0, 12);
      var records = (state.workRecords || []).filter(function (record) {
        var text = String((record.title || "") + " " + (record.body || ""));
        return record && record.id && text.indexOf(needle) >= 0;
      }).slice(0, 4);
      records.forEach(function (record) {
        lines.push("- 工作记录《" + (record.title || record.id) + "》：" + String(record.body || "").replace(/\s+/g, " ").slice(0, 140));
      });
      if (!records.length) lines.push("- 没有匹配到工作记录。");
    } catch (error) {
      lines.push("- 工作记录检索不可用：" + error.message);
    }
    return "【真实检索结果：已按知识库→互联网顺序检索，只能引用这些，不要补充不存在的来源】\n" + lines.join("\n");
  }

  async function runWritingQuickAction(button) {
    var text = button.dataset.waQuick || "";
    openWritingAssistant(text);
    if (button.dataset.waAction === "search") {
      showToast("正在检索知识库与工作记录…");
      var extra = await searchWritingMaterials();
      await sendWritingAssistant(text, extra);
      return;
    }
    await sendWritingAssistant(text);
  }

  async function sendWritingAssistant(textOverride, extraContext) {
    var assistant = state.writingAssistant;
    if (!state.writingDetail || assistant.busy) return;
    var input = $("writing-assistant-input");
    var text = String(textOverride !== undefined ? textOverride : (input ? input.value : "")).trim();
    if (!text) return;
    var workspace = getSelectedWorkspace();
    if (!workspace) {
      showToast("还没有可用工作区，先在顶部选择工作区", "error");
      return;
    }
    if (input) input.value = "";
    assistant.messages.push({ role: "user", text: text });
    assistant.messages.push({ role: "assistant", text: "" });
    assistant.busy = true;
    assistant.stopping = false;
    assistant.error = null;
    assistant.taskId = null;
    assistant.writingId = state.writingDetail.task.writing_id;
    renderWritingAssistant();
    var sourcesContext = writingSourcesContext();
    var prompt = writingAssistantPrompt(text) +
      (sourcesContext ? "\n\n" + sourcesContext : "") +
      (extraContext ? "\n\n" + extraContext : "");
    var writingModelSelect = $("writing-model-select");
    var writingEffortSelect = $("writing-effort-select");
    var chatMobile = $("model-select-mobile");
    var chatDesktop = $("model-select");
    var modelId = (writingModelSelect && writingModelSelect.value) ||
      (chatMobile && chatMobile.value) || (chatDesktop && chatDesktop.value) || "";
    var effortId = (writingEffortSelect && writingEffortSelect.value) ||
      ($("effort-select") && $("effort-select").value) || "";
    var body = {
      workspace_dir: workspace,
      prompt_text: prompt,
      intent: "material_writing",
      category: writingCategoryKey()
    };
    if (modelId) body.model = modelId;
    if (effortId) body.reasoning_effort = effortId;
    if (assistant.sessionId) body.engine_session_id = assistant.sessionId;
    try {
      await appendWritingAssistantHistory("user", text, modelId);
      var receipt = await request("POST", "/api/tasks", body);
      var taskId = receipt && receipt.omni_task_id;
      if (!taskId) throw new Error("宿主没有返回任务编号");
      assistant.taskId = taskId;
      if (receipt.engine_session_id) assistant.sessionId = receipt.engine_session_id;
      // 事件可能比 POST 回执更早到达；把已缓存的同任务增量补进当前回复。
      var early = "";
      (state.events || []).forEach(function (event) {
        if (event && event.omni_task_id === taskId && event.type === "text_delta" && event.payload && typeof event.payload.text === "string") {
          early += event.payload.text;
        }
      });
      if (early) {
        var pending = assistant.messages[assistant.messages.length - 1];
        if (pending && pending.role === "assistant") pending.text = early;
        renderWritingAssistant();
      }
      state.cursors[taskId] = 0;
      saveCursors();
      var deadline = Date.now() + 10 * 60 * 1000;
      while (true) {
        await sleepMs(800);
        if (assistant.taskId !== taskId) return;
        var status;
        try {
          status = await request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/status");
        } catch (error) {
          if (error.status === 401) throw error;
          continue;
        }
        if (status && status.status === "succeeded") {
          var result = await request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/result-text");
          var last = assistant.messages[assistant.messages.length - 1];
          if (last && last.role === "assistant" && result && String(result.content || "").trim()) {
            last.text = String(result.content).trim();
          }
          if (last && last.role === "assistant" && last.text.trim()) {
            await appendWritingAssistantHistory("assistant", last.text.trim(), modelId);
          }
          break;
        }
        if (status && TERMINAL.has(status.status)) {
          if (status.status === "cancelled" || status.status === "interrupted") {
            assistant.error = "已中止，保留已输出的内容。";
          } else {
            assistant.error = "生成失败：" + (status.note || status.status);
          }
          break;
        }
        if (Date.now() > deadline) {
          assistant.error = "等待超时，可以停止后重试。";
          break;
        }
      }
    } catch (error) {
      if (error.status !== 401) assistant.error = "生成失败：" + error.message;
    } finally {
      if (assistant.taskId) {
        delete state.cursors[assistant.taskId];
        saveCursors();
      }
      assistant.busy = false;
      assistant.stopping = false;
      assistant.taskId = null;
      renderWritingAssistant();
    }
  }

  async function stopWritingAssistant() {
    var assistant = state.writingAssistant;
    if (!assistant.busy || !assistant.taskId || assistant.stopping) return;
    assistant.stopping = true;
    renderWritingAssistant();
    try {
      await request("POST", "/api/tasks/" + encodeURIComponent(assistant.taskId) + "/cancel", { timeout_seconds: 15 });
    } catch (error) {
      if (error.status !== 401) showToast("停止请求失败：" + error.message, "error");
    }
  }

  function writingAssistantInsert(index, replace) {
    var assistant = state.writingAssistant;
    var message = assistant.messages[index];
    var detail = state.writingDetail;
    var section = writingActiveSection();
    if (!message || !message.text || !detail || !section) return;
    var current = String(section.content || "");
    var text = String(message.text).trim();
    if (!text) return;
    var next;
    if (replace) {
      var selection = assistant.selection;
      if (!selection || current.slice(selection.start, selection.end) !== selection.text) {
        showToast("选区已经变化，请重新选中再试", "error");
        return;
      }
      next = current.slice(0, selection.start) + text + current.slice(selection.end);
      assistant.selection = null;
    } else {
      var head = current.replace(/\s+$/, "");
      next = head ? head + "\n\n" + text : text;
    }
    section.content = next;
    $("writing-body").value = next;
    $("writing-words").textContent = writingWordCount(detail.sections) + " 字";
    scheduleWritingSave();
    showToast(replace ? "已替换选中段" : "已插入正文");
    renderWritingAssistant();
  }

  function updateHeader() {
    var title = $("conversation-title");
    var subtitle = $("conversation-subtitle");
    if (state.currentTask) {
      title.textContent = "任务 " + shortId(state.currentTask);
      var status = state.statuses[state.currentTask];
      subtitle.textContent = status ? (status.status + " · seq " + status.last_event_seq) : "等待状态";
    } else if (state.currentSession) {
      title.textContent = sessionDisplayName(state.currentSession);
      var categoryKey = sessionCategoryKey(state.currentSession);
      var meta = [];
      if (categoryKey !== "plain") {
        var categoryLabel = categoryLabelForKey(categoryKey);
        if (categoryLabel) meta.push(categoryLabel);
      }
      meta.push(state.currentSession.workspace_label || "工作区");
      if (state.currentSession.updated_at) meta.push(formatSessionTime(state.currentSession.updated_at));
      subtitle.textContent = meta.join(" · ");
    } else {
      title.textContent = "新任务";
      subtitle.textContent = "选择会话或直接发送消息";
    }
    syncSessionCategorySelect();
    $("fork-button").disabled = !state.currentSession || !state.statuses[state.currentTask || ""] ||
      state.statuses[state.currentTask || ""].engine_turn_end_seq === null ||
      state.statuses[state.currentTask || ""].engine_turn_end_seq === undefined;
  }

  function workRecordCategoryLabel(category) {
    if (typeof category !== "string" || !category.trim()) return "";
    return categoryLabelForKey(category.trim()) || category.trim();
  }

  function syncSessionCategorySelect() {
    var select = $("session-category-select");
    if (!select) return;
    var visible = !!(state.currentSession && state.categories.length > 1);
    select.hidden = !visible;
    select.disabled = !visible;
    if (!visible) return;
    var currentKey = sessionCategoryKey(state.currentSession);
    var keys = [];
    select.textContent = "";
    state.categories.forEach(function (item) {
      if (!item || !item.key || keys.indexOf(item.key) >= 0) return;
      keys.push(item.key);
      var option = el("option", null, item.label || item.key);
      option.value = item.key;
      select.appendChild(option);
    });
    if (keys.indexOf("plain") < 0) {
      keys.push("plain");
      var plainOption = el("option", null, "未分类");
      plainOption.value = "plain";
      select.appendChild(plainOption);
    }
    select.value = keys.indexOf(currentKey) < 0 ? "plain" : currentKey;
  }

  async function selectTask(id) {
    state.currentTask = id;
    renderTasks();
    updateHeader();
    renderMessages();
    renderStatus();
    renderPending();
    renderEventLog();
    renderResult();
    $("load-result-button").disabled = false;
    await refreshStatus(true);
    var current = state.statuses[id];
    if (current && TERMINAL.has(current.status) && !state.resultTexts[id]) {
      await loadResultText(true);
    }
  }

  async function refreshStatus(silent) {
    var id = state.currentTask;
    if (!id) return;
    try {
      var status = await request("GET", "/api/tasks/" + encodeURIComponent(id) + "/status");
      state.statuses[id] = status;
      renderStatus();
      updateHeader();
      var ref = state.tasks.find(function (task) { return task.omni_task_id === id; });
      if (ref) ref.state = status.status;
      renderTasks();
      await persistAssistantTurn(id);
    } catch (error) {
      if (!silent && error.status !== 401) showToast("读取状态失败：" + error.message, "error");
    }
  }

  function renderStatus() {
    var root = $("task-status");
    root.textContent = "";
    var status = state.statuses[state.currentTask];
    if (!status) {
      root.className = "empty-note";
      root.textContent = state.currentTask ? "等待任务状态" : "尚未选择任务";
      $("cancel-button").disabled = true;
      $("recover-task-button").disabled = true;
      return;
    }
    root.className = "";
    var grid = el("div", "status-grid sunken-well");
    appendStatusRow(grid, "状态", status.status, "status-state " + (status.status || ""));
    appendStatusRow(grid, "事件序号", status.last_event_seq);
    appendStatusRow(grid, "输出字节", status.partial_output_size);
    appendStatusRow(grid, "待审批", status.pending_approvals);
    appendStatusRow(grid, "会话", status.engine_session_id || "—");
    appendStatusRow(grid, "分支切点", status.engine_turn_end_seq === null || status.engine_turn_end_seq === undefined ? "—" : status.engine_turn_end_seq);
    if (status.note) appendStatusRow(grid, "说明", status.note);
    root.appendChild(grid);
    var terminal = TERMINAL.has(status.status);
    $("cancel-button").disabled = terminal;
    $("recover-task-button").disabled = !terminal;
    updateHeader();
  }

  function appendStatusRow(grid, label, value, cls) {
    grid.appendChild(el("span", null, label));
    grid.appendChild(el("span", cls || null, value === undefined || value === null ? "—" : value));
  }

  function renderMessages() {
    var root = $("messages");
    root.textContent = "";
    var id = state.currentTask;
    if (!id) {
      if (state.currentSession) renderSessionMessages(root);
      else root.appendChild(el("div", "empty-note", "从左侧选择会话或新建任务。"));
      return;
    }
    var messages = state.transcripts[id] || [];
    if (!messages.length && state.resultTexts[id]) {
      messages = [{ role: "assistant", text: state.resultTexts[id] }];
    }
    if (!messages.length) {
      root.appendChild(el("div", "empty-note", "尚无本地事件。任务结束后可点击“读取全文”。"));
      return;
    }
    messages.forEach(function (message) {
      var row = el("div", "message " + (message.role || "system"));
      row.appendChild(el("div", "role", message.role === "user" ? "你" : (message.role === "assistant" ? "引擎" : "系统")));
      var body = el("div", "body");
      if (message.role === "assistant") {
        body.classList.add("md-body");
        body.innerHTML = renderMarkdown(message.text || "");
      } else {
        body.textContent = message.text || "";
      }
      row.appendChild(body);
      root.appendChild(row);
    });
    root.scrollTop = root.scrollHeight;
  }

  function renderSessionMessages(root) {
    var session = state.currentSession;
    var sessionId = session.engine_session_id;

    var persistedTurns = state.sessionTurns[sessionId];
    if (Array.isArray(persistedTurns) && persistedTurns.length) {
      renderPersistedSessionTurns(root, persistedTurns);
      return;
    }

    var records = state.sessionTasks[sessionId];
    if (!records) {
      root.appendChild(el("div", "empty-note", "正在读取会话任务…"));
      return;
    }
    if (!records.length) {
      root.appendChild(el("div", "empty-note", "该会话还没有任务记录"));
      return;
    }
    var ordered = records.slice().sort(function (left, right) {
      return Number(right.created_at || 0) - Number(left.created_at || 0);
    });
    ordered.forEach(function (record, index) {
      var block = el("div", "session-task");
      var label = index === 0 ? sessionDisplayName(session) : ("任务 " + shortId(record.omni_task_id));
      var userRow = el("div", "message user");
      userRow.appendChild(el("div", "role", "你"));
      userRow.appendChild(el("div", "body", label));
      block.appendChild(userRow);

      var metaRow = el("div", "session-task-meta");
      metaRow.appendChild(el("span", "state-pill", record.state || "unknown"));
      if (record.created_at) metaRow.appendChild(el("span", "item-meta", formatSessionTime(record.created_at)));
      if (index > 0) {
        var openButton = el("button", "quiet sm", "打开任务");
        openButton.type = "button";
        openButton.addEventListener("click", function () { selectTask(record.omni_task_id); });
        metaRow.appendChild(openButton);
      }
      block.appendChild(metaRow);

      if (index === 0) {
        var text = state.resultTexts[record.omni_task_id];
        if (text) {
          var engineRow = el("div", "message assistant");
          engineRow.appendChild(el("div", "role", "引擎"));
          var body = el("div", "body md-body");
          body.innerHTML = renderMarkdown(text);
          engineRow.appendChild(body);
          block.appendChild(engineRow);
        } else if (text === undefined) {
          ensureSessionResult(record.omni_task_id);
        } else {
          block.appendChild(el("div", "empty-note", "该任务没有可读取的结果全文"));
        }
      }
      root.appendChild(block);
    });
    root.scrollTop = root.scrollHeight;
  }

  function renderPersistedSessionTurns(root, turns) {
    turns.forEach(function (turn) {
      if (!turn || typeof turn.text !== "string" || !turn.text) return;
      var role = turn.role === "assistant" ? "assistant" : (turn.role === "user" ? "user" : null);
      if (!role) return;
      var row = el("div", "message " + role);
      row.appendChild(el("div", "role", role === "user" ? "你" : "引擎"));
      var body = el("div", "body");
      if (role === "assistant") {
        body.classList.add("md-body");
        body.innerHTML = renderMarkdown(turn.text);
      } else {
        body.textContent = turn.text;
      }
      row.appendChild(body);
      root.appendChild(row);
    });
    root.scrollTop = root.scrollHeight;
  }

  function ensureSessionResult(taskId) {
    if (!taskId || state.resultTexts[taskId] !== undefined) return;
    if (state.sessionResultAttempts[taskId]) return;
    state.sessionResultAttempts[taskId] = true;
    request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/result-text").then(function (result) {
      state.resultTexts[taskId] = result.content || "";
      if (!state.currentTask && state.currentSession) renderMessages();
    }).catch(function (error) {
      if (error.status !== 401) state.resultTexts[taskId] = "";
    });
  }

  function assistantTextForTask(taskId) {
    var full = state.resultTexts[taskId];
    if (typeof full === "string" && full.trim()) return full;
    var messages = state.transcripts[taskId] || [];
    var parts = [];
    messages.forEach(function (message) {
      if (message && message.role === "assistant" && typeof message.text === "string" && message.text) {
        parts.push(message.text);
      }
    });
    return parts.join("");
  }

  async function persistAssistantTurn(taskId) {
    if (!taskId || state.persistedAssistantTurns[taskId]) return;
    var session = state.currentSession;
    var sessionId = session && session.engine_session_id;
    var status = state.statuses[taskId];
    if (!sessionId || !status || !TERMINAL.has(status.status)) return;
    var text = assistantTextForTask(taskId);
    if (!text) return;
    state.persistedAssistantTurns[taskId] = true;
    try {
      await request("POST", "/api/sessions/" + encodeURIComponent(sessionId) + "/turns", {
        task_id: taskId,
        role: "assistant",
        text: text
      });
    } catch (error) {
      // 失败后不反复重发；下次打开会话仍可走 result-text 降级。
    }
  }

  function scheduleRenderMessages() {
    if (renderMessagesQueued) return;
    renderMessagesQueued = true;
    requestAnimationFrame(function () {
      renderMessagesQueued = false;
      renderMessages();
    });
  }

  function appendMessage(taskId, role, text) {
    if (!taskId || text === undefined || text === null) return;
    var list = state.transcripts[taskId] || [];
    var last = list[list.length - 1];
    if (role === "assistant" && last && last.role === "assistant") {
      last.text += String(text);
    } else {
      list.push({ role: role, text: String(text) });
    }
    state.transcripts[taskId] = list;
    if (taskId === state.currentTask) renderMessages();
  }

  function deriveWorkRecordTitle(prompt) {
    var lines = String(prompt || "").split("\n").map(function (line) { return line.trim(); }).filter(Boolean);
    var first = lines.length ? lines[0] : "工作记录";
    first = first.replace(/^[#>*\-\s]+/, "").replace(/^问[:：]\s*/, "");
    var chars = Array.from(first);
    if (chars.length > 18) first = chars.slice(0, 17).join("") + "…";
    return first || "工作记录";
  }

  function worklogContext(sessionId) {
    var turns = sessionId ? state.sessionTurns[sessionId] : null;
    if (!Array.isArray(turns) || !turns.length) {
      var transcript = state.transcripts[state.currentTask || ""];
      turns = Array.isArray(transcript) ? transcript : [];
    }
    var recent = turns.slice(-3).map(function (turn) {
      var text = String((turn && turn.text) || "").trim();
      var chars = Array.from(text);
      if (chars.length > 300) text = chars.slice(0, 300).join("") + "…";
      return ((turn && turn.role === "assistant") ? "助手：" : "用户：") + text;
    });
    return recent.length ? recent.join("\n") : "（无）";
  }

  function parseWorklogAnalysis(text) {
    if (typeof text !== "string") return null;
    var start = text.indexOf("{");
    var end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    var value;
    try {
      value = JSON.parse(text.slice(start, end + 1));
    } catch (error) {
      return null;
    }
    if (!value || typeof value !== "object") return null;
    if (value.kind !== "record" && value.kind !== "followup") return null;
    var title = typeof value.title === "string" ? value.title.trim() : "";
    if (!title) return null;
    var chars = Array.from(title);
    if (chars.length > 28) title = chars.slice(0, 27).join("") + "…";
    return { kind: value.kind, title: title };
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function analyzeWorklogEntry(prompt) {
    var workspace = getSelectedWorkspace();
    if (!workspace) return null;
    var contextSessionId = state.currentSession && state.currentSession.engine_session_id
      ? state.currentSession.engine_session_id
      : null;
    var sessionId = state.classifierSessionId;
    var createSession = !sessionId;
    var analysisPrompt = "你是工作记录助手。只输出一个 JSON 对象，不要解释，不要执行任务。判断用户最新输入是新的工作记录，还是对上一轮工作的后续安排/指令。若是新工作记录：{\"kind\":\"record\",\"title\":\"不超过24个汉字，概括事实，不要照抄原文\"}。若为后续安排：{\"kind\":\"followup\",\"title\":\"不超过24个字的概括\"}。上下文：" + worklogContext(contextSessionId) + "。用户输入：" + prompt;
    var body = {
      workspace_dir: workspace,
      intent: "worklog-analyze",
      internal: true,
      category: INTERNAL_CATEGORY,
      prompt_text: analysisPrompt
    };
    if (sessionId) body.engine_session_id = sessionId;
    var receipt;
    try {
      receipt = await request("POST", "/api/tasks", body);
    } catch (error) {
      if (error.status === 401 || error.status === 403) throw error;
      return null;
    }
    if (receipt && receipt.engine_session_id && String(receipt.engine_session_id) !== String(sessionId || "")) {
      saveClassifierSessionId(String(receipt.engine_session_id));
    }
    var taskId = receipt && receipt.omni_task_id;
    if (!taskId) return null;
    var deadline = Date.now() + 90000;
    while (true) {
      var status;
      try {
        status = await request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/status");
      } catch (error) {
        if (error.status === 401 || error.status === 403) throw error;
        return null;
      }
      if (status && status.status === "succeeded") break;
      if (!status || TERMINAL.has(status.status)) return null;
      if (Date.now() >= deadline) return null;
      await sleepMs(750);
    }
    var result;
    try {
      result = await request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/result-text");
    } catch (error) {
      if (error.status === 401 || error.status === 403) throw error;
      return null;
    }
    return parseWorklogAnalysis(result && result.content);
  }

  async function recordWorkEntry(prompt, title) {
    var payload = {
      title: title || deriveWorkRecordTitle(prompt),
      body: prompt,
      record_date: new Date().toISOString().slice(0, 10),
      category: categoryLabelForKey(state.category) || "工作记录",
      tags: ["工作记录"]
    };
    var result = await request("POST", "/api/work-records-create", payload);
    return result.record || {};
  }

  function askContinueAfterRecord(prompt, workspace, record) {
    openModal(function (modal) {
      modal.appendChild(el("h2", null, "已记录工作"));
      modal.appendChild(el("p", null, (record.title || "工作记录") + " · " + (record.record_date || "")));
      modal.appendChild(el("p", null, "接下来要做什么？可以让 AI 生成任务、收集素材、起草材料、制作演示文稿等；也可以仅保留记录。"));
      var actions = el("div", "od-modal-actions");
      var skip = el("button", null, "仅记录");
      skip.type = "button";
      skip.addEventListener("click", closeModal);
      var run = el("button", "primary", "继续处理");
      run.type = "button";
      run.addEventListener("click", function () {
        closeModal();
        submitEngineTask(prompt, workspace);
      });
      actions.appendChild(skip);
      actions.appendChild(run);
      modal.appendChild(actions);
    });
  }

  function openFollowupDialog(prompt, workspace, analysis) {
    openModal(function (modal) {
      modal.appendChild(el("h2", null, "识别为后续安排"));
      modal.appendChild(el("p", null, "这条内容被视为对上一轮工作的后续安排，没有写入工作记录。"));
      var actions = el("div", "od-modal-actions");
      var cancel = el("button", null, "取消");
      cancel.type = "button";
      cancel.addEventListener("click", closeModal);
      var run = el("button", "primary", "执行任务");
      run.type = "button";
      run.addEventListener("click", function () {
        closeModal();
        submitEngineTask(prompt, workspace);
      });
      actions.appendChild(cancel);
      actions.appendChild(run);
      modal.appendChild(actions);
    });
  }

  async function submitTask(event) {
    event.preventDefault();
    var workspace = getSelectedWorkspace();
    var prompt = $("prompt-input").value.trim();
    if (!workspace) { showToast("请先选择工作区", "error"); return; }
    if (!prompt) { showToast("请输入消息", "error"); return; }
    // 「工作思考」（原 weekly）专用于工作讨论，不再拦截聊天自动转写随记；随记请在「随记」页纯本地录入。
    await submitEngineTask(prompt, workspace);
  }

  async function submitEngineTask(prompt, workspace) {
    // 幂等键：同一输入重发（弱网超时重试）复用；新输入换新（任务书任务 2）。
    var inputSignature = workspace + "\u0000" + prompt + "\u0000" + (state.currentSession ? state.currentSession.engine_session_id : "");
    if (!state.pendingIdem || state.pendingIdemSig !== inputSignature) {
      state.pendingIdem = "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
      state.pendingIdemSig = inputSignature;
    }
    var body = {
      workspace_dir: workspace,
      prompt_text: prompt,
      intent: "chat",
      category: state.category || "plain",
      idempotency_key: state.pendingIdem
    };
    if (state.currentSession) body.engine_session_id = state.currentSession.engine_session_id;
    var modelValue = $("model-select-mobile") && $("model-select-mobile").value ? $("model-select-mobile").value : $("model-select").value;
    if (modelValue) body.model = modelValue;
    if ($("effort-select").value) body.reasoning_effort = $("effort-select").value;
    var button = $("send-button");
    button.disabled = true;
    try {
      var receipt = await request("POST", "/api/tasks", body);
      state.pendingIdem = null;
      state.pendingIdemSig = null;
      var taskId = receipt.omni_task_id;
      state.currentTask = taskId;
      state.cursors[taskId] = 0;
      saveCursors();
      appendMessage(taskId, "user", prompt);
      state.transcripts[taskId] = state.transcripts[taskId] || [];
      state.tasks.unshift({
        omni_task_id: taskId,
        state: receipt.status || "queued",
        intent: body.intent,
        engine_session_id: receipt.engine_session_id || null
      });
      if (receipt.engine_session_id) {
        state.sessionCategories[receipt.engine_session_id] = state.category || "plain";
        saveSessionCategories();
        if (!state.currentSession || state.currentSession.engine_session_id !== receipt.engine_session_id) {
          state.currentSession = {
            engine_session_id: receipt.engine_session_id,
            workspace_label: "本会话",
            resume_status: receipt.session_mode || "new",
            category: state.category || "plain"
          };
        }
      }
      $("prompt-input").value = "";
      renderTasks();
      renderSessions();
      updateHeader();
      renderMessages();
      renderStatus();
      updateHeader();
      showToast("任务已提交：" + shortId(taskId));
      setTimeout(function () { refreshStatus(true); }, 350);
      setTimeout(loadSessions, 800);
      if (!state.es) connectEvents();
    } catch (error) {
      showToast("提交失败：" + error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  async function cancelTask() {
    if (!state.currentTask) return;
    try {
      await request("POST", "/api/tasks/" + encodeURIComponent(state.currentTask) + "/cancel", { timeout_seconds: 15 });
      showToast("已请求取消");
      refreshStatus(true);
    } catch (error) {
      showToast("取消失败：" + error.message, "error");
    }
  }

  async function recoverTask() {
    if (!state.currentTask) return;
    try {
      await request("POST", "/api/tasks/" + encodeURIComponent(state.currentTask) + "/recover", {});
      showToast("任务已恢复");
      refreshStatus(true);
    } catch (error) {
      showToast("恢复失败：" + error.message, "error");
    }
  }

  async function forkSession() {
    if (!state.currentSession) return;
    var status = state.statuses[state.currentTask || ""];
    var atSeq = status ? status.engine_turn_end_seq : null;
    if (atSeq === null || atSeq === undefined) {
      showToast("当前任务没有可用的分支切点", "error");
      return;
    }
    try {
      var result = await request(
        "POST",
        "/api/sessions/" + encodeURIComponent(state.currentSession.engine_session_id) + "/fork",
        { at_seq: atSeq }
      );
      state.currentSession = {
        engine_session_id: result.engine_session_id,
        workspace_label: state.currentSession.workspace_label,
        resume_status: "forked"
      };
      updateHeader();
      renderSessions();
      setTimeout(loadSessions, 500);
      showToast("已建立分支会话：" + shortId(result.engine_session_id));
    } catch (error) {
      showToast("分支失败：" + error.message, "error");
    }
  }

  async function loadResultText(silent) {
    var taskId = state.currentTask;
    if (!taskId) return;
    var button = $("load-result-button");
    button.disabled = true;
    try {
      var result = await request("GET", "/api/tasks/" + encodeURIComponent(taskId) + "/result-text");
      state.resultTexts[taskId] = result.content || "";
      if (taskId === state.currentTask) {
        renderResult();
        if (!(state.transcripts[taskId] || []).length) renderMessages();
      }
      await persistAssistantTurn(taskId);
      if (!silent) showToast("已读取结果全文");
    } catch (error) {
      showToast("读取结果失败：" + error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  function renderResult() {
    var content = state.resultTexts[state.currentTask || ""];
    $("result-text").textContent = content || "暂无结果";
    $("load-result-button").disabled = !state.currentTask;
  }

  function connectEvents() {
    if (!state.appVisible) return;
    if (state.es) { state.es.close(); state.es = null; }
    var parts = [];
    Object.keys(state.cursors).forEach(function (taskId) {
      var seq = Number(state.cursors[taskId]);
      if (taskId && Number.isInteger(seq) && seq >= 0) {
        parts.push("after=" + encodeURIComponent(taskId + ":" + seq));
      }
    });
    var url = "/api/events" + (parts.length ? "?" + parts.join("&") : "");
    var source = new EventSource(url);
    state.es = source;
    // 原生 EventSource 断线重连自动携带 Last-Event-ID；receiveEvent 已按
    // seq 去重，服务端按 id 游标补漏，双保险。
    source.onopen = function () {
      state.eventErrors = 0;
      setConnection("实时连接", "connected");
      if (state.writingDetail && state.writingAssistant.open && !state.writingAssistant.busy) {
        void loadWritingAssistantHistory();
      }
    };
    source.onmessage = function (message) {
      var event;
      try { event = JSON.parse(message.data); } catch (error) { return; }
      receiveEvent(event);
    };
    source.onerror = function () {
      source.close();
      if (state.es === source) state.es = null;
      setConnection("连接断开", "offline");
      state.eventErrors += 1;
      if (state.eventErrors >= 5) {
        request("GET", "/api/auth/csrf").then(function (data) {
          state.csrf = data.csrf;
          state.eventErrors = 0;
          setTimeout(connectEvents, 5000);
        }).catch(function () {
          showLogin("实时连接持续失败，请重新登录");
        });
        return;
      }
      setTimeout(connectEvents, 2500);
    };
  }

  function receiveEvent(event) {
    if (!event || !event.omni_task_id) return;
    var taskId = event.omni_task_id;
    var seq = Number(event.seq);
    var previous = state.cursors[taskId];
    if (seq >= 0 && previous !== undefined && seq <= previous) return;
    state.events.push(event);
    if (state.events.length > 400) state.events = state.events.slice(-400);
    applyEvent(event);
    if (seq >= 0) {
      state.cursors[taskId] = seq;
      saveCursors();
    }
    renderEventLog();
  }


  // ================= OD-UI-900 交互（视图切换/抽屉/面板/详情） =================

  var VIEWS = ["chat", "tasks", "kb", "notes", "writing", "files"];

  function switchView(view) {
    if (VIEWS.indexOf(view) < 0) return;
    if (state.currentView === "writing" && view !== "writing") flushWritingSave();
    state.currentView = view;
    VIEWS.forEach(function (v) {
      var section = $("view-" + v);
      if (section) section.classList.toggle("active", v === view);
    });
    document.querySelectorAll("[data-view]").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.view === view);
    });
    // 非对话视图收起详情面板与内联审批（它们只属于对话流）。
    if (view !== "chat") {
      var dp = $("detail-panel");
      if (dp && !dp.hidden) toggleDetail();
      closeDrawer();
    }
    // 数据懒加载：首次进入时拉取。
    if (view === "kb" && !state.kbLoaded) { loadKnowledge(); state.kbLoaded = true; }
    if (view === "tasks" && !state.taskItemsLoaded) { loadTaskItems(); state.taskItemsLoaded = true; }
    if (view === "notes" && !state.worklogLoaded) { loadWorkRecords(); state.worklogLoaded = true; }
    if (view === "files" && !state.filesLoaded) { loadFilesOverview(); }
    if (view === "writing" && !state.writingLoaded) { loadWriting(); }
    // 按需重渲染当前视图列表。
    if (view === "tasks") renderTaskItems();
    if (view === "kb") renderKnowledge(state.kbNotes);
    if (view === "notes") renderWorkRecords();
    if (view === "writing") renderWritingShelf();
    applyModelCapsuleVisibility();
  }

  function applyModelCapsuleVisibility() {
    var capsule = $("model-capsule");
    if (capsule) capsule.hidden = state.currentView === "chat";
  }

  function openDrawer() {
    var panel = $("side-panel");
    var mask = $("drawer-mask");
    if (panel) panel.classList.add("open");
    if (mask) mask.hidden = false;
  }

  function closeDrawer() {
    var panel = $("side-panel");
    var mask = $("drawer-mask");
    if (panel) panel.classList.remove("open");
    if (mask) mask.hidden = true;
  }

  function collapsePanel() {
    var panel = $("side-panel");
    var handle = $("panel-expand-button");
    if (panel) panel.classList.add("collapsed");
    if (handle) handle.hidden = false;
  }

  function expandPanel() {
    var panel = $("side-panel");
    var handle = $("panel-expand-button");
    if (panel) panel.classList.remove("collapsed");
    if (handle) handle.hidden = true;
  }

  function toggleDetail() {
    var panel = $("detail-panel");
    var btn = $("detail-toggle");
    if (!panel || !btn) return;
    var show = panel.hidden;
    panel.hidden = !show;
    btn.setAttribute("aria-expanded", show ? "true" : "false");
    btn.textContent = show ? "运行详情 ▴" : "运行详情 ▾";
    if (show) loadFilesOverview(false);
  }

  function syncWorkspaceSelects() {
    var desktop = $("workspace-select");
    var mobile = $("workspace-select-mobile");
    if (!desktop || !mobile) return;
    // 以变更者为源同步另一个（change 事件只有触发方携带新值；用 dataset 标记源）。
    return;
  }

  function loadWorkspaces() {
    // GET /api/bootstrap：白名单工作区（只读；未认证时静默，登录后 enterApp 会重调）。
    request("GET", "/api/bootstrap").then(function (data) {
      state.workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
      populateWorkspaceSelects();
    }).catch(function () {
      // 失败回退：会话里的 workspace_label / 引擎默认。
    });
  }

  function populateWorkspaceSelects() {
    ["workspace-select", "workspace-select-mobile"].forEach(function (id) {
      var select = $(id);
      if (!select) return;
      select.textContent = "";
      state.workspaces.forEach(function (ws, index) {
        var option = el("option", null, index === 0 ? "默认工作区" : (ws.name || ws.path));
        option.value = ws.path || "";
        select.appendChild(option);
      });
      if (!state.workspaces.length) {
        var fallback = el("option", null, "默认工作区");
        fallback.value = "";
        select.appendChild(fallback);
      }
      select.value = state.workspaces[0] ? (state.workspaces[0].path || "") : "";
    });
    // 只有一个工作区时选择器没有实际作用，隐藏两处胶囊，把输入区让给分类/版本/模型。
    var hideWorkspace = state.workspaces.length <= 1;
    [$("workspace-capsule"), $("workspace-mobile-capsule")].forEach(function (capsule) {
      if (capsule) capsule.hidden = hideWorkspace;
    });
  }

  // 软键盘：聚焦输入框时标记 body.kb-open（隐藏底部导航坞），失焦恢复。
  document.addEventListener("focusin", function (event) {
    if (event.target && event.target.id === "prompt-input") {
      document.body.classList.add("kb-open");
      setTimeout(scrollBottomSafe, 320);
    }
  });
  document.addEventListener("focusout", function (event) {
    if (event.target && event.target.id === "prompt-input") {
      document.body.classList.remove("kb-open");
    }
  });
  function scrollBottomSafe() {
    var root = $("messages");
    if (root) root.scrollTop = root.scrollHeight;
  }

  // visualViewport 高度同步（软键盘压缩可视区时更新 --vvh）。
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", function () {
      document.documentElement.style.setProperty("--vvh", window.visualViewport.height + "px");
    });
  }

  function statusLabel(status) {
    return status && typeof status.status === "string" ? status.status : "";
  }

  function applyEvent(event) {
    var taskId = event.omni_task_id;
    var type = event.type || "";
    var payload = event.payload || {};
    if (state.writingAssistant.taskId && taskId === state.writingAssistant.taskId) {
      if (type === "text_delta" && typeof payload.text === "string") {
        var assistant = state.writingAssistant;
        var last = assistant.messages[assistant.messages.length - 1];
        if (last && last.role === "assistant") {
          last.text += payload.text;
          scheduleRenderWritingAssistant();
        }
      }
      return;
    }
    if (type === "text_delta" && typeof payload.text === "string") {
      appendMessage(taskId, "assistant", payload.text);
    }
    if (type === "task_started" && taskId === state.currentTask) {
      refreshStatus(true);
    }
    if (type.indexOf("task_") === 0 && type !== "task_started") {
      refreshStatus(true);
      setTimeout(loadTasks, 400);
      setTimeout(loadSessions, 800);
      // 终态任务清理 SSE 游标（Gemini 审计：防历史游标无限累积拉起消费线程风暴）。
      setTimeout(function () {
        if (TERMINAL.has(statusLabel(state.statuses[taskId]))) {
          delete state.cursors[taskId];
          saveCursors();
        }
      }, 800);
    }
    if (type === "progress") {
      if (payload.kind === "approval_request") {
        state.pending.set(taskId + ":" + payload.approval_id, {
          taskId: taskId, kind: "approval", id: payload.approval_id, payload: payload
        });
      } else if (payload.kind === "question_request") {
        state.pending.set(taskId + ":" + payload.question_id, {
          taskId: taskId, kind: "question", id: payload.question_id, payload: payload
        });
      } else if (payload.kind === "approval_decided" || payload.kind === "approval_cancelled") {
        state.pending.delete(taskId + ":" + payload.approval_id);
      } else if (payload.kind === "question_closed") {
        state.pending.delete(taskId + ":" + payload.question_id);
      }
      renderPending();
    }
    if (taskId === state.currentTask) {
      scheduleRenderMessages();
    }
  }

  function renderEventLog() {
    var root = $("event-log");
    root.textContent = "";
    var events = state.events;
    if (state.currentTask) {
      events = events.filter(function (event) { return event.omni_task_id === state.currentTask; });
    }
    events = events.slice(-60).reverse();
    $("event-count").textContent = String(events.length);
    if (!events.length) {
      root.appendChild(el("div", "empty-note", "暂无事件"));
      return;
    }
    events.forEach(function (event) {
      var row = el("div", null, "#" + event.seq + " " + (event.type || "?") + " · " + summarizeEvent(event));
      root.appendChild(row);
    });
  }

  function summarizeEvent(event) {
    var payload = event.payload || {};
    if (event.type === "text_delta") {
      var text = String(payload.text || "");
      return text.length > 90 ? text.slice(0, 90) + "…" : text;
    }
    var kind = payload.kind || payload.event || "";
    var bits = [];
    if (kind) bits.push(kind);
    if (payload.tool_name) bits.push(payload.tool_name);
    if (payload.note) bits.push(payload.note);
    if (!bits.length) {
      try { return JSON.stringify(payload).slice(0, 120); } catch (error) { return ""; }
    }
    return bits.join(" · ").slice(0, 120);
  }

  function renderPending() {
    var root = $("pending-list");
    if (!root) return;
    root.textContent = "";
    var items = [];
    state.pending.forEach(function (item) {
      if (!state.currentTask || item.taskId === state.currentTask) items.push(item);
    });
    if (!items.length) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    items.forEach(function (item) {
      if (item.kind === "approval") root.appendChild(buildApprovalCard(item));
      else root.appendChild(buildQuestionCard(item));
    });
  }

  function buildApprovalCard(item) {
    var card = el("div", "pending-card");
    card.appendChild(el("span", "p-title", "待确认操作"));
    card.appendChild(el("span", "p-desc", (item.payload.tool_name ? item.payload.tool_name + " · " : "") + (item.payload.reason || "引擎请求执行工具")));
    var actions = el("div", "pending-actions");
    var deny = el("button", "deny", "暂不");
    deny.type = "button";
    deny.addEventListener("click", function () { respondApproval(item, false); });
    var allow = el("button", "allow", "允许执行");
    allow.type = "button";
    allow.addEventListener("click", function () { respondApproval(item, true); });
    actions.appendChild(deny);
    actions.appendChild(allow);
    card.appendChild(actions);
    return card;
  }

  async function respondApproval(item, allow) {
    try {
      await request("POST", "/api/approvals", {
        omni_task_id: item.taskId,
        approval_id: item.id,
        allow: allow
      });
      state.pending.delete(item.taskId + ":" + item.id);
      renderPending();
      showToast(allow ? "已允许" : "已拒绝");
    } catch (error) {
      showToast("审批应答失败：" + error.message, "error");
    }
  }

  function buildQuestionCard(item) {
    var payload = item.payload;
    var card = el("div", "pending-card");
    card.appendChild(el("span", "p-title", "引擎提问"));
    if (payload.note) card.appendChild(el("p", null, payload.note));
    var questions = Array.isArray(payload.questions) ? payload.questions : [];
    questions.forEach(function (question, index) {
      var block = el("div", "question-block");
      block.appendChild(el("p", null, question.question || question.id || "问题"));
      var options = Array.isArray(question.options) ? question.options : [];
      var optionWrap = el("div", "question-options");
      options.forEach(function (option) {
        var row = el("label", "question-option");
        var input = el("input");
        input.type = question.multi_select ? "checkbox" : "radio";
        input.name = "q-" + item.id + "-" + index;
        input.value = String(option.label || option.id || "");
        input.dataset.questionId = String(question.id || "");
        row.appendChild(input);
        row.appendChild(el("span", null, option.label || option.id || ""));
        optionWrap.appendChild(row);
      });
      block.appendChild(optionWrap);
      var custom = el("input", "question-custom");
      custom.type = "text";
      custom.placeholder = "其他回答";
      custom.dataset.questionId = String(question.id || "");
      block.appendChild(custom);
      card.appendChild(block);
    });
    var submit = el("button", "primary", "提交答案");
    submit.type = "button";
    submit.addEventListener("click", function () { submitQuestion(item, card); });
    card.appendChild(submit);
    if (payload.answerable === false) {
      submit.disabled = true;
      card.appendChild(el("p", null, "题目超出可答限制；请取消任务后重试。"));
    }
    return card;
  }

  async function submitQuestion(item, card) {
    var answers = [];
    var blocks = card.querySelectorAll(".question-block");
    blocks.forEach(function (block) {
      var checked = block.querySelectorAll(".question-option input:checked");
      var selected = [];
      checked.forEach(function (input) { selected.push(input.value); });
      var custom = block.querySelector(".question-custom");
      var questionId = custom ? custom.dataset.questionId : "";
      if (!questionId) return;
      var answer = { id: questionId, selected: selected };
      if (custom && custom.value.trim()) answer.custom = custom.value.trim();
      answers.push(answer);
    });
    if (!answers.length) { showToast("没有可提交的答案", "error"); return; }
    try {
      await request("POST", "/api/questions", {
        omni_task_id: item.taskId,
        question_id: item.id,
        answers: answers
      });
      state.pending.delete(item.taskId + ":" + item.id);
      renderPending();
      showToast("答案已提交");
    } catch (error) {
      showToast("提交答案失败：" + error.message, "error");
    }
  }

  function newTask() {
    state.currentTask = null;
    state.currentSession = null;
    updateHeader();
    renderTasks();
    renderSessions();
    renderStatus();
    renderMessages();
    renderResult();
    renderPending();
    renderEventLog();
    $("prompt-input").focus();
  }

  function bind() {
    applyModelCapsuleVisibility();
    function on(id, eventName, handler) {
      var node = $(id);
      if (node) node.addEventListener(eventName, handler);
    }

    on("login-form", "submit", async function (event) {
      event.preventDefault();
      var token = $("token-input").value.trim();
      if (!token) { $("login-error").textContent = "请输入 Token"; return; }
      $("login-error").textContent = "";
      try {
        await request("POST", "/api/auth/login", { token: token });
        $("token-input").value = "";
        var csrf = await request("GET", "/api/auth/csrf");
        await enterApp(csrf.csrf);
      } catch (error) {
        $("login-error").textContent = error.message;
      }
    });

    on("init-button", "click", async function () {
      var ok = await ensureEngine(false);
      if (ok) { await Promise.allSettled([loadModels(), loadSessions(), loadTasks()]); connectEvents(); }
    });
    on("logout-button", "click", logout);
    on("kb-search-form", "submit", function (event) {
      event.preventDefault();
      var input = $("kb-search-input");
      var keyword = input ? input.value.trim() : "";
      if (keyword) searchKnowledge(keyword);
    });
    on("task-new-button", "click", openTaskCreateModal);
    on("kb-new-button", "click", openKbCreateModal);
    on("note-new-button", "click", openNoteCreateModal);
    on("od-modal-mask", "click", function (event) {
      if (event.target === event.currentTarget) closeModal();
    });
    on("new-task-button", "click", newTask);
    on("panel-new-button", "click", newTask);
    on("panel-collapse-button", "click", collapsePanel);
    on("panel-expand-button", "click", expandPanel);
    on("drawer-button", "click", openDrawer);
    on("drawer-mask", "click", closeDrawer);
    on("detail-toggle", "click", toggleDetail);
    on("files-tab-button", "click", function () { switchView("files"); });
    on("writing-start", "click", startWriting);
    on("writing-new-button", "click", showWritingEntry);
    on("writing-back", "click", showWritingEntry);
    on("writing-mode-chip", "click", toggleWritingMode);
    on("writing-ai-button", "click", function () { openWritingAssistant(); });
    on("writing-sources-button", "click", openWritingSources);
    on("writing-sources-close", "click", closeWritingSources);
    on("writing-sources-mask", "click", closeWritingSources);
    on("writing-sources-search-toggle", "click", function () {
      var panel = $("writing-sources-search");
      if (panel) panel.hidden = !panel.hidden;
    });
    on("writing-sources-paste-toggle", "click", function () {
      var panel = $("writing-sources-paste");
      if (panel) panel.hidden = !panel.hidden;
    });
    on("writing-sources-search-run", "click", searchWritingSourceCandidates);
    on("writing-sources-adopt", "click", adoptSelectedWritingSources);
    on("writing-sources-paste-add", "click", addPastedWritingSource);
    on("writing-sources-write", "click", startWritingFromSources);
    on("writing-sources-upload", "click", function () {
      var input = $("writing-sources-file");
      if (input) input.click();
    });
    var writingSourceFile = $("writing-sources-file");
    if (writingSourceFile) {
      writingSourceFile.addEventListener("change", function () {
        uploadWritingSourceFiles(Array.from(writingSourceFile.files || []));
        writingSourceFile.value = "";
      });
    }
    on("writing-assistant-close", "click", closeWritingAssistant);
    on("writing-assistant-mask", "click", closeWritingAssistant);
    on("writing-assistant-chat", "click", function () {
      closeWritingAssistant();
      gotoWritingChat();
    });
    var writingAssistantForm = $("writing-assistant-form");
    if (writingAssistantForm) {
      writingAssistantForm.addEventListener("submit", function (event) {
        event.preventDefault();
        sendWritingAssistant();
      });
    }
    var writingAssistantInput = $("writing-assistant-input");
    if (writingAssistantInput) {
      writingAssistantInput.addEventListener("input", renderWritingAssistant);
      writingAssistantInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          sendWritingAssistant();
        }
      });
    }
    on("writing-assistant-stop", "click", stopWritingAssistant);
    on("writing-model-select", "change", populateWritingEfforts);
    document.querySelectorAll("[data-wa-quick]").forEach(function (button) {
      button.addEventListener("click", function () {
        runWritingQuickAction(button);
      });
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && state.writingAssistant.open) closeWritingAssistant();
      var sources = $("writing-sources");
      if (event.key === "Escape" && sources && !sources.hidden) closeWritingSources();
      var exportLayer = $("writing-export-layer");
      if (event.key === "Escape" && exportLayer && !exportLayer.hidden) closeWritingExport();
    });
    on("writing-exports-link", "click", showWritingExports);
    on("writing-export-button", "click", openWritingExport);
    on("writing-export-close", "click", closeWritingExport);
    on("writing-export-mask", "click", closeWritingExport);
    on("writing-export-docx", "click", function () { exportWritingTask("docx"); });
    on("writing-export-pdf", "click", function () { exportWritingTask("pdf"); });
    on("writing-export-files", "click", function () {
      closeWritingExport();
      showWritingExports();
    });
    on("writing-delete-button", "click", function () {
      var detail = state.writingDetail;
      if (!detail || !detail.task) return;
      deleteWritingTask(detail.task);
    });
    on("writing-notes-link", "click", pickWorkRecordForWriting);
    var writingSeed = $("writing-seed");
    if (writingSeed) {
      writingSeed.addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          startWriting();
        }
      });
    }
    var writingBody = $("writing-body");
    if (writingBody) {
      writingBody.addEventListener("input", function () {
        var detail = state.writingDetail;
        var section = writingActiveSection();
        if (!detail || !section) return;
        section.content = writingBody.value;
        $("writing-words").textContent = writingWordCount(detail.sections) + " 字";
        scheduleWritingSave();
      });
    }
    var writingTitle = $("writing-title");
    if (writingTitle) {
      writingTitle.addEventListener("input", function () {
        if (state.writingTitleTimer) clearTimeout(state.writingTitleTimer);
        state.writingTitleTimer = setTimeout(function () {
          state.writingTitleTimer = null;
          saveWritingTitle();
        }, 900);
      });
      writingTitle.addEventListener("blur", saveWritingTitle);
      writingTitle.addEventListener("keydown", function (event) {
        if (event.key === "Enter") writingTitle.blur();
      });
    }
    var writingChapters = $("writing-chapters");
    if (writingChapters) {
      writingChapters.addEventListener("change", function () {
        state.writingSectionNo = Number(writingChapters.value);
        renderWritingEditor();
      });
    }
    var writingNote = $("writing-save-note");
    if (writingNote) {
      writingNote.addEventListener("click", function () {
        if (state.writingConflict && state.writingDetail) {
          openWriting(state.writingDetail.task.writing_id);
        }
      });
    }
    // 文件搜索（输入即筛，防抖 200ms）
    var filesSearch = $("files-search-input");
    if (filesSearch) {
      var deb;
      filesSearch.addEventListener("input", function () {
        clearTimeout(deb);
        deb = setTimeout(function () {
          state.fileFilter.query = filesSearch.value.trim().toLowerCase();
          applyFileFilter();
        }, 200);
      });
    }
    // scope 筛选芯片
    document.querySelectorAll("#files-scope-filter .chip").forEach(function (chip) {
      chip.addEventListener("click", function () {
        state.fileFilter.scope = chip.dataset.scope || "all";
        document.querySelectorAll("#files-scope-filter .chip").forEach(function (c) {
          c.classList.toggle("active", c === chip);
        });
        applyFileFilter();
      });
    });
    on("files-upload-button", "click", uploadSelectedFiles);
    on("goto-tasks-button", "click", function () { switchView("tasks"); });
    document.querySelectorAll("#task-quadrant-filter .chip").forEach(function (chip) {
      chip.addEventListener("click", function () {
        taskQuadrantFilter = chip.dataset.q || "all";
        document.querySelectorAll("#task-quadrant-filter .chip").forEach(function (c) {
          c.classList.toggle("active", c === chip);
        });
        renderTaskItems();
      });
    });
    // 视图切换（顶栏 + 移动轨道 + 底部导航坞三组共享 data-view）
    document.querySelectorAll("[data-view]").forEach(function (btn) {
      btn.addEventListener("click", function () { switchView(btn.dataset.view); });
    });
    // 工作区双 select 同步
    ["workspace-select", "workspace-select-mobile"].forEach(function (id) {
      on(id, "change", syncWorkspaceSelects);
    });
    on("category-select", "change", function () {
      state.category = $("category-select").value || "plain";
    });
    on("session-category-select", "change", onSessionCategoryChange);
    on("composer", "submit", submitTask);
    on("session-search", "input", function () {
      state.sessionQuery = $("session-search").value || "";
      renderSessions();
    });
    on("prompt-input", "keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        var form = $("composer");
        if (form) form.requestSubmit();
      }
    });
    on("cancel-button", "click", cancelTask);
    on("recover-task-button", "click", recoverTask);
    on("fork-button", "click", forkSession);
    on("load-result-button", "click", loadResultText);
    on("model-select", "change", populateEfforts);
    ["profile-select", "profile-select-mobile"].forEach(function (id) {
      on(id, "change", function () { onProfileChange(id); });
    });
    on("model-select-mobile", "change", function () {
      var mobileModel = $("model-select-mobile");
      var desktopModel = $("model-select");
      if (mobileModel && desktopModel) desktopModel.value = mobileModel.value;
      populateEfforts();
    });
    window.addEventListener("beforeunload", function () {
      if (state.es) state.es.close();
    });

    setInterval(function () {
      if (state.appVisible && state.currentTask) refreshStatus(true);
    }, 6000);
    setInterval(function () {
      if (state.appVisible) loadTasks();
    }, 30000);

    // 锁屏唤醒/切后台回来/网络重连：静默刷新状态并重连 SSE（任务书任务 4）。
    function resumeAfterBackground() {
      if (!state.appVisible) return;
      refreshStatus(true);
      loadTasks();
      if (!state.es || state.es.readyState === 2 /* EventSource.CLOSED */) {
        state.eventErrors = 0;
        connectEvents();
      }
    }
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") resumeAfterBackground();
    });
    window.addEventListener("online", resumeAfterBackground);
  }

  function handleCfRequired(error) {
    if (error && error.code === "CF_ACCESS_REQUIRED") {
      showCfExpired();
      return true;
    }
    return false;
  }

  async function boot() {
    bind();
    try {
      // 首屏仅先请求 /api/auth/csrf：保证公网通道只换发一次会话 Cookie，
      // 避免与 /api/bootstrap 并行触发两次 Set-Cookie 导致 CSRF 错配。
      var data = await request("GET", "/api/auth/csrf");
      await enterApp(data.csrf);
    } catch (error) {
      if (error.status === 401 && isCfHost()) {
        showCfExpired();
      } else if (error.status !== 401) {
        showLogin("无法确认登录状态：" + error.message);
      }
    }
  }

/* ==================== Stage 1 写操作（任务/随记/知识库） ==================== */

var TASK_STATES_NEXT = {
  "待确认": ["待开始", "已取消", "已完成"],
  "待开始": ["进行中", "已取消", "暂停", "已完成"],
  "进行中": ["已完成", "已取消", "暂停"],
  "暂停": ["进行中", "已取消", "已完成"],
  "已完成": [],
  "已取消": []
};

function openModal(build) {
  var mask = $("od-modal-mask");
  var modal = $("od-modal");
  if (!mask || !modal) return;
  modal.textContent = "";
  build(modal);
  mask.hidden = false;
  var firstInput = modal.querySelector("input, textarea, select, button");
  if (firstInput) firstInput.focus();
}

function closeModal() {
  var mask = $("od-modal-mask");
  if (mask) mask.hidden = true;
}

function fieldRow(label, inputNode) {
  var labelNode = el("label", "field");
  labelNode.append(document.createTextNode(label));
  labelNode.appendChild(inputNode);
  return labelNode;
}

function textInput(id, placeholder, type) {
  var input = el("input");
  input.id = id; input.type = type || "text";
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function pillRow(options, selected, onPick) {
  var row = el("div", "od-pill-row");
  var current = selected;
  row.getValue = function () { return current; };
  options.forEach(function (option) {
    var pill = el("button", "od-pill" + (option === current ? " active" : ""), option);
    pill.type = "button";
    pill.addEventListener("click", function () {
      current = option;
      row.querySelectorAll(".od-pill").forEach(function (p) { p.classList.remove("active"); });
      pill.classList.add("active");
      if (onPick) onPick(option);
    });
    row.appendChild(pill);
  });
  return row;
}

function confirmDialog(message, onConfirm) {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "二次确认"));
    modal.appendChild(el("p", null, message));
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button";
    cancel.addEventListener("click", closeModal);
    var confirm = el("button", "danger", "确认");
    confirm.type = "button";
    confirm.addEventListener("click", function () { closeModal(); onConfirm(); });
    actions.appendChild(cancel); actions.appendChild(confirm);
    modal.appendChild(actions);
  });
}

function handleWriteError(error) {
  if (error && error.status === 409) {
    showToast("文件已在其他端更新，请刷新后重试", "error");
    showConflictBanner();
    return;
  }
  showToast((error && error.message) ? error.message : "操作失败", "error");
}

function detailBackButton(root) {
  var back = el("button", "detail-back mobile-only", "‹ 返回列表");
  back.type = "button";
  back.addEventListener("click", function () {
    root.textContent = "";
    state.activeDetail = null;
  });
  return back;
}

function activeDetailTarget() {
  var detail = state.activeDetail;
  if (!detail) return null;
  var activeView = document.querySelector(".view.active");
  var viewKinds = { "view-kb": "kb", "view-tasks": "task", "view-notes": "worklog" };
  var activeKind = activeView ? viewKinds[activeView.id] : null;
  if (!activeKind || activeKind !== detail.kind) return null;
  var containerIds = { kb: "kb-detail", task: "taskitem-detail", worklog: "worklog-detail" };
  var root = $(containerIds[detail.kind]);
  if (!root) return null;
  return { kind: detail.kind, id: detail.id, root: root };
}

function showConflictBanner() {
  var target = activeDetailTarget();
  if (!target) return;
  target.root.querySelectorAll(".conflict-banner").forEach(function (node) { node.remove(); });
  var banner = el("div", "conflict-banner");
  banner.appendChild(el("span", null, "文件已在其他端更新"));
  var reload = el("button", null, "加载最新版本");
  reload.type = "button";
  reload.addEventListener("click", function () { loadLatestDetail(target, reload); });
  banner.appendChild(reload);
  target.root.insertBefore(banner, target.root.firstChild);
}

async function loadLatestDetail(target, button) {
  button.disabled = true;
  try {
    if (target.kind === "kb") {
      var noteData = await request("GET", "/api/knowledge/" + encodeURIComponent(target.id));
      showKnowledgeNote(noteData.note);
    } else if (target.kind === "task") {
      var taskData = await request("GET", "/api/task-items/" + encodeURIComponent(target.id));
      showTaskItem(taskData.task);
    } else if (target.kind === "worklog") {
      var recordData = await request("GET", "/api/work-records/" + encodeURIComponent(target.id));
      showWorkRecord(recordData.record);
    }
  } catch (error) {
    showToast("加载最新版本失败：" + error.message, "error");
    button.disabled = false;
  }
}

/* ---------- 任务 ---------- */

async function openTaskCreateModal() {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "新建任务"));
    var form = el("div", "od-form");
    var titleInput = textInput("od-task-title", "任务标题");
    form.appendChild(fieldRow("标题", titleInput));
    var importanceRow = pillRow(["高", "中", "低", "待评估"], "待评估");
    form.appendChild(fieldRow("重要程度", importanceRow));
    var dueInput = textInput("od-task-due", "", "date");
    form.appendChild(fieldRow("截止日期（可选）", dueInput));
    var categoryInput = textInput("od-task-category", "分类（可选）");
    form.appendChild(fieldRow("分类", categoryInput));
    var quadrantRow = pillRow(["Q1", "Q2", "Q3", "Q4"], "Q1");
    form.appendChild(fieldRow("象限覆写（可选）", quadrantRow));
    modal.appendChild(form);
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button"; cancel.addEventListener("click", closeModal);
    var submit = el("button", "primary", "创建");
    submit.type = "button";
    submit.addEventListener("click", async function () {
      var title = titleInput.value.trim();
      if (!title) { showToast("请输入任务标题", "error"); return; }
      submit.disabled = true;
      try {
        var body = { title: title, importance: importanceRow.getValue() };
        var due = dueInput.value.trim();
        if (due) body.due_date = due;
        var category = categoryInput.value.trim();
        if (category) body.category = category;
        body.quadrant_override = quadrantRow.getValue();
        await request("POST", "/api/task-items-create", body);
        closeModal();
        showToast("任务已创建");
        await loadTaskItems();
        switchView("tasks");
      } catch (error) { handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    actions.appendChild(cancel); actions.appendChild(submit);
    modal.appendChild(actions);
  });
}

async function openTaskEditModal(task) {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "编辑任务"));
    var form = el("div", "od-form");
    var titleInput = textInput("od-task-title", "", "text");
    titleInput.value = task.title || "";
    form.appendChild(fieldRow("标题", titleInput));
    var importanceRow = pillRow(["高", "中", "低", "待评估"], task.importance || "待评估");
    form.appendChild(fieldRow("重要程度", importanceRow));
    var dueInput = textInput("od-task-due", "", "date");
    dueInput.value = task.due_date || "";
    form.appendChild(fieldRow("截止日期", dueInput));
    var categoryInput = textInput("od-task-category");
    categoryInput.value = task.category || "";
    form.appendChild(fieldRow("分类", categoryInput));
    var quadrantRow = pillRow(["Q1", "Q2", "Q3", "Q4"], task.quadrant_override || "Q1");
    form.appendChild(fieldRow("象限覆写", quadrantRow));
    modal.appendChild(form);
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button"; cancel.addEventListener("click", closeModal);
    var submit = el("button", "primary", "保存");
    submit.type = "button";
    submit.addEventListener("click", async function () {
      submit.disabled = true;
      try {
        var body = {
          title: titleInput.value.trim(),
          importance: importanceRow.getValue(),
          due_date: dueInput.value.trim(),
          category: categoryInput.value.trim(),
          quadrant_override: quadrantRow.getValue(),
          expected_sha256: task.sha256
        };
        await request("POST", "/api/task-items/" + encodeURIComponent(task.id) + "/update", body);
        closeModal();
        showToast("任务已保存");
        await loadTaskItems();
        var fresh = await request("GET", "/api/task-items/" + encodeURIComponent(task.id));
        showTaskItem(fresh.task);
      } catch (error) { handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    actions.appendChild(cancel); actions.appendChild(submit);
    modal.appendChild(actions);
  });
}

async function transitionTaskItem(taskId, toState, sha256) {
  try {
    await request("POST", "/api/task-items/" + encodeURIComponent(taskId) + "/transition", {
      to_state: toState, expected_sha256: sha256
    });
    showToast("状态已更新：" + toState);
    await loadTaskItems();
    var fresh = await request("GET", "/api/task-items/" + encodeURIComponent(taskId));
    showTaskItem(fresh.task);
  } catch (error) { handleWriteError(error); }
}

async function submitTaskProgress(taskId, inputNode, sha256) {
  var text = inputNode.value.trim();
  if (!text) return;
  try {
    await request("POST", "/api/task-items/" + encodeURIComponent(taskId) + "/progress", {
      text: text, expected_sha256: sha256
    });
    inputNode.value = "";
    showToast("进展已追加");
    await loadTaskItems();
    var fresh = await request("GET", "/api/task-items/" + encodeURIComponent(taskId));
    showTaskItem(fresh.task);
  } catch (error) { handleWriteError(error); }
}

function deleteTaskItem(task) {
  confirmDialog("把任务「" + (task.title || task.id) + "」移入回收站？", async function () {
    try {
      await request("POST", "/api/task-items/" + encodeURIComponent(task.id) + "/delete", {
        expected_sha256: task.sha256
      });
      showToast("已移入回收站");
      $("taskitem-detail").textContent = "";
      state.activeDetail = null;
      await loadTaskItems();
    } catch (error) { handleWriteError(error); }
  });
}

/* ---------- 知识库 ---------- */

function openKbCreateModal() {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "新建笔记"));
    var form = el("div", "od-form");
    var pathInput = textInput("od-kb-path", "如：随手记/2026-12-05.md");
    form.appendChild(fieldRow("路径（自动补 .md）", pathInput));
    var bodyInput = el("textarea", "kb-edit-textarea");
    bodyInput.placeholder = "正文（Markdown）";
    form.appendChild(fieldRow("正文", bodyInput));
    modal.appendChild(form);
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button"; cancel.addEventListener("click", closeModal);
    var submit = el("button", "primary", "创建");
    submit.type = "button";
    submit.addEventListener("click", async function () {
      var relPath = pathInput.value.trim();
      if (!relPath) { showToast("请输入路径", "error"); return; }
      if (!/\.(md|markdown|txt)$/i.test(relPath)) relPath += ".md";
      submit.disabled = true;
      try {
        await request("POST", "/api/knowledge-create", { rel_path: relPath, content: bodyInput.value });
        closeModal();
        showToast("笔记已创建");
        state.kbLoaded = false;
        await loadKnowledge();
        switchView("kb");
      } catch (error) { handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    actions.appendChild(cancel); actions.appendChild(submit);
    modal.appendChild(actions);
  });
}

function enterKbEditMode(note) {
  var root = $("kb-detail");
  if (!root) return;
  root.textContent = "";
  var card = el("div", "detail-card");
  var actions = el("div", "detail-actions");
  var back = el("button", null, "取消");
  back.type = "button";
  back.addEventListener("click", function () { showKnowledgeNote(note); });
  var save = el("button", "accent", "保存");
  save.type = "button";
  var deleteBtn = el("button", "danger", "删除");
  deleteBtn.type = "button";
  actions.appendChild(back); actions.appendChild(save); actions.appendChild(deleteBtn);
  card.appendChild(actions);
  var meta = note.meta || {};
  if (meta.tags && meta.tags.length) {
    var tagWrap = el("div", "tag-wrap");
    meta.tags.forEach(function (tag) { tagWrap.appendChild(el("span", "tag-pill", tag)); });
    card.appendChild(tagWrap);
  }
  var textarea = el("textarea", "kb-edit-textarea");
  textarea.value = note.raw !== undefined ? note.raw : (note.body || "");
  card.appendChild(textarea);
  root.appendChild(card);
  save.addEventListener("click", async function () {
    save.disabled = true;
    try {
      await request("POST", "/api/knowledge-save", {
        rel_path: note.rel_path || note.path,
        content: textarea.value,
        expected_sha256: note.sha256
      });
      showToast("笔记已保存");
      var fresh = await request("GET", "/api/knowledge/" + encodeURIComponent(note.rel_path || note.path));
      showKnowledgeNote(fresh.note);
    } catch (error) { handleWriteError(error); }
    finally { save.disabled = false; }
  });
  deleteBtn.addEventListener("click", function () {
    confirmDialog("把笔记「" + (note.title || note.path) + "」移入回收站？", async function () {
      try {
        await request("POST", "/api/knowledge-delete", {
          rel_path: note.rel_path || note.path,
          expected_sha256: note.sha256
        });
        showToast("已移入回收站");
        $("kb-detail").textContent = "";
        state.activeDetail = null;
        state.kbLoaded = false;
        await loadKnowledge();
      } catch (error) { handleWriteError(error); }
    });
  });
}



/* ---------- 随记 ---------- */

function localDateOffset(daysAgo) {
  var d = new Date();
  d.setDate(d.getDate() - (daysAgo || 0));
  var pad = function (n) { return String(n).padStart(2, "0"); };
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

function openNoteCreateModal() {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "记一条（纯本地，不经大模型）"));
    var form = el("div", "od-form");
    var titleInput = textInput("od-note-title", "标题（留空取正文首行）");
    form.appendChild(fieldRow("标题", titleInput));
    var bodyInput = el("textarea");
    bodyInput.id = "od-note-body";
    bodyInput.placeholder = "记一句今天做了什么，或点下方昨天/前天补记…";
    form.appendChild(fieldRow("正文", bodyInput));
    var dateWrap = el("div", "od-date-quick-wrap");
    dateWrap.style.display = "flex";
    dateWrap.style.flexWrap = "wrap";
    dateWrap.style.gap = "6px";
    dateWrap.style.alignItems = "center";
    var dateInput = textInput("od-note-date", "", "date");
    dateInput.value = localDateOffset(0);
    [["今天", 0], ["昨天", 1], ["前天", 2]].forEach(function (pair) {
      var pill = el("button", null, pair[0]);
      pill.type = "button";
      pill.style.padding = "4px 10px";
      pill.style.borderRadius = "999px";
      pill.style.fontSize = "12px";
      pill.addEventListener("click", function () { dateInput.value = localDateOffset(pair[1]); });
      dateWrap.appendChild(pill);
    });
    dateWrap.appendChild(dateInput);
    form.appendChild(fieldRow("日期", dateWrap));
    var tagsInput = textInput("od-note-tags", "标签，逗号分隔（可选）");
    form.appendChild(fieldRow("标签", tagsInput));
    modal.appendChild(form);
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button"; cancel.addEventListener("click", closeModal);
    var submit = el("button", "primary", "保存");
    submit.type = "button";
    submit.addEventListener("click", async function () {
      var body = bodyInput.value;
      var title = titleInput.value.trim();
      if (!body.trim() && !title) { showToast("标题和正文至少填一项", "error"); return; }
      submit.disabled = true;
      try {
        var payload = { title: title, body: body, record_date: dateInput.value };
        var tags = tagsInput.value.split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean);
        if (tags.length) payload.tags = tags;
        await request("POST", "/api/work-records-create", payload);
        closeModal();
        showToast("随记已保存");
        await loadWorkRecords();
        switchView("notes");
      } catch (error) { handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    actions.appendChild(cancel); actions.appendChild(submit);
    modal.appendChild(actions);
  });
}

async function openNoteEditModal(record) {
  openModal(function (modal) {
    modal.appendChild(el("h2", null, "编辑随记"));
    var form = el("div", "od-form");
    var titleInput = textInput("od-note-title");
    titleInput.value = record.title || "";
    form.appendChild(fieldRow("标题", titleInput));
    var bodyInput = el("textarea");
    bodyInput.id = "od-note-body";
    bodyInput.value = record.body || "";
    form.appendChild(fieldRow("正文", bodyInput));
    var dateInput = textInput("od-note-date", "", "date");
    dateInput.value = record.record_date || "";
    form.appendChild(fieldRow("日期", dateInput));
    var categoryInput = textInput("od-note-category");
    categoryInput.value = record.category || "";
    form.appendChild(fieldRow("分类", categoryInput));
    var tagsInput = textInput("od-note-tags");
    tagsInput.value = (record.tags || []).join(", ");
    form.appendChild(fieldRow("标签", tagsInput));
    modal.appendChild(form);
    var actions = el("div", "od-modal-actions");
    var cancel = el("button", null, "取消");
    cancel.type = "button"; cancel.addEventListener("click", closeModal);
    var submit = el("button", "primary", "保存");
    submit.type = "button";
    submit.addEventListener("click", async function () {
      submit.disabled = true;
      try {
        var tags = tagsInput.value.split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean);
        await request("POST", "/api/work-records/" + encodeURIComponent(record.id) + "/update", {
          title: titleInput.value.trim(),
          body: bodyInput.value,
          record_date: dateInput.value,
          category: categoryInput.value.trim(),
          tags: tags,
          expected_sha256: record.sha256
        });
        closeModal();
        showToast("随记已保存");
        await loadWorkRecords();
        var fresh = await request("GET", "/api/work-records/" + encodeURIComponent(record.id));
        showWorkRecord(fresh.record);
      } catch (error) { handleWriteError(error); }
      finally { submit.disabled = false; }
    });
    actions.appendChild(cancel); actions.appendChild(submit);
    modal.appendChild(actions);
  });
}

function deleteWorkRecord(record) {
  confirmDialog("把随记「" + (record.title || record.id) + "」移入回收站？", async function () {
    try {
      await request("POST", "/api/work-records/" + encodeURIComponent(record.id) + "/delete", {
        expected_sha256: record.sha256
      });
      showToast("已移入回收站");
      $("worklog-detail").textContent = "";
      state.activeDetail = null;
      await loadWorkRecords();
    } catch (error) { handleWriteError(error); }
  });
}

  boot();
})();

  // ---- 内联 Markdown 渲染（零依赖，覆盖常用语法；输出前先转义 HTML） ----

  function escapeHtml(text) {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderInlineMarkdown(text) {
    var escaped = escapeHtml(text);
    // 行内代码（先保护，避免内部被二次替换）
    var codeParts = [];
    escaped = escaped.replace(/\`([^\`]+)\`/g, function (_, code) {
      codeParts.push("<code class=\"md-code\">" + code + "</code>");
      return "\u0000CODE" + (codeParts.length - 1) + "\u0000";
    });
    // 图片先于链接
    escaped = escaped.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (_, alt, src) {
      return '<img class="md-img" alt="' + alt + '" src="' + src + '">';
    });
    escaped = escaped.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, href) {
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    });
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    escaped = escaped.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
    escaped = escaped.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    escaped = escaped.replace(/\u0000CODE(\d+)\u0000/g, function (_, i) { return codeParts[Number(i)]; });
    return escaped;
  }

  function renderMarkdown(text) {
    var lines = String(text || "").split("\n");
    var html = [];
    var inCode = false;
    var codeBuffer = [];
    var listMode = null; // "ul" | "ol"
    var tableBuffer = [];

    function closeList() {
      if (listMode) { html.push("</" + listMode + ">"); listMode = null; }
    }
    function closeTable() {
      if (!tableBuffer.length) return;
      var rows = tableBuffer.slice();
      tableBuffer = [];
      if (rows.length >= 2 && /^\s*\|?[\s:|-]+\|?\s*$/.test(rows[1])) {
        var header = rows[0].replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|");
        var bodyRows = rows.slice(2);
        var out = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        header.forEach(function (cell) { out += "<th>" + renderInlineMarkdown(cell.trim()) + "</th>"; });
        out += "</tr></thead><tbody>";
        bodyRows.forEach(function (row) {
          var cells = row.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|");
          out += "<tr>";
          cells.forEach(function (cell) { out += "<td>" + renderInlineMarkdown(cell.trim()) + "</td>"; });
          out += "</tr>";
        });
        out += "</tbody></table></div>";
        html.push(out);
      } else {
        rows.forEach(function (row) { html.push("<p>" + renderInlineMarkdown(row) + "</p>"); });
      }
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fence = line.match(/^\`\`\`\s*(\S*)\s*$/);
      if (fence) {
        if (inCode) {
          html.push('<pre class="md-pre"><code>' + escapeHtml(codeBuffer.join("\n")) + "</code></pre>");
          codeBuffer = [];
          inCode = false;
        } else {
          closeList(); closeTable();
          inCode = true;
        }
        continue;
      }
      if (inCode) { codeBuffer.push(line); continue; }

      if (/^\s*$/.test(line)) { closeList(); closeTable(); continue; }

      var heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList(); closeTable();
        var level = Math.min(heading[1].length + 1, 5);
        html.push("<h" + level + ' class="md-h">' + renderInlineMarkdown(heading[2]) + "</h" + level + ">");
        continue;
      }
      var hr = line.match(/^\s*([-*_])\s*\1\s*\1[\s\1]*$/);
      if (hr) { closeList(); closeTable(); html.push('<hr class="md-hr">'); continue; }
      var quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        closeList(); closeTable();
        html.push('<blockquote class="md-quote">' + renderInlineMarkdown(quote[1]) + "</blockquote>");
        continue;
      }
      var ul = line.match(/^\s*[-*+]\s+(.*)$/);
      var ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ul || ol) {
        closeTable();
        var mode = ul ? "ul" : "ol";
        if (listMode !== mode) { closeList(); html.push("<" + mode + ' class="md-list">'); listMode = mode; }
        html.push("<li>" + renderInlineMarkdown((ul ? ul[1] : ol[1])) + "</li>");
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        closeList();
        tableBuffer.push(line);
        continue;
      }
      closeList(); closeTable();
      html.push("<p>" + renderInlineMarkdown(line) + "</p>");
    }
    if (inCode) html.push('<pre class="md-pre"><code>' + escapeHtml(codeBuffer.join("\n")) + "</code></pre>");
    closeList(); closeTable();
    return html.join("");
  }

