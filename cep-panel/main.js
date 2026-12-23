/* Premiere Super MCP — Compact Workspace CEP Panel & Bridge Engine */
(function () {
  "use strict";

  var cs = new CSInterface();
  var IS_HEADLESS = false;
  try {
    IS_HEADLESS = /\.headless$/.test(String(window.__adobe_cep__.getExtensionId()));
  } catch (_) {}

  function nodeRequire(mod) {
    if (typeof require !== "undefined") return require(mod);
    var cn = typeof cep_node !== "undefined" ? cep_node : window.cep_node;
    if (cn && typeof cn.require === "function") return cn.require(mod);
    throw new Error("Node.js indisponível no CEP (" + mod + ")");
  }

  var fs = nodeRequire("fs");
  var path = nodeRequire("path");
  var os = nodeRequire("os");
  var http = nodeRequire("http");
  var childProcess = nodeRequire("child_process");
  var nodeProcess = nodeRequire("process");

  var bridgeSecurity = MCPBridgeDirectorySecurity.createBridgeDirectorySecurity({
    fs: fs,
    path: path,
    platform: os.platform(),
    process: nodeProcess,
    childProcess: childProcess,
    Buffer: Buffer,
  });

  var ENGINE_ID = Math.random().toString(36).slice(2, 8);
  var POLL_MS = 180;
  var HEARTBEAT_MS = 1000;
  var UI_SYNC_MS = 1500;
  var HEADLESS_FILE = "headless-engine.json";
  var HEADLESS_FRESH_MS = 3000;

  var bridgeRunning = false;
  var commandInFlight = false;
  var commandCount = 0;
  var pollTimer = null;
  var heartbeatTimer = null;
  var activeCancelJobId = null;

  function resolveWorkspaceDir() {
    var envWs = nodeProcess && nodeProcess.env && nodeProcess.env.PREMIERE_SUPER_WORKSPACE;
    if (typeof envWs === "string" && envWs.trim()) return path.resolve(envWs.trim());
    return path.join(os.homedir(), "Documents", "PremiereSuperMCP");
  }

  function resolveBridgeTempDir() {
    var cfg = readBridgeConfig();
    if (cfg && typeof cfg.cepTempDir === "string" && cfg.cepTempDir.trim()) return cfg.cepTempDir.trim();
    var envTmp = nodeProcess && nodeProcess.env && nodeProcess.env.PREMIERE_TEMP_DIR;
    if (typeof envTmp === "string" && envTmp.trim()) return envTmp.trim();
    return path.join(os.tmpdir(), "premiere-mcp-bridge");
  }

  var workspaceDir = resolveWorkspaceDir();
  var tempDir = resolveBridgeTempDir();

  function readJsonSafe(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (_) {
      return null;
    }
  }

  function writeJsonAtomic(filePath, obj) {
    var tmp = filePath + "." + ENGINE_ID + ".staged";
    var owned = false;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      var fd = fs.openSync(tmp, "wx", 384);
      owned = true;
      try {
        fs.writeFileSync(fd, JSON.stringify(obj, null, 2), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, filePath);
      return true;
    } catch (_) {
      if (owned) {
        try { fs.unlinkSync(tmp); } catch (_2) {}
      }
      return false;
    }
  }

  function readBridgeConfig() {
    return readJsonSafe(path.join(resolveWorkspaceDir(), ".runtime", "bridge-config.json"));
  }

  function addLog(msg, cls) {
    if (IS_HEADLESS) return;
    var el = document.getElementById("log");
    if (!el) return;
    var d = document.createElement("div");
    if (cls) d.className = cls;
    d.textContent = "[" + new Date().toLocaleTimeString() + "] " + msg;
    el.appendChild(d);
    while (el.children.length > 60) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  function writeHeartbeat() {
    if (!tempDir) return;
    writeJsonAtomic(path.join(tempDir, "bridge-heartbeat.json"), {
      protocolVersion: 1,
      commandSchemaVersion: 1,
      receiptVersion: 1,
      state: bridgeRunning ? "running" : "waiting",
    });
    if (IS_HEADLESS && bridgeRunning) {
      writeJsonAtomic(path.join(tempDir, HEADLESS_FILE), { engine: ENGINE_ID });
    }
  }

  function headlessLive() {
    try {
      var age = Date.now() - fs.statSync(path.join(tempDir, HEADLESS_FILE)).mtime.getTime();
      return age >= 0 && age < HEADLESS_FRESH_MS;
    } catch (_) {
      return false;
    }
  }

  function listCommands() {
    try {
      if (!fs.existsSync(tempDir)) return [];
      var deferHeadless = !IS_HEADLESS && headlessLive();
      return fs
        .readdirSync(tempDir)
        .filter(function (f) { return f.indexOf("cmd_") === 0 && f.slice(-4) === ".jsx"; })
        .filter(function (f) { return !(deferHeadless && f.slice(-13) === ".headless.jsx"); })
        .sort();
    } catch (_) {
      return [];
    }
  }

  function writeResponse(filePath, text) {
    var staged = filePath + ".staged";
    var owned = false;
    try {
      var fd = fs.openSync(staged, "wx", 384);
      owned = true;
      try { fs.writeFileSync(fd, text, "utf8"); }
      finally { fs.closeSync(fd); }
      fs.renameSync(staged, filePath);
      return true;
    } catch (e) {
      if (owned) try { fs.unlinkSync(staged); } catch (_) {}
      addLog("Erro ao gravar resposta: " + e.message, "err");
      return false;
    }
  }

  function processNextCommand() {
    if (!bridgeRunning || commandInFlight) return;
    var files = listCommands();
    if (!files.length) return;

    var cmdName = files[0];
    var cmdPath = path.join(tempDir, cmdName);
    var claimPath = cmdPath + "." + ENGINE_ID + ".claimed";
    try {
      fs.renameSync(cmdPath, claimPath);
    } catch (_) {
      return;
    }

    var script = null;
    try {
      script = fs.readFileSync(claimPath, "utf8");
      fs.unlinkSync(claimPath);
    } catch (_) {
      return;
    }
    if (!script) return;

    commandInFlight = true;
    var id = cmdName.replace("cmd_", "").replace(".jsx", "");
    var resPath = path.join(tempDir, "res_" + id + ".json");

    if (typeof MCPPanelCommands !== "undefined" && MCPPanelCommands.isPanelCommand(script)) {
      var panelRes = MCPPanelCommands.run(script, window.__adobe_cep__ || null);
      commandCount++;
      try {
        writeResponse(resPath, JSON.stringify(panelRes));
      } finally {
        commandInFlight = false;
      }
      updateCmdCounter();
      processNextCommand();
      return;
    }

    var busyPath = path.join(tempDir, "busy_" + id + ".json");
    var started = Date.now();
    var busyOwned = false;
    var busyTimer = setInterval(function () {
      if (writeResponse(busyPath, JSON.stringify({ id: id, elapsedMs: Date.now() - started }))) {
        busyOwned = true;
      }
    }, 2000);

    cs.evalScript(script, function (raw) {
      clearInterval(busyTimer);
      if (busyOwned) try { fs.unlinkSync(busyPath); } catch (_) {}
      commandCount++;

      var payload;
      var isErr = false;
      try {
        if (raw && raw !== "undefined" && raw !== "null") {
          var parsed = JSON.parse(raw);
          payload = JSON.stringify(parsed);
          isErr = parsed && parsed.success === false;
        } else {
          isErr = true;
          payload = JSON.stringify({
            success: false,
            error: "Resultado vazio do ExtendScript (" + typeof raw + ").",
          });
        }
      } catch (_) {
        if (raw && /(?:^(?:EvalScript error|Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError)\b)/i.test(raw)) {
          isErr = true;
          payload = JSON.stringify({ success: false, error: String(raw) });
        } else {
          payload = JSON.stringify({ success: true, data: raw });
        }
      }

      try {
        writeResponse(resPath, payload);
      } finally {
        commandInFlight = false;
      }
      updateCmdCounter();
      addLog((isErr ? "Falha: " : "OK: ") + cmdName, isErr ? "err" : "ok");
      if (bridgeRunning) processNextCommand();
    });
  }

  function updateCmdCounter() {
    if (IS_HEADLESS) return;
    var el = document.getElementById("cmdCount");
    if (el) el.textContent = String(commandCount);
  }

  function startBridge() {
    try {
      tempDir = bridgeSecurity.ensurePrivateBridgeDirectory(resolveBridgeTempDir());
    } catch (e) {
      bridgeRunning = false;
      setDot("err");
      addLog("Pasta temporária recusada: " + e.message, "err");
      return;
    }
    bridgeRunning = true;
    writeHeartbeat();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_MS);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(processNextCommand, POLL_MS);
    setDot("ok");
    addLog("Ponte CEP ativa", "ok");
  }

  function setDot(state) {
    if (IS_HEADLESS) return;
    var dot = document.getElementById("cepDot");
    if (dot) dot.className = "dot " + state;
  }

  // ---- Compact Workspace UI Controls ----
  function refreshPremiereVersionBadge() {
    if (IS_HEADLESS) return;
    cs.evalScript('(function(){return app&&app.version?String(app.version):"";}())', function (ver) {
      var badge = document.getElementById("verBadge");
      var note = document.getElementById("standbyNote");
      if (!badge) return;
      var v = String(ver || "").trim();
      if (!v) {
        badge.textContent = "PPRO";
        return;
      }
      var major = parseInt(v.split(".")[0], 10) || 26;
      badge.textContent = "PPRO " + v.split(".").slice(0, 2).join(".");
      if (note) {
        note.textContent =
          major >= 27
            ? "Premiere 27.0+ detectado: ClipSpeed & MogrtText DESBLOQUEADOS."
            : "Modo 26.5 ativo • Recursos 27.0 prontos em Standby.";
      }
    });
  }

  function loadProfilesDropdown() {
    if (IS_HEADLESS) return;
    var sel = document.getElementById("profileSelect");
    var hwSel = document.getElementById("hwSelect");
    if (!sel) return;

    workspaceDir = resolveWorkspaceDir();
    var cfg = readBridgeConfig() || {};
    if (hwSel && cfg.hardwareProfile) hwSel.value = cfg.hardwareProfile;

    var profDir = path.join(workspaceDir, "profiles");
    var items = [];
    try {
      if (fs.existsSync(profDir)) {
        fs.readdirSync(profDir).forEach(function (f) {
          if (f.slice(-5) !== ".json") return;
          var p = readJsonSafe(path.join(profDir, f));
          if (p && p.id) items.push({ id: p.id, name: p.name || p.id });
        });
      }
    } catch (_) {}

    sel.innerHTML = "";
    if (!items.length) {
      var optEmpty = document.createElement("option");
      optEmpty.value = "";
      optEmpty.textContent = "Padrão (Sem perfil)";
      sel.appendChild(optEmpty);
      return;
    }
    items.forEach(function (it) {
      var opt = document.createElement("option");
      opt.value = it.id;
      opt.textContent = it.name;
      if (cfg.activeClientProfile === it.id) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function sanitizeProfileIdLocal(raw) {
    if (!raw) return null;
    var s = String(raw).trim().toLowerCase();
    if (!/^[a-z0-9_-]{1,80}$/.test(s)) return null;
    return s;
  }

  function saveRuntimePreference(patch) {
    workspaceDir = resolveWorkspaceDir();
    var cfgPath = path.join(workspaceDir, ".runtime", "bridge-config.json");
    var current = readJsonSafe(cfgPath) || {
      schemaVersion: 1,
      uxpPort: 7777,
      controlPort: 7778,
      cepTempDir: tempDir,
      workspaceDir: workspaceDir,
      hardwareProfile: "auto",
      activeClientProfile: null,
      defaultLanguage: "pt-BR",
      whisperModel: "auto",
    };
    if (Object.prototype.hasOwnProperty.call(patch, "activeClientProfile")) {
      patch.activeClientProfile = sanitizeProfileIdLocal(patch.activeClientProfile);
    }
    Object.keys(patch).forEach(function (k) { current[k] = patch[k]; });
    current.updatedAt = new Date().toISOString();
    writeJsonAtomic(cfgPath, current);
    postControl("/config", patch);
  }

  function postControl(route, bodyObj) {
    var cfg = readBridgeConfig();
    var port = (cfg && cfg.controlPort) || 7778;
    var payload = JSON.stringify(bodyObj || {});
    try {
      var req = http.request(
        {
          host: "127.0.0.1",
          port: port,
          path: route,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            ...(cfg && cfg.uxpToken ? { "X-Super-Control-Token": cfg.uxpToken } : {}),
          },
          timeout: 1200,
        },
        function (res) { res.resume(); }
      );
      req.on("error", function () {});
      req.write(payload);
      req.end();
    } catch (_) {}
  }

  function syncQueueAndUxpStatus() {
    if (IS_HEADLESS) return;
    workspaceDir = resolveWorkspaceDir();
    var qState = readJsonSafe(path.join(workspaceDir, ".runtime", "queue-state.json"));
    renderQueueBox(qState);

    var cfg = readBridgeConfig();
    var port = (cfg && cfg.controlPort) || 7778;
    if (!cfg || !cfg.uxpToken) return;
    try {
      var req = http.get(
        {
          host: "127.0.0.1",
          port: port,
          path: "/status",
          headers: {
            Host: "127.0.0.1:" + port,
            "X-Super-Control-Token": cfg.uxpToken,
          },
          timeout: 1000,
        },
        function (res) {
          var raw = "";
          res.setEncoding("utf8");
          res.on("data", function (c) { raw += c; });
          res.on("end", function () {
            try {
              var data = JSON.parse(raw);
              var uxpBadge = document.getElementById("uxpBadge");
              if (uxpBadge) {
                uxpBadge.textContent = data.uxpConnected ? "UXP ON" : "UXP Standby";
                uxpBadge.className = "badge " + (data.uxpConnected ? "active" : "muted");
              }
            } catch (_) {}
          });
        }
      );
      req.on("error", function () {});
    } catch (_) {}
  }

  function renderQueueBox(qState) {
    var pill = document.getElementById("queueSummary");
    var box = document.getElementById("activeJobBox");
    if (!pill || !box) return;

    var active = (qState && Array.isArray(qState.activeJobs) && qState.activeJobs) || [];
    var queuedCount = ((qState && qState.queuedGpuCount) || 0) + ((qState && qState.queuedCpuCount) || 0);

    if (!active.length && queuedCount === 0) {
      pill.textContent = "Ocioso • 0 MB VRAM";
      pill.className = "queue-pill idle";
      box.className = "job-box hidden";
      activeCancelJobId = null;
      return;
    }

    var job = active[0];
    pill.textContent = active.length + " ativo" + (queuedCount ? " • +" + queuedCount + " fila" : "");
    pill.className = "queue-pill busy";
    if (job) {
      box.className = "job-box";
      activeCancelJobId = job.id;
      document.getElementById("jobName").textContent = job.task + " (" + job.lane.toUpperCase() + ")";
      document.getElementById("jobBar").style.width = (job.progressPct || 5) + "%";
      document.getElementById("jobMsg").textContent = job.message || "Processando...";
    }
  }

  function openWorkspaceSubfolder(kind) {
    workspaceDir = resolveWorkspaceDir();
    var map = {
      root: workspaceDir,
      profiles: path.join(workspaceDir, "profiles"),
      masks: path.join(workspaceDir, "outputs", "masks"),
      captions: path.join(workspaceDir, "outputs", "captions"),
    };
    var target = map[kind] || workspaceDir;
    try {
      fs.mkdirSync(target, { recursive: true });
      var cmd = os.platform() === "win32" ? "explorer.exe" : os.platform() === "darwin" ? "open" : "xdg-open";
      var child = childProcess.spawn(cmd, [target], { detached: true, stdio: "ignore" });
      child.unref();
    } catch (e) {
      addLog("Erro ao abrir pasta: " + e.message, "err");
    }
  }

  function bindUi() {
    if (IS_HEADLESS) return;
    var profSel = document.getElementById("profileSelect");
    var hwSel = document.getElementById("hwSelect");
    if (profSel) {
      profSel.addEventListener("change", function () {
        saveRuntimePreference({ activeClientProfile: profSel.value || null });
        addLog("Perfil ativo: " + (profSel.value || "nenhum"), "ok");
      });
    }
    if (hwSel) {
      hwSel.addEventListener("change", function () {
        saveRuntimePreference({ hardwareProfile: hwSel.value });
        addLog("Hardware: " + hwSel.value, "ok");
      });
    }
    var cancelBtn = document.getElementById("btnCancelJob");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", function () {
        if (activeCancelJobId) {
          postControl("/cancel-job", { jobId: activeCancelJobId });
          addLog("Cancelando " + activeCancelJobId, "err");
        }
      });
    }
    var toggleBtn = document.getElementById("btnToggleBridge");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", function () {
        commandInFlight = false;
        startBridge();
      });
    }
    var refreshBtn = document.getElementById("btnRefreshProfiles");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", loadProfilesDropdown);
    }
    var copyTokenBtn = document.getElementById("btnCopyUxpToken");
    if (copyTokenBtn) {
      copyTokenBtn.addEventListener("click", function () {
        var cfg = readBridgeConfig();
        if (!cfg || !cfg.uxpToken) {
          addLog("Inicie o servidor MCP uma vez para gerar o token local.", "err");
          return;
        }
        var ta = document.createElement("textarea");
        ta.value = cfg.uxpToken;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
          addLog("Token UXP copiado! Cole no painel UXP.", "ok");
        } catch (e) {
          addLog("Falha ao copiar token.", "err");
        }
        document.body.removeChild(ta);
      });
    }
    var folderBtns = document.querySelectorAll(".btn-folder");
    for (var i = 0; i < folderBtns.length; i++) {
      folderBtns[i].addEventListener("click", function (ev) {
        openWorkspaceSubfolder(ev.currentTarget.getAttribute("data-folder"));
      });
    }
  }

  // Boot
  bindUi();
  startBridge();
  if (!IS_HEADLESS) {
    refreshPremiereVersionBadge();
    loadProfilesDropdown();
    syncQueueAndUxpStatus();
    setInterval(syncQueueAndUxpStatus, UI_SYNC_MS);
  }
})();
