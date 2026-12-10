(() => {
  if (window.__COFORM_STATIC_MOCK_INSTALLED__) return;
  window.__COFORM_STATIC_MOCK_INSTALLED__ = true;

  const nativeFetch = window.fetch.bind(window);
  const STORAGE_KEY = "coform-static-demo-state-v1";

  // Ensure hash-based routing is active cleanly even when hosted under /<repo>/ subpath
  try {
    if (!window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search + "#/");
    }
    if (!window.localStorage.getItem("coform-advanced-mode")) {
      window.localStorage.setItem("coform-advanced-mode", "0");
    }
  } catch {}

  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const nowIso = () => new Date().toISOString();
  const makeId = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  const jsonRes = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });

  const sseRes = (events, delayMs = 28) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        let idx = 0;
        const pushNext = () => {
          if (idx >= events.length) {
            try {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } catch {}
            return;
          }
          const ev = events[idx++];
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
          } catch {}
          window.setTimeout(pushNext, delayMs);
        };
        window.setTimeout(pushNext, 16);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  };

  // --- Live EventSource & benign WebSocket shims ---
  const liveEventSources = new Set();
  function emitLiveFrame(frame) {
    const payload = JSON.stringify(frame);
    for (const es of liveEventSources) {
      if (es.readyState !== 1) continue;
      const ev = new MessageEvent("message", { data: payload, lastEventId: frame.cursor || "" });
      try {
        es.onmessage?.(ev);
        es._dispatch("message", ev);
      } catch {}
    }
  }

  class MockEventSource {
    constructor(url) {
      this.url = String(url || "");
      this.readyState = 0;
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      this._listeners = new Map();
      liveEventSources.add(this);
      this._openTimer = window.setTimeout(() => {
        if (this.readyState === 2) return;
        this.readyState = 1;
        const openEv = new Event("open");
        try {
          this.onopen?.(openEv);
          this._dispatch("open", openEv);
        } catch {}
        emitPingTo(this);
      }, 20);
      this._pingInterval = window.setInterval(() => {
        if (this.readyState === 1) emitPingTo(this);
      }, 20000);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    _dispatch(type, ev) {
      const set = this._listeners.get(type);
      if (!set) return;
      for (const fn of set) {
        try {
          if (typeof fn === "function") fn.call(this, ev);
          else if (fn && typeof fn.handleEvent === "function") fn.handleEvent(ev);
        } catch {}
      }
    }
    close() {
      this.readyState = 2;
      window.clearTimeout(this._openTimer);
      window.clearInterval(this._pingInterval);
      liveEventSources.delete(this);
    }
  }
  function emitPingTo(es) {
    const pingEv = new MessageEvent("message", {
      data: JSON.stringify({ kind: "ping", cursor: "static-1" }),
      lastEventId: "static-1",
    });
    try {
      es.onmessage?.(pingEv);
      es._dispatch("message", pingEv);
    } catch {}
  }
  MockEventSource.CONNECTING = 0;
  MockEventSource.OPEN = 1;
  MockEventSource.CLOSED = 2;
  window.EventSource = MockEventSource;

  class MockWebSocket {
    constructor(url) {
      this.url = String(url || "");
      this.readyState = 3; // CLOSED cleanly in static web showcase
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      window.setTimeout(() => {
        try {
          this.onclose?.(new CloseEvent("close", { wasClean: true, code: 1000 }));
        } catch {}
      }, 30);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  MockWebSocket.CONNECTING = 0;
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSING = 2;
  MockWebSocket.CLOSED = 3;
  window.WebSocket = MockWebSocket;

  // --- Data store + localStorage overlay (split loaders for fast first paint) ---
  let corePromise = null;
  let botsPromise = null;
  let wsPromise = null;
  let flowDetailsPromise = null;
  let coreData = null;
  let botsData = null;
  let wsData = null;
  let flowDetailsData = null;
  const threadCache = new Map();
  const botDetailCache = new Map();

  let dynamicStates = {}; // key: `${groupId}:${threadId}`
  let study1States = {}; // key: condition
  let wsOverrides = {}; // mutated tasks/flows/agents/homeSessions/knowledge/marketplace/settings
  let savedOverlayCache = null;

  function readSavedOverlay() {
    if (savedOverlayCache) return savedOverlayCache;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return (savedOverlayCache = {});
      const parsed = JSON.parse(raw);
      return (savedOverlayCache = parsed && typeof parsed === "object" ? parsed : {});
    } catch {
      return (savedOverlayCache = {});
    }
  }

  function saveOverlay() {
    const next = { dynamicStates, study1States, wsOverrides };
    savedOverlayCache = next;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }

  window.__coformResetDemoState = () => {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {}
    window.location.reload();
  };

  async function ensureCore() {
    if (corePromise) return corePromise;
    corePromise = (async () => {
      const resp = await nativeFetch("./mock-data/core.json");
      coreData = await resp.json();

      // Initialize study1States from snapshot
      const s1 = coreData.study1 || {};
      for (const cond of ["single", "fixed-dag", "dynamic"]) {
        if (s1[cond]) study1States[cond] = clone(s1[cond]);
      }

      const overlay = readSavedOverlay();
      if (overlay.study1States && typeof overlay.study1States === "object") {
        for (const cond of ["single", "fixed-dag", "dynamic"]) {
          if (overlay.study1States[cond]) {
            study1States[cond] = { ...study1States[cond], ...overlay.study1States[cond] };
          }
        }
      }
      return coreData;
    })();
    return corePromise;
  }

  async function ensureBots() {
    if (botsPromise) return botsPromise;
    botsPromise = (async () => {
      const [core, botsResp] = await Promise.all([
        ensureCore(),
        nativeFetch("./mock-data/bots.json"),
      ]);
      botsData = await botsResp.json();

      const gDetails = core.groupDetails || {};
      for (const [gid, det] of Object.entries(gDetails)) {
        const group = (botsData.groups || []).find((g) => g.id === gid);
        const tid = group?.threadId;
        const st = det?.process_state?.state || det?.process_state;
        if (gid && tid && st) {
          dynamicStates[`${gid}:${tid}`] = clone(st);
        }
      }

      const overlay = readSavedOverlay();
      if (overlay.dynamicStates && typeof overlay.dynamicStates === "object") {
        dynamicStates = { ...dynamicStates, ...overlay.dynamicStates };
      }
      return botsData;
    })();
    return botsPromise;
  }

  function applyWsOverrides() {
    if (!wsData || !wsOverrides) return;
    const keys = [
      "teams",
      "flows",
      "agents",
      "tasks",
      "knowledgeBases",
      "marketplace",
      "homeSessions",
      "globalVariables",
      "dbProviders",
      "a2aSettings",
      "mcpClientSettings",
      "shortcuts",
      "activatedInstanceIds",
    ];
    for (const k of keys) {
      if (wsOverrides[k] !== undefined) {
        wsData.bootstrap[k] = clone(wsOverrides[k]);
      }
    }
    if (flowDetailsData && wsOverrides.flowDetails !== undefined) {
      flowDetailsData = clone(wsOverrides.flowDetails);
      wsData.flowDetails = flowDetailsData;
    }
  }

  async function ensureWorkspace() {
    if (wsPromise) return wsPromise;
    wsPromise = (async () => {
      const wsResp = await nativeFetch("./mock-data/workspace.json");
      wsData = await wsResp.json();
      if (flowDetailsData) wsData.flowDetails = flowDetailsData;
      const overlay = readSavedOverlay();
      if (overlay.wsOverrides && typeof overlay.wsOverrides === "object") {
        wsOverrides = overlay.wsOverrides;
        applyWsOverrides();
      }
      return wsData;
    })();
    return wsPromise;
  }

  async function ensureFlowDetails() {
    if (flowDetailsPromise) return flowDetailsPromise;
    flowDetailsPromise = (async () => {
      const [ws, fdResp] = await Promise.all([
        ensureWorkspace(),
        nativeFetch("./mock-data/flow-details.json"),
      ]);
      flowDetailsData = await fdResp.json();
      const overlay = readSavedOverlay();
      if (overlay.wsOverrides?.flowDetails !== undefined) {
        wsOverrides.flowDetails = overlay.wsOverrides.flowDetails;
        flowDetailsData = clone(wsOverrides.flowDetails);
      }
      ws.flowDetails = flowDetailsData;
      return flowDetailsData;
    })();
    return flowDetailsPromise;
  }

  // Warm background slices shortly after initial interactive boot without blocking paint
  window.setTimeout(() => {
    ensureWorkspace().catch(() => {});
    ensureBots().catch(() => {});
  }, 1200);
  window.setTimeout(() => {
    ensureFlowDetails().catch(() => {});
  }, 3500);

  async function loadThread(threadId) {
    if (threadCache.has(threadId)) return threadCache.get(threadId);
    try {
      const resp = await nativeFetch(`./mock-data/threads/${encodeURIComponent(threadId)}.json`);
      if (resp.ok) {
        const data = await resp.json();
        threadCache.set(threadId, data);
        return data;
      }
    } catch {}
    // Fallback to initial bots/groups slice
    await ensureBots();
    const owner = [...(botsData?.bots || []), ...(botsData?.groups || [])].find((o) => o.threadId === threadId);
    const fallback = {
      messages: clone(owner?.messages || []),
      hasMore: false,
      activeLeafId: owner?.activeLeafId ?? null,
    };
    threadCache.set(threadId, fallback);
    return fallback;
  }

  async function loadBotDetail(botId) {
    if (botDetailCache.has(botId)) return botDetailCache.get(botId);
    try {
      const resp = await nativeFetch(`./mock-data/bot_details/${encodeURIComponent(botId)}.json`);
      if (resp.ok) {
        const data = await resp.json();
        botDetailCache.set(botId, data);
        return data;
      }
    } catch {}
    const empty = { overview: {}, soul: { soul: "" }, skills: { skills: [], staged: [] }, history: { rows: [] }, memory: {} };
    botDetailCache.set(botId, empty);
    return empty;
  }

  function computeStudy1Metrics(trials, responses) {
    let completedTrials = 0;
    let caCount = 0;
    let cairCount = 0;
    let iaCount = 0;
    let csrCount = 0;
    for (const tr of trials || []) {
      const resp = (responses || {})[tr.id];
      if (!resp || !resp.preDecision || !resp.postDecision) continue;
      completedTrials += 1;
      const preCorrect = resp.preDecision === tr.groundTruth;
      const aiCorrect = tr.aiAdvice === tr.groundTruth;
      const postCorrect = resp.postDecision === tr.groundTruth;
      if (!preCorrect && aiCorrect) {
        caCount += 1;
        if (postCorrect) cairCount += 1;
      } else if (preCorrect && !aiCorrect) {
        iaCount += 1;
        if (postCorrect) csrCount += 1;
      }
    }
    return {
      completedTrials,
      totalTrials: (trials || []).length,
      caCount,
      cairCount,
      iaCount,
      csrCount,
      rair: caCount > 0 ? Number((cairCount / caCount).toFixed(3)) : null,
      rsr: iaCount > 0 ? Number((csrCount / iaCount).toFixed(3)) : null,
    };
  }

  function buildStudy1Payload(cond) {
    const key = ["single", "fixed-dag", "dynamic"].includes(cond) ? cond : "single";
    const base = coreData.study1[key] || coreData.study1.single;
    const st = study1States[key] || clone(base);
    const trials = clone(base.trials || []);
    return {
      ...clone(st),
      condition: key,
      trials,
      metrics: computeStudy1Metrics(trials, st.responses || {}),
      processSummary: clone(base.processSummary),
    };
  }

  function defaultDynamicThreadState() {
    return {
      workMode: "daily",
      mode: "sequential",
      decisions: {},
      comprehensionAnswers: {},
      interactionLogs: [],
    };
  }

  function workModeLabel(wm) {
    if (wm === "study1") return "研究一实验（同模式测评）";
    if (wm === "study2") return "研究二实验（过程呈现对照 + HITL）";
    return "日常模式";
  }

  function computeDashboard() {
    const boot = wsData.bootstrap;
    const tasks = boot.tasks || [];
    const agents = boot.agents || [];
    const staticAgents = agents.filter((a) => a.origin === "static").length;
    const dynamicAgents = agents.filter((a) => a.origin !== "static").length;
    const activeTasks = tasks.filter((t) => t.status !== "done").length;
    const completedTasks = tasks.filter((t) => t.status === "done").length;
    return {
      ...(wsData.dashboard || {}),
      summary: {
        ...(wsData.dashboard?.summary || {}),
        totalAgents: agents.length,
        staticAgents,
        dynamicAgents,
        totalTeams: (boot.teams || []).length,
        totalFlows: (boot.flows || []).length,
        totalKnowledgeBases: (boot.knowledgeBases || []).length,
        activeTasks,
        completedTasks,
      },
      recentTeams: clone((boot.teams || []).slice(0, 5)),
      recentTasks: clone(tasks.slice(0, 8)),
      recentLogs: clone(boot.consoleLogs || []),
    };
  }

  async function readJsonBody(init) {
    if (!init || !init.body) return {};
    if (typeof init.body === "string") {
      try {
        return JSON.parse(init.body);
      } catch {
        return {};
      }
    }
    return {};
  }

  async function handleApi(urlStr, init = {}) {
    const url = new URL(urlStr, window.location.origin);
    const path = url.pathname.replace(/^\/+/, "/");
    const method = (init.method || "GET").toUpperCase();

    // Redirect attachment fetches cleanly to static ./attachments/<file>
    const attMatch = path.match(/^\/api\/attachments\/(.+)$/);
    if (attMatch && method === "GET") {
      return nativeFetch(`./attachments/${attMatch[1]}`);
    }

    // Core boot & Study1 metadata only require small core.json (94 KB)
    await ensureCore();

    // --- Boot / Auth / Metadata ---
    if (path === "/.well-known/coform/environment" && method === "GET") return jsonRes(coreData.environment);
    if (path === "/api/auth/session" && method === "GET") return jsonRes(coreData.authSession);
    if (path === "/api/brand" && method === "GET") return jsonRes(coreData.brand);
    if (path === "/api/edition" && method === "GET") return jsonRes(coreData.edition);
    if (path === "/api/config") {
      if (method === "GET") return jsonRes(coreData.config);
      const patch = await readJsonBody(init);
      coreData.config = { ...coreData.config, ...patch };
      return jsonRes(coreData.config);
    }
    if (path === "/api/me") return jsonRes({ error: "not found" }, 404);
    if (path === "/api/skills-library") return jsonRes({ error: "skills library is not enabled" }, 404);
    if (path === "/api/instances" && method === "GET") return jsonRes(coreData.instances);
    if (path === "/api/instances/quotas" && method === "GET") return jsonRes({ quotas: {} });
    if (/^\/api\/instances\/[^/]+\/check$/.test(path) && method === "POST") return jsonRes({ ok: true });
    if (path === "/api/sidebar-sections" && method === "GET") return jsonRes(coreData.sidebarSections);
    if (path === "/api/org-library" && method === "GET") return jsonRes(coreData.orgLibrary);
    if (path === "/api/bot-defaults" && method === "GET") return jsonRes(coreData.botDefaults);
    if (path === "/api/bot-presets" && method === "GET") return jsonRes(coreData.botPresets);
    if (path === "/api/inbox" && method === "GET") return jsonRes(coreData.inbox);
    if (path === "/api/notifications" && method === "GET") return jsonRes(coreData.notifications);
    if (/^\/api\/notifications\/(read-all|[^/]+\/read)$/.test(path) && method === "POST") return jsonRes({ ok: true });
    if (path === "/api/routines" && method === "GET") return jsonRes(coreData.routines);
    if (path === "/api/webhooks" && method === "GET") return jsonRes(coreData.webhooks);
    if (path === "/api/mcp/servers" && method === "GET") return jsonRes(coreData.mcpServers);
    if (path === "/api/connectors/catalog" && method === "GET") return jsonRes(coreData.connectorsCatalog);
    if (path === "/api/connectors/connected" && method === "GET") return jsonRes(coreData.connectorsConnected);
    if (path === "/api/calendar-calls" && method === "GET") return jsonRes({ calls: [] });
    if (path === "/api/presence/active" || path === "/api/telemetry" || path === "/api/usage") return jsonRes({ ok: true });

    // --- Study 1 Benchmark ---
    if (path === "/api/study1-benchmark/bootstrap" && method === "GET") {
      return jsonRes(buildStudy1Payload(url.searchParams.get("condition") || "single"));
    }
    if (path.startsWith("/api/study1-benchmark/") && method === "POST") {
      const action = path.slice("/api/study1-benchmark/".length);
      const body = await readJsonBody(init);
      const cond = ["single", "fixed-dag", "dynamic"].includes(body.condition || url.searchParams.get("condition"))
        ? body.condition || url.searchParams.get("condition")
        : "single";
      const st = study1States[cond] || clone(coreData.study1[cond] || coreData.study1.single);
      const trials = st.trials || coreData.study1.single.trials || [];
      if (action === "config") {
        if (typeof body.experimentActive === "boolean") st.experimentActive = body.experimentActive;
        if (typeof body.drawerOpen === "boolean") st.drawerOpen = body.drawerOpen;
        if (["pretest", "ideation", "scales", "benchmark"].includes(body.activeStage)) st.activeStage = body.activeStage;
        if (typeof body.activeTrialIndex === "number" && body.activeTrialIndex >= 0 && body.activeTrialIndex < trials.length) {
          st.activeTrialIndex = body.activeTrialIndex;
        }
      } else if (action === "pretest") {
        st.pretest = {
          designYears: typeof body.designYears === "number" ? body.designYears : st.pretest?.designYears ?? 3,
          aiLiteracyRatings: body.aiLiteracyRatings || st.pretest?.aiLiteracyRatings || {},
          t0TrustRatings: body.t0TrustRatings || st.pretest?.t0TrustRatings || {},
          submittedAt: Date.now(),
        };
      } else if (action === "scales") {
        st.scales = {
          understandabilityRatings: body.understandabilityRatings || st.scales?.understandabilityRatings || {},
          agencyRatings: body.agencyRatings || st.scales?.agencyRatings || {},
          t1TrustRatings: body.t1TrustRatings || st.scales?.t1TrustRatings || {},
          submittedAt: Date.now(),
        };
      } else if (action === "trial-pre") {
        const trialId = String(body.trialId || "").trim();
        const idx = trials.findIndex((t) => t.id === trialId);
        if (idx < 0 || !["pass", "fail"].includes(body.preDecision)) {
          return jsonRes({ error: "invalid trialId or preDecision" }, 400);
        }
        const now = Date.now();
        const prev = (st.responses || {})[trialId] || {};
        st.responses = {
          ...(st.responses || {}),
          [trialId]: {
            ...prev,
            trialId,
            preDecision: body.preDecision,
            preSubmittedAt: now,
            aiRevealedAt: now,
          },
        };
        st.activeTrialIndex = idx;
      } else if (action === "trial-post") {
        const trialId = String(body.trialId || "").trim();
        const idx = trials.findIndex((t) => t.id === trialId);
        const existing = (st.responses || {})[trialId];
        if (idx < 0 || !["pass", "fail"].includes(body.postDecision)) {
          return jsonRes({ error: "invalid trialId or postDecision" }, 400);
        }
        if (!existing?.preDecision) {
          return jsonRes({ error: "Initial independent judgment (D_pre) must be locked first" }, 409);
        }
        st.responses = {
          ...st.responses,
          [trialId]: {
            ...existing,
            postDecision: body.postDecision,
            rationale: typeof body.rationale === "string" ? body.rationale.trim() : existing.rationale,
            postSubmittedAt: Date.now(),
          },
        };
        st.activeTrialIndex = idx;
      } else if (action === "reset") {
        const base = clone(coreData.study1[cond] || coreData.study1.single);
        base.responses = {};
        base.activeStage = "pretest";
        base.activeTrialIndex = 0;
        if (base.pretest) delete base.pretest.submittedAt;
        if (base.scales) delete base.scales.submittedAt;
        study1States[cond] = base;
        saveOverlay();
        return jsonRes({ ok: true, payload: buildStudy1Payload(cond) });
      }
      study1States[cond] = st;
      saveOverlay();
      return jsonRes({ ok: true, payload: buildStudy1Payload(cond) });
    }

    // --- Study 2 Dynamic Process ---
    const dynMatch = path.match(/^\/api\/groups\/([\w-]+)\/process-(state|work-mode|mode|decision|comprehension|locate|reset)$/);
    if (dynMatch) {
      await ensureBots();
      const gid = dynMatch[1];
      const action = dynMatch[2];
      const group = (botsData.groups || []).find((g) => g.id === gid);
      if (!group) return jsonRes({ error: "no such room" }, 404);

      const body = method === "GET" ? {} : await readJsonBody(init);
      const threadId = String((method === "GET" ? url.searchParams.get("threadId") : body.threadId) || group.threadId).trim();
      const key = `${gid}:${threadId}`;

      if (action === "state" && method === "GET") {
        const st = dynamicStates[key] || defaultDynamicThreadState();
        return jsonRes({ ok: true, groupId: gid, threadId, state: clone(st) });
      }
      if (method === "POST") {
        const current = clone(dynamicStates[key] || defaultDynamicThreadState());
        const now = Date.now();
        if (action === "work-mode") {
          const wm = ["study1", "study2"].includes(body.workMode) ? body.workMode : "daily";
          current.workMode = wm;
          current.interactionLogs.push({ at: now, event: "work_mode_switch", mode: wm, detail: `切换至${workModeLabel(wm)}` });
        } else if (action === "mode") {
          const mode = body.mode === "structured" ? "structured" : "sequential";
          current.mode = mode;
          current.interactionLogs.push({
            at: now,
            event: "mode_switch",
            mode,
            detail: `切换至${mode === "structured" ? "结构化过程呈现" : "常规时序呈现"}`,
          });
        } else if (action === "decision") {
          const checkpointId = String(body.checkpointId || "").trim();
          const selectedOptionId = String(body.selectedOptionId || "").trim();
          const selectedOptionLabel = String(body.selectedOptionLabel || selectedOptionId).trim();
          const mode = body.mode === "sequential" ? "sequential" : "structured";
          const rec = {
            checkpointId,
            selectedOptionId,
            selectedOptionLabel,
            ...(body.selectedCandidateId ? { selectedCandidateId: body.selectedCandidateId } : {}),
            ...(body.selectedCandidateName ? { selectedCandidateName: body.selectedCandidateName } : {}),
            ...(body.selectedCandidateImageUrl ? { selectedCandidateImageUrl: body.selectedCandidateImageUrl } : {}),
            ...(body.selectedCandidateAttachmentPath ? { selectedCandidateAttachmentPath: body.selectedCandidateAttachmentPath } : {}),
            feedback: String(body.feedback || "").trim(),
            mode,
            decidedAt: now,
          };
          current.decisions[checkpointId] = rec;
          current.interactionLogs.push({
            at: now,
            event: "hitl_decision",
            mode,
            detail: body.selectedCandidateName
              ? `${checkpointId}: ${selectedOptionLabel} [${body.selectedCandidateName}]`
              : `${checkpointId}: ${selectedOptionLabel}`,
          });
        } else if (action === "comprehension") {
          const qid = String(body.questionId || "").trim();
          const ans = String(body.answer || "").trim();
          const mode = body.mode === "structured" ? "structured" : current.mode;
          const elapsedSec = Math.max(0, Math.round(Number(body.elapsedSec) || 0));
          const locateClicks = Math.max(0, Math.round(Number(body.locateClicks) || 0));
          current.comprehensionAnswers[qid] = {
            questionId: qid,
            answer: ans,
            mode,
            elapsedSec,
            locateClicks,
            submittedAt: now,
          };
          current.interactionLogs.push({
            at: now,
            event: "comprehension_submit",
            mode,
            detail: `${qid} (${elapsedSec}s)`,
          });
        } else if (action === "locate") {
          const qid = String(body.questionId || "").trim();
          const mid = String(body.messageId || "").trim();
          const mode = body.mode === "structured" ? "structured" : current.mode;
          current.interactionLogs.push({
            at: now,
            event: "evidence_locate",
            mode,
            detail: mid ? `${qid} -> ${mid}` : qid || "locate",
          });
        } else if (action === "reset") {
          const fresh = defaultDynamicThreadState();
          dynamicStates[key] = fresh;
          saveOverlay();
          return jsonRes({ ok: true, groupId: gid, threadId, state: clone(fresh) });
        }
        dynamicStates[key] = current;
        saveOverlay();
        return jsonRes({ ok: true, groupId: gid, threadId, state: clone(current) });
      }
    }

    // --- Bots, Groups, Threads ---
    if (path === "/api/bots" && method === "GET") {
      await ensureBots();
      const msgParam = url.searchParams.get("messages");
      const limit = msgParam !== null ? Math.max(0, parseInt(msgParam, 10) || 0) : null;
      const out = clone(botsData);
      if (limit !== null) {
        for (const b of out.bots || []) {
          if (Array.isArray(b.messages) && b.messages.length > limit) {
            b.messages = b.messages.slice(-limit);
            b.hasMore = true;
          }
        }
        for (const g of out.groups || []) {
          if (Array.isArray(g.messages) && g.messages.length > limit) {
            g.messages = g.messages.slice(-limit);
            g.hasMore = true;
          }
        }
      }
      return jsonRes(out);
    }

    const threadMsgMatch = path.match(/^\/api\/threads\/([\w-]+)\/messages$/);
    if (threadMsgMatch && method === "GET") {
      const tid = threadMsgMatch[1];
      const tdata = await loadThread(tid);
      const msgs = tdata.messages || [];
      const limit = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
      const before = url.searchParams.get("before");
      const around = url.searchParams.get("around");
      if (around) {
        const idx = msgs.findIndex((m) => m.id === around);
        if (idx < 0) return jsonRes({ error: "no such message" }, 404);
        const half = Math.floor(limit / 2);
        const start = Math.max(0, idx - half);
        const end = Math.min(msgs.length, start + limit);
        return jsonRes({
          messages: clone(msgs.slice(start, end)),
          hasMore: start > 0,
          activeLeafId: tdata.activeLeafId ?? null,
        });
      }
      let endIdx = msgs.length;
      if (before) {
        const idx = msgs.findIndex((m) => m.id === before);
        if (idx < 0) return jsonRes({ error: "no such message" }, 404);
        endIdx = idx;
      }
      const startIdx = Math.max(0, endIdx - limit);
      return jsonRes({
        messages: clone(msgs.slice(startIdx, endIdx)),
        hasMore: startIdx > 0,
        activeLeafId: tdata.activeLeafId ?? null,
      });
    }

    const botSubMatch = path.match(/^\/api\/bots\/([\w-]+)(?:\/(overview|soul|skills|skills-library|tasks|history|memory|read|messages|profile))?$/);
    if (botSubMatch) {
      await ensureBots();
      const bid = botSubMatch[1];
      const sub = botSubMatch[2] || "";
      if (!sub && method === "PATCH") {
        const patch = await readJsonBody(init);
        const idx = (botsData.bots || []).findIndex((b) => b.id === bid);
        if (idx >= 0) {
          botsData.bots[idx] = { ...botsData.bots[idx], ...patch };
          return jsonRes({ ok: true, bot: clone(botsData.bots[idx]) });
        }
        return jsonRes({ ok: true });
      }
      if (sub === "read" && method === "POST") {
        const b = (botsData.bots || []).find((x) => x.id === bid);
        if (b) b.unread = false;
        return jsonRes({ ok: true });
      }
      if (sub === "messages" && method === "POST") {
        const body = await readJsonBody(init);
        const bot = (botsData.bots || []).find((x) => x.id === bid);
        const threadId = String(body.threadId || bot?.threadId || "");
        const userMsg = {
          id: makeId("msg"),
          sendId: body.sendId,
          role: "user",
          kind: "text",
          text: String(body.text || ""),
          at: Date.now(),
        };
        const noticeMsg = {
          id: makeId("msg"),
          role: "bot",
          kind: "text",
          text: `【静态交互演示说明】已记录您的输入（仅保存在当前浏览器会话内）。本网页为答辩静态交互快照版本，已完整载入全部智能体配置与真实历史记录；实时大模型推理需连接本地 CoForm 服务后端。`,
          at: Date.now() + 30,
          from: { id: bid, name: bot?.name || "智能体" },
        };
        const td = await loadThread(threadId);
        td.messages.push(userMsg, noticeMsg);
        window.setTimeout(() => {
          emitLiveFrame({ kind: "message", threadId, message: noticeMsg });
        }, 120);
        return jsonRes({ ok: true, threadId, message: userMsg });
      }
      if (method === "GET" && sub) {
        const det = await loadBotDetail(bid);
        if (sub === "skills-library") return jsonRes({ skills: [] });
        if (sub === "tasks") {
          const b = (botsData.bots || []).find((x) => x.id === bid);
          return jsonRes({ tasks: clone(b?.tasks || []) });
        }
        return jsonRes(clone(det[sub] || {}));
      }
      if ((sub === "soul" || sub === "skills" || sub === "profile") && (method === "POST" || method === "PATCH" || method === "PUT")) {
        const patch = await readJsonBody(init);
        const det = await loadBotDetail(bid);
        det[sub] = { ...(det[sub] || {}), ...patch };
        return jsonRes({ ok: true, ...clone(det[sub]) });
      }
    }

    const grpReadMatch = path.match(/^\/api\/groups\/([\w-]+)\/read$/);
    if (grpReadMatch && method === "POST") {
      await ensureBots();
      const g = (botsData.groups || []).find((x) => x.id === grpReadMatch[1]);
      if (g) g.unread = false;
      return jsonRes({ ok: true });
    }

    const grpTasksMatch = path.match(/^\/api\/groups\/([\w-]+)\/tasks$/);
    if (grpTasksMatch && method === "GET") {
      return jsonRes(clone(coreData.groupDetails?.[grpTasksMatch[1]]?.tasks || { tasks: [] }));
    }

    const grpMsgMatch = path.match(/^\/api\/groups\/([\w-]+)\/messages$/);
    if (grpMsgMatch && method === "POST") {
      await ensureBots();
      const gid = grpMsgMatch[1];
      const group = (botsData.groups || []).find((x) => x.id === gid);
      const body = await readJsonBody(init);
      const threadId = String(body.threadId || group?.threadId || "");
      const chiefBot = (botsData.bots || []).find((b) => b.chiefOfStaff || b.name === "CoForm") || botsData.bots?.[0];
      const userMsg = {
        id: makeId("msg"),
        sendId: body.sendId,
        role: "user",
        kind: "text",
        text: String(body.text || ""),
        at: Date.now(),
        from: { name: "设计师" },
      };
      const noticeMsg = {
        id: makeId("msg"),
        role: "bot",
        kind: "text",
        text: "【静态交互演示说明】审批指令已记录在当前浏览器会话中。实时多智能体自主协同推演需要连接本机或云端 CoForm 后端服务；您仍可自由切换「常规时序呈现 / 五维结构化过程呈现」、展开过程原文、操作研究一量表试次与研究二理解溯源。",
        at: Date.now() + 40,
        from: { id: chiefBot?.id || "coform", name: chiefBot?.name || "CoForm" },
      };
      const td = await loadThread(threadId);
      td.messages.push(userMsg, noticeMsg);
      window.setTimeout(() => {
        emitLiveFrame({ kind: "message", threadId, message: noticeMsg });
      }, 150);
      return jsonRes({ ok: true, threadId, message: userMsg });
    }

    // --- Workspace Shell Endpoints ---
    if (path.startsWith("/api/workspace/")) {
      await ensureWorkspace();
    }
    if (path === "/api/workspace/bootstrap" && method === "GET") {
      return jsonRes(clone(wsData.bootstrap));
    }
    if (path === "/api/workspace/dashboard" && method === "GET") {
      return jsonRes(computeDashboard());
    }
    if (path === "/api/workspace/settings") {
      if (method === "GET") {
        const s = clone(wsData.settings);
        s.activatedInstanceIds = clone(wsData.bootstrap.activatedInstanceIds);
        s.shortcuts = clone(wsData.bootstrap.shortcuts);
        return jsonRes(s);
      }
      if (method === "PATCH") {
        await ensureBots();
        const patch = await readJsonBody(init);
        const cur = new Set(wsData.bootstrap.activatedInstanceIds || []);
        if (Array.isArray(patch.activatedInstanceIds)) {
          wsData.bootstrap.activatedInstanceIds = patch.activatedInstanceIds;
        } else {
          if (patch.activateInstanceId) cur.add(patch.activateInstanceId);
          if (patch.deactivateInstanceId) cur.delete(patch.deactivateInstanceId);
          wsData.bootstrap.activatedInstanceIds = [...cur];
        }
        if (patch.shortcuts) wsData.bootstrap.shortcuts = patch.shortcuts;
        if (patch.a2a) wsData.bootstrap.a2aSettings = { ...(wsData.bootstrap.a2aSettings || {}), ...patch.a2a };
        if (patch.mcpClient) wsData.bootstrap.mcpClientSettings = { ...(wsData.bootstrap.mcpClientSettings || {}), ...patch.mcpClient };
        wsOverrides.activatedInstanceIds = wsData.bootstrap.activatedInstanceIds;
        wsOverrides.shortcuts = wsData.bootstrap.shortcuts;
        wsOverrides.a2aSettings = wsData.bootstrap.a2aSettings;
        wsOverrides.mcpClientSettings = wsData.bootstrap.mcpClientSettings;
        saveOverlay();
        return jsonRes({ activatedInstanceIds: clone(wsData.bootstrap.activatedInstanceIds) });
      }
    }

    // Teams & Flows
    if (path === "/api/workspace/teams") {
      if (method === "GET") return jsonRes({ teams: clone(wsData.bootstrap.teams || []) });
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const team = {
          id: makeId("team"),
          name: body.name || "新建协同团队",
          description: body.description || "",
          status: "active",
          executionMode: "sequential",
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        const flow = {
          id: makeId("flow"),
          teamId: team.id,
          name: `${team.name} 主工作流`,
          description: "",
          is_component: false,
          data: { nodes: [], edges: [] },
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        wsData.bootstrap.teams.push(team);
        wsData.bootstrap.flows.push(flow);
        wsOverrides.teams = wsData.bootstrap.teams;
        wsOverrides.flows = wsData.bootstrap.flows;
        saveOverlay();
        return jsonRes({ team: clone(team), flow: clone(flow) });
      }
    }
    const delTeamMatch = path.match(/^\/api\/workspace\/teams\/([^/]+)$/);
    if (delTeamMatch && method === "DELETE") {
      wsData.bootstrap.teams = wsData.bootstrap.teams.filter((t) => t.id !== delTeamMatch[1]);
      wsOverrides.teams = wsData.bootstrap.teams;
      saveOverlay();
      return jsonRes({ success: true });
    }

    if (path === "/api/workspace/flows") {
      if (method === "GET") {
        const teamId = url.searchParams.get("teamId");
        const flows = teamId
          ? (wsData.bootstrap.flows || []).filter((f) => f.teamId === teamId)
          : wsData.bootstrap.flows || [];
        return jsonRes({ flows: clone(flows) });
      }
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const flow = {
          id: makeId("flow"),
          teamId: body.teamId,
          name: body.name || "新建工作流",
          description: body.description || "",
          is_component: false,
          data: { nodes: [], edges: [] },
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        wsData.bootstrap.flows.push(flow);
        wsOverrides.flows = wsData.bootstrap.flows;
        saveOverlay();
        return jsonRes({ flow: clone(flow) });
      }
    }

    const flowCanvasMatch = path.match(/^\/api\/workspace\/flows\/([^/]+)\/canvas$/);
    if (flowCanvasMatch && method === "PUT") {
      const fid = decodeURIComponent(flowCanvasMatch[1]);
      const body = await readJsonBody(init);
      const flow = (wsData.bootstrap.flows || []).find((f) => f.id === fid);
      if (!flow) return jsonRes({ error: "flow not found" }, 404);
      if (body.name !== undefined) flow.name = body.name;
      if (body.activeMode !== undefined) flow.activeMode = body.activeMode;
      flow.data = {
        ...(flow.data || {}),
        ...(body.nodes !== undefined ? { nodes: body.nodes } : {}),
        ...(body.edges !== undefined ? { edges: body.edges } : {}),
      };
      flow.updated_at = nowIso();
      wsOverrides.flows = wsData.bootstrap.flows;
      saveOverlay();
      return jsonRes({ flow: clone(flow) });
    }

    const flowSessMatch = path.match(/^\/api\/workspace\/flows\/([^/]+)\/sessions(?:\/([^/]+))?$/);
    if (flowSessMatch) {
      await ensureFlowDetails();
      const fid = decodeURIComponent(flowSessMatch[1]);
      const sid = flowSessMatch[2] ? decodeURIComponent(flowSessMatch[2]) : null;
      const det = (wsData.flowDetails[fid] ||= { sessions: { sessions: [] }, traces: { traces: [] } });
      const list = (det.sessions.sessions ||= []);
      if (!sid && method === "GET") return jsonRes({ sessions: clone(list) });
      if (!sid && method === "POST") {
        const body = await readJsonBody(init);
        const sess = {
          id: makeId("fsess"),
          flowId: fid,
          name: body.name || `试运行会话 ${list.length + 1}`,
          messages: [],
          botThreads: {},
          updated_at: nowIso(),
        };
        list.unshift(sess);
        wsOverrides.flowDetails = wsData.flowDetails;
        saveOverlay();
        return jsonRes({ session: clone(sess), sessions: clone(list) });
      }
      if (sid && method === "PATCH") {
        const body = await readJsonBody(init);
        const found = list.find((s) => s.id === sid);
        if (found) found.name = body.name || found.name;
        wsOverrides.flowDetails = wsData.flowDetails;
        saveOverlay();
        return jsonRes({ session: clone(found), sessions: clone(list) });
      }
      if (sid && method === "DELETE") {
        det.sessions.sessions = list.filter((s) => s.id !== sid);
        wsOverrides.flowDetails = wsData.flowDetails;
        saveOverlay();
        return jsonRes({ ok: true, sessions: clone(det.sessions.sessions) });
      }
    }

    const flowTraceMatch = path.match(/^\/api\/workspace\/flows\/([^/]+)\/traces$/);
    if (flowTraceMatch && method === "GET") {
      await ensureFlowDetails();
      const fid = decodeURIComponent(flowTraceMatch[1]);
      return jsonRes({ traces: clone(wsData.flowDetails?.[fid]?.traces?.traces || []) });
    }

    const flowRunMatch = path.match(/^\/api\/workspace\/flows\/([^/]+)\/run$/);
    if (flowRunMatch && method === "POST") {
      return sseRes([
        {
          type: "error",
          error: "当前为纯静态答辩交互网页版本，暂不发起实时 DAG 模型调度。请打开右侧「历史」列表查看已保存的 4 组完整试运行对话及 8 条节点级执行 Trace，或在画布中直接拖拽节点与检查提示词参数。",
        },
      ]);
    }

    // Agents
    if (path === "/api/workspace/agents") {
      if (method === "GET") return jsonRes({ agents: clone(wsData.bootstrap.agents || []) });
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const id = makeId("agent");
        const agent = {
          id,
          name: body.name || "新建智能体",
          title: body.title || "",
          description: body.description || "",
          soul: body.soul || "",
          origin: body.origin || "dynamic-full",
          teamId: body.teamId,
          modelSelection: body.modelSelection,
          tools: body.tools || [],
        };
        wsData.bootstrap.agents.push(agent);
        botsData.bots.push({ id, name: agent.name, title: agent.title, description: agent.description, threadId: makeId("thread"), messages: [], tasks: [] });
        wsOverrides.agents = wsData.bootstrap.agents;
        saveOverlay();
        return jsonRes({ agent: clone(agent), bot: clone(botsData.bots[botsData.bots.length - 1]) });
      }
    }
    const agentIdMatch = path.match(/^\/api\/workspace\/agents\/([^/]+)$/);
    if (agentIdMatch) {
      const id = decodeURIComponent(agentIdMatch[1]);
      if (method === "PATCH") {
        await ensureBots();
        const patch = await readJsonBody(init);
        const ag = (wsData.bootstrap.agents || []).find((a) => a.id === id);
        if (ag) Object.assign(ag, patch);
        const b = (botsData.bots || []).find((x) => x.id === id);
        if (b) {
          if (patch.name !== undefined) b.name = patch.name;
          if (patch.title !== undefined) b.title = patch.title;
          if (patch.description !== undefined) b.description = patch.description;
          if (patch.modelSelection !== undefined) b.modelSelection = patch.modelSelection;
        }
        wsOverrides.agents = wsData.bootstrap.agents;
        saveOverlay();
        return jsonRes({ agent: clone(ag || { id, ...patch }) });
      }
      if (method === "DELETE") {
        wsData.bootstrap.agents = wsData.bootstrap.agents.filter((a) => a.id !== id);
        wsOverrides.agents = wsData.bootstrap.agents;
        saveOverlay();
        return jsonRes({ success: true });
      }
    }

    // Tasks
    if (path === "/api/workspace/tasks") {
      if (method === "GET") {
        const teamId = url.searchParams.get("teamId");
        const list = teamId
          ? (wsData.bootstrap.tasks || []).filter((t) => t.teamId === teamId)
          : wsData.bootstrap.tasks || [];
        return jsonRes({ tasks: clone(list) });
      }
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const task = {
          id: makeId("task"),
          title: body.title || "新建任务",
          description: body.description || "",
          teamId: body.teamId || "",
          priority: body.priority || "medium",
          status: "todo",
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        wsData.bootstrap.tasks.unshift(task);
        wsOverrides.tasks = wsData.bootstrap.tasks;
        saveOverlay();
        return jsonRes({ task: clone(task) });
      }
    }
    const taskStatusMatch = path.match(/^\/api\/workspace\/tasks\/([^/]+)\/status$/);
    if (taskStatusMatch && method === "PUT") {
      const tid = decodeURIComponent(taskStatusMatch[1]);
      const body = await readJsonBody(init);
      const t = (wsData.bootstrap.tasks || []).find((x) => x.id === tid);
      if (!t) return jsonRes({ error: "task not found" }, 404);
      t.status = body.status || t.status;
      t.updated_at = nowIso();
      wsOverrides.tasks = wsData.bootstrap.tasks;
      saveOverlay();
      return jsonRes({ task: clone(t) });
    }
    const taskDelMatch = path.match(/^\/api\/workspace\/tasks\/([^/]+)$/);
    if (taskDelMatch && method === "DELETE") {
      const tid = decodeURIComponent(taskDelMatch[1]);
      wsData.bootstrap.tasks = wsData.bootstrap.tasks.filter((x) => x.id !== tid);
      wsOverrides.tasks = wsData.bootstrap.tasks;
      saveOverlay();
      return jsonRes({ success: true });
    }

    // Knowledge
    if (path === "/api/workspace/knowledge") {
      if (method === "GET") return jsonRes({ knowledgeBases: clone(wsData.bootstrap.knowledgeBases || []) });
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const kb = {
          id: makeId("kb"),
          name: body.name || "新建知识库",
          description: body.description || "",
          embeddingModel: body.embeddingModel || "text-embedding-3-large",
          chunks: [],
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        wsData.bootstrap.knowledgeBases.push(kb);
        wsOverrides.knowledgeBases = wsData.bootstrap.knowledgeBases;
        saveOverlay();
        return jsonRes({ knowledgeBase: clone(kb) });
      }
    }
    const kbChunkMatch = path.match(/^\/api\/workspace\/knowledge\/([^/]+)\/chunks$/);
    if (kbChunkMatch && method === "POST") {
      const kbid = decodeURIComponent(kbChunkMatch[1]);
      const body = await readJsonBody(init);
      const kb = (wsData.bootstrap.knowledgeBases || []).find((k) => k.id === kbid);
      if (!kb) return jsonRes({ error: "kb not found" }, 404);
      const chunk = { id: makeId("chunk"), source: body.source || "manual", content: body.content || "", created_at: nowIso() };
      kb.chunks = [...(kb.chunks || []), chunk];
      kb.updated_at = nowIso();
      wsOverrides.knowledgeBases = wsData.bootstrap.knowledgeBases;
      saveOverlay();
      return jsonRes({ chunk: clone(chunk), knowledgeBase: clone(kb) });
    }
    const kbDelMatch = path.match(/^\/api\/workspace\/knowledge\/([^/]+)$/);
    if (kbDelMatch && method === "DELETE") {
      const kbid = decodeURIComponent(kbDelMatch[1]);
      wsData.bootstrap.knowledgeBases = wsData.bootstrap.knowledgeBases.filter((k) => k.id !== kbid);
      wsOverrides.knowledgeBases = wsData.bootstrap.knowledgeBases;
      saveOverlay();
      return jsonRes({ success: true });
    }

    // Marketplace
    if (path === "/api/workspace/marketplace" && method === "GET") {
      return jsonRes({ marketplace: clone(wsData.bootstrap.marketplace || []), items: clone(wsData.bootstrap.marketplace || []) });
    }
    const mpMatch = path.match(/^\/api\/workspace\/marketplace\/([^/]+)\/install$/);
    if (mpMatch && method === "POST") {
      const body = await readJsonBody(init);
      const item = (wsData.bootstrap.marketplace || []).find((m) => m.id === decodeURIComponent(mpMatch[1]));
      if (item) item.installed = Boolean(body.installed);
      wsOverrides.marketplace = wsData.bootstrap.marketplace;
      saveOverlay();
      return jsonRes({ item: clone(item) });
    }

    // Variables / DB Providers / A2A / MCP Client
    if (path === "/api/workspace/settings/variables") {
      if (method === "GET") return jsonRes({ globalVariables: clone(wsData.bootstrap.globalVariables || []) });
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const list = (wsData.bootstrap.globalVariables ||= []);
        const item = { id: body.id || makeId("var"), name: body.name, value: body.value, type: body.type || "string", description: body.description || "", created_at: nowIso() };
        const idx = list.findIndex((v) => v.id === item.id);
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        wsOverrides.globalVariables = list;
        saveOverlay();
        return jsonRes({ variable: clone(item) });
      }
    }
    const varDelMatch = path.match(/^\/api\/workspace\/settings\/variables\/([^/]+)$/);
    if (varDelMatch && method === "DELETE") {
      wsData.bootstrap.globalVariables = (wsData.bootstrap.globalVariables || []).filter((v) => v.id !== decodeURIComponent(varDelMatch[1]));
      wsOverrides.globalVariables = wsData.bootstrap.globalVariables;
      saveOverlay();
      return jsonRes({ success: true });
    }

    if (path === "/api/workspace/settings/db-providers") {
      if (method === "GET") return jsonRes({ dbProviders: clone(wsData.bootstrap.dbProviders || []) });
      if (method === "POST") {
        await ensureBots();
        const body = await readJsonBody(init);
        const list = (wsData.bootstrap.dbProviders ||= []);
        const item = { id: body.id || makeId("db"), status: "connected", created_at: nowIso(), ...body };
        const idx = list.findIndex((d) => d.id === item.id);
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        wsOverrides.dbProviders = list;
        saveOverlay();
        return jsonRes({ dbProvider: clone(item) });
      }
    }
    const dbDelMatch = path.match(/^\/api\/workspace\/settings\/db-providers\/([^/]+)$/);
    if (dbDelMatch && method === "DELETE") {
      wsData.bootstrap.dbProviders = (wsData.bootstrap.dbProviders || []).filter((d) => d.id !== decodeURIComponent(dbDelMatch[1]));
      wsOverrides.dbProviders = wsData.bootstrap.dbProviders;
      saveOverlay();
      return jsonRes({ success: true });
    }

    if (path === "/api/workspace/settings/a2a") {
      if (method === "GET") return jsonRes(clone(wsData.bootstrap.a2aSettings || wsData.settingsA2a || {}));
      if (method === "PUT") {
        const body = await readJsonBody(init);
        wsData.bootstrap.a2aSettings = { ...(wsData.bootstrap.a2aSettings || {}), ...body };
        wsOverrides.a2aSettings = wsData.bootstrap.a2aSettings;
        saveOverlay();
        return jsonRes(clone(wsData.bootstrap.a2aSettings));
      }
    }
    if (path === "/api/workspace/settings/mcp-client") {
      if (method === "GET") return jsonRes(clone(wsData.bootstrap.mcpClientSettings || wsData.settingsMcpClient || {}));
      if (method === "PUT") {
        const body = await readJsonBody(init);
        wsData.bootstrap.mcpClientSettings = { ...(wsData.bootstrap.mcpClientSettings || {}), ...body };
        wsOverrides.mcpClientSettings = wsData.bootstrap.mcpClientSettings;
        saveOverlay();
        return jsonRes(clone(wsData.bootstrap.mcpClientSettings));
      }
    }

    // Home Sessions & Chat
    if (path === "/api/workspace/home-sessions" && method === "GET") {
      return jsonRes({ sessions: clone(wsData.bootstrap.homeSessions || []) });
    }
    const hsDelMatch = path.match(/^\/api\/workspace\/home-sessions\/([^/]+)$/);
    if (hsDelMatch && method === "DELETE") {
      const id = decodeURIComponent(hsDelMatch[1]);
      wsData.bootstrap.homeSessions = (wsData.bootstrap.homeSessions || []).filter((s) => s.id !== id);
      wsOverrides.homeSessions = wsData.bootstrap.homeSessions;
      saveOverlay();
      return jsonRes({ ok: true, sessions: clone(wsData.bootstrap.homeSessions) });
    }
    if (path === "/api/workspace/home-chat" && method === "POST") {
      const body = await readJsonBody(init);
      const sessions = (wsData.bootstrap.homeSessions ||= []);
      let sess = body.sessionId ? sessions.find((s) => s.id === body.sessionId) : null;
      const now = nowIso();
      if (!sess) {
        sess = {
          id: body.sessionId || makeId("hsess"),
          title: String(body.prompt || "静态演示对话").slice(0, 24),
          entityType: body.entityType || "agent",
          entityId: body.entityId || "raw-model",
          entityName: body.entityName || "CoForm",
          messages: [],
          createdAt: now,
          updated_at: now,
        };
        sessions.unshift(sess);
      }
      const userMsg = {
        id: makeId("hmsg"),
        role: "user",
        text: String(body.prompt || ""),
        ...(body.attachments?.length ? { attachments: body.attachments } : {}),
        createdAt: now,
      };
      const replyText =
        "【静态答辩交互演示】当前站点为纯静态离线可交互版本，已完整载入您本机的 19 个智能体配置、历史会话、静态 DAG 工作流与动态多智能体协同记录。实时模型推演需要连接后端 API，请点击左上角历史会话查看真实完整推理与生图结果，或进入研究一 / 研究二交互实验面板进行实时操作。";
      const assistantMsg = {
        id: makeId("hmsg"),
        role: "assistant",
        text: replyText,
        thinking: "检查当前静态演示运行时：本地 19 个智能体、87 条会话线程与 73 个图像附件均已就绪。",
        model: body.modelSelection?.model || "static-archive",
        createdAt: nowIso(),
      };
      sess.messages.push(userMsg, assistantMsg);
      sess.updated_at = assistantMsg.createdAt;
      wsOverrides.homeSessions = sessions;
      saveOverlay();
      return sseRes([
        { type: "thinking", thinking: assistantMsg.thinking, delta: assistantMsg.thinking },
        { type: "content", chunk: replyText },
        { type: "done", session: clone(sess), assistantMessage: clone(assistantMsg) },
      ]);
    }

    // Benign fallback for non-critical peripheral APIs
    return jsonRes({ ok: true });
  }

  window.fetch = function staticMockFetch(input, init) {
    const rawUrl = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    let parsed;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return nativeFetch(input, init);
    }
    const isSameOriginOrRel = parsed.origin === window.location.origin;
    if (isSameOriginOrRel && (parsed.pathname.startsWith("/api/") || parsed.pathname.startsWith("/.well-known/"))) {
      return handleApi(parsed.toString(), init);
    }
    return nativeFetch(input, init);
  };
})();
