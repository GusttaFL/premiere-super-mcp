import {
  BridgeOptions,
  getBridgeLiveness,
  sendCommand,
} from "premiere-pro-mcp/dist/bridge/file-bridge.js";
import {
  buildScript,
  escapeForExtendScript,
} from "premiere-pro-mcp/dist/bridge/script-builder.js";
import type { UxpWebSocketBridge } from "premiere-pro-mcp/dist/bridge/uxp-websocket-bridge.js";

export interface PremiereHostCapabilities {
  cep: {
    liveness: string;
    heartbeatAgeMs: number | null;
    connected: boolean;
    premiereVersion: string | null;
    projectOpen: boolean;
    projectPath: string | null;
    activeSequenceName: string | null;
  };
  uxp: {
    connected: boolean;
    hostVersion: string | null;
    nativeSpeechToText26_5: boolean;
    objectMaskAudit26_3: boolean;
    standby27_0: {
      unlocked: boolean;
      clipSpeed: boolean;
      mogrtTextTypography: boolean;
    };
  };
}

export interface ResolvedTimelineClip {
  nodeId: string;
  name: string;
  projectItemId: string;
  mediaPath: string;
  videoTrackIndex: number;
  clipIndex: number;
  timelineStartSeconds: number;
  timelineEndSeconds: number;
  durationSeconds: number;
  sourceInSeconds: number;
  sourceOutSeconds: number;
  sequenceName: string;
  sequenceFps: number;
  frameWidth: number;
  frameHeight: number;
  totalVideoTracks: number;
}

function versionAtLeast(version: string | null | undefined, minVersion: string): boolean {
  if (!version) return false;
  const cur = version.split(".").map((n) => parseInt(n, 10) || 0);
  const req = minVersion.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(cur.length, req.length); i++) {
    const a = cur[i] ?? 0;
    const b = req[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export async function probePremiereCapabilities(
  bridgeOptions: BridgeOptions,
  uxpBridge?: UxpWebSocketBridge,
): Promise<PremiereHostCapabilities> {
  const liveness = getBridgeLiveness(bridgeOptions);
  let cepConnected = false;
  let premiereVersion: string | null = null;
  let projectOpen = false;
  let projectPath: string | null = null;
  let activeSequenceName: string | null = null;

  if (liveness.state === "running" || liveness.state === "unknown") {
    try {
      const probe = await sendCommand(
        buildScript(`
          var p = app && app.project ? app.project : null;
          var seq = p && p.activeSequence ? p.activeSequence : null;
          return __result({
            version: app && app.version ? String(app.version) : null,
            projectOpen: !!(p && p.name),
            projectPath: p && p.path ? String(p.path) : null,
            activeSequenceName: seq && seq.name ? String(seq.name) : null
          });
        `),
        { ...bridgeOptions, timeoutMs: 3500 },
      );
      if (probe.success && probe.data && typeof probe.data === "object") {
        const d = probe.data as Record<string, unknown>;
        cepConnected = true;
        premiereVersion = typeof d.version === "string" ? d.version : null;
        projectOpen = Boolean(d.projectOpen);
        projectPath = typeof d.projectPath === "string" ? d.projectPath : null;
        activeSequenceName = typeof d.activeSequenceName === "string" ? d.activeSequenceName : null;
      }
    } catch {
      cepConnected = false;
    }
  }

  let uxpConnected = false;
  let uxpHostVersion: string | null = null;
  let nativeStt = false;
  let objectMaskAudit = false;
  let clipSpeed27 = false;
  let mogrtText27 = false;

  if (uxpBridge) {
    try {
      await uxpBridge.claim(1500).catch(() => false);
      const state = uxpBridge.getState();
      if (state.connected) {
        uxpConnected = true;
        const caps = (await uxpBridge.refreshCapabilities().catch(() => state.capabilities)) ?? state.capabilities;
        uxpHostVersion = typeof caps.hostVersion === "string" ? caps.hostVersion : premiereVersion;
        const cmds = caps.commands ?? {};
        nativeStt = Boolean(cmds["super.transcript.transcribeNative"]?.supported);
        objectMaskAudit = Boolean(cmds["objectMask.audit"]?.supported);
        clipSpeed27 = Boolean(cmds["super.speed27.set"]?.supported);
        mogrtText27 = Boolean(cmds["super.mogrt27.style"]?.supported);
      }
    } catch {
      uxpConnected = false;
    }
  }

  const detectedVer = uxpHostVersion ?? premiereVersion;
  const is27 = versionAtLeast(detectedVer, "27.0.0") || clipSpeed27 || mogrtText27;

  return {
    cep: {
      liveness: liveness.state,
      heartbeatAgeMs: liveness.ageMs,
      connected: cepConnected,
      premiereVersion,
      projectOpen,
      projectPath,
      activeSequenceName,
    },
    uxp: {
      connected: uxpConnected,
      hostVersion: uxpHostVersion,
      nativeSpeechToText26_5: nativeStt,
      objectMaskAudit26_3: objectMaskAudit,
      standby27_0: {
        unlocked: is27,
        clipSpeed: clipSpeed27,
        mogrtTextTypography: mogrtText27,
      },
    },
  };
}

export async function resolveTimelineClipInfo(
  bridgeOptions: BridgeOptions,
  selector: {
    nodeId?: string;
    clipName?: string;
    videoTrackIndex?: number;
    clipIndex?: number;
  },
): Promise<ResolvedTimelineClip> {
  const nodeIdEsc = escapeForExtendScript(selector.nodeId ?? "");
  const nameEsc = escapeForExtendScript(selector.clipName ?? "");
  const vTrack = selector.videoTrackIndex !== undefined ? Math.trunc(selector.videoTrackIndex) : -1;
  const cIdx = selector.clipIndex !== undefined ? Math.trunc(selector.clipIndex) : -1;

  const res = await sendCommand(
    buildScript(`
      var seq = app.project.activeSequence;
      if (!seq) return __error("Nenhuma sequência ativa aberta no Premiere Pro.");
      var vTracks = seq.videoTracks;
      var numV = vTracks.numTracks;
      var found = null;
      var foundTrack = -1;
      var foundIdx = -1;

      if (${vTrack} >= 0 && ${vTrack} < numV && ${cIdx} >= 0) {
        var tr = vTracks[${vTrack}];
        if (${cIdx} < tr.clips.numItems) {
          found = tr.clips[${cIdx}];
          foundTrack = ${vTrack};
          foundIdx = ${cIdx};
        }
      }

      if (!found && "${nodeIdEsc}" !== "") {
        for (var t = 0; t < numV && !found; t++) {
          var clips = vTracks[t].clips;
          for (var c = 0; c < clips.numItems; c++) {
            if (String(clips[c].nodeId) === "${nodeIdEsc}") {
              found = clips[c];
              foundTrack = t;
              foundIdx = c;
              break;
            }
          }
        }
      }

      if (!found && "${nameEsc}" !== "") {
        for (var t2 = 0; t2 < numV && !found; t2++) {
          var clips2 = vTracks[t2].clips;
          for (var c2 = 0; c2 < clips2.numItems; c2++) {
            if (String(clips2[c2].name).toLowerCase().indexOf("${nameEsc}".toLowerCase()) !== -1) {
              found = clips2[c2];
              foundTrack = t2;
              foundIdx = c2;
              break;
            }
          }
        }
      }

      // Fallback: selected video clip or clip under playhead
      if (!found) {
        var playTicks = parseFloat(seq.getPlayerPosition().ticks);
        for (var t3 = numV - 1; t3 >= 0 && !found; t3--) {
          var clips3 = vTracks[t3].clips;
          for (var c3 = 0; c3 < clips3.numItems; c3++) {
            if (clips3[c3].isSelected && clips3[c3].isSelected()) {
              found = clips3[c3];
              foundTrack = t3;
              foundIdx = c3;
              break;
            }
          }
        }
        if (!found && !isNaN(playTicks)) {
          for (var t4 = numV - 1; t4 >= 0 && !found; t4--) {
            var clips4 = vTracks[t4].clips;
            for (var c4 = 0; c4 < clips4.numItems; c4++) {
              var sT = parseFloat(clips4[c4].start.ticks);
              var eT = parseFloat(clips4[c4].end.ticks);
              if (playTicks >= sT && playTicks < eT) {
                found = clips4[c4];
                foundTrack = t4;
                foundIdx = c4;
                break;
              }
            }
          }
        }
      }

      if (!found) return __error("Clipe não encontrado na timeline. Passe node_id, clip_name, track/clip index ou posicione a agulha sobre o clipe.");
      var pItem = found.projectItem;
      if (!pItem) return __error("O clipe selecionado não possui um ProjectItem de mídia associado.");
      var mediaPath = "";
      try { mediaPath = String(pItem.getMediaPath()); } catch (e) {}
      if (!mediaPath) return __error("O clipe não possui arquivo físico em disco (pode ser gráfico sintético ou offline).");

      var frame = __sequenceFrameSize(seq);
      var tb = parseFloat(seq.timebase);
      var fps = tb > 0 ? (254016000000 / tb) : 30;

      return __result({
        nodeId: String(found.nodeId),
        name: String(found.name),
        projectItemId: String(pItem.nodeId),
        mediaPath: mediaPath,
        videoTrackIndex: foundTrack,
        clipIndex: foundIdx,
        timelineStartSeconds: __ticksToSeconds(found.start.ticks),
        timelineEndSeconds: __ticksToSeconds(found.end.ticks),
        durationSeconds: __ticksToSeconds(found.duration.ticks),
        sourceInSeconds: __ticksToSeconds(found.inPoint.ticks),
        sourceOutSeconds: __ticksToSeconds(found.outPoint.ticks),
        sequenceName: String(seq.name),
        sequenceFps: Math.round(fps * 1000) / 1000,
        frameWidth: frame.width,
        frameHeight: frame.height,
        totalVideoTracks: numV
      });
    `),
    bridgeOptions,
  );

  if (!res.success || !res.data) {
    throw new Error(res.error || "Não foi possível inspecionar o clipe na timeline.");
  }
  return res.data as ResolvedTimelineClip;
}

export async function importMatteAndApplyTrackMatteKey(
  bridgeOptions: BridgeOptions,
  clip: ResolvedTimelineClip,
  matteFilePath: string,
  invertMatte = false,
  matteDims?: { width?: number; height?: number },
): Promise<Record<string, unknown>> {
  const pathEsc = escapeForExtendScript(matteFilePath);
  const clipNodeEsc = escapeForExtendScript(clip.nodeId);
  const targetMatteTrack = clip.videoTrackIndex + 1;
  const matteW = matteDims?.width && matteDims.width > 0 ? Math.round(matteDims.width) : 0;
  const matteH = matteDims?.height && matteDims.height > 0 ? Math.round(matteDims.height) : 0;
  const needsUpscale =
    matteW > 0 && matteH > 0 && (clip.frameWidth > matteW || clip.frameHeight > matteH);
  const matteScalePct = needsUpscale
    ? Math.round(Math.max(clip.frameWidth / matteW, clip.frameHeight / matteH) * 10000) / 100
    : 0;

  const res = await sendCommand(
    buildScript(`
      var seq = app.project.activeSequence;
      if (!seq) return __error("Nenhuma sequência ativa.");
      app.enableQE();
      var qeSeq = qe.project.getActiveSequence();

      // Ensure SuperMCP Masks bin exists
      var root = app.project.rootItem;
      var masksBin = null;
      for (var i = 0; i < root.children.numItems; i++) {
        var ch = root.children[i];
        if (ch && ch.type === ProjectItemType.BIN && String(ch.name) === "SuperMCP Masks") {
          masksBin = ch;
          break;
        }
      }
      if (!masksBin) {
        masksBin = root.createBin("SuperMCP Masks");
      }

      var beforeIds = {};
      for (var b = 0; b < masksBin.children.numItems; b++) {
        beforeIds[String(masksBin.children[b].nodeId)] = true;
      }

      var okImport = app.project.importFiles(["${pathEsc}"], true, masksBin, false);
      var matteItem = null;
      for (var m = 0; m < masksBin.children.numItems; m++) {
        var cand = masksBin.children[m];
        if (cand && !beforeIds[String(cand.nodeId)]) {
          matteItem = cand;
          break;
        }
      }
      if (!matteItem) return __error("Falha ao importar o arquivo Alpha Matte no Premiere.");

      // Find first unlocked video track above the clip with no overlapping clips (never overwrite existing B-roll/titles!)
      var matteTrackIdx = -1;
      var tlStart = ${clip.timelineStartSeconds};
      var tlEnd = ${clip.timelineEndSeconds};
      for (var vt = ${targetMatteTrack}; vt < seq.videoTracks.numTracks; vt++) {
        var candTrack = seq.videoTracks[vt];
        if (!candTrack) continue;
        var locked = false;
        try { locked = typeof candTrack.isLocked === "function" ? !!candTrack.isLocked() : false; } catch (le) {}
        if (locked) continue;
        var overlaps = false;
        for (var cc = 0; cc < candTrack.clips.numItems; cc++) {
          var ec = candTrack.clips[cc];
          var ecS = __ticksToSeconds(ec.start.ticks);
          var ecE = __ticksToSeconds(ec.end.ticks);
          if (ecS < tlEnd - 0.001 && ecE > tlStart + 0.001) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          matteTrackIdx = vt;
          break;
        }
      }
      if (matteTrackIdx < 0) {
        var beforeTrackCount = seq.videoTracks.numTracks;
        if (qeSeq && typeof qeSeq.addTracks === "function") {
          qeSeq.addTracks(1, beforeTrackCount, 0, 0);
        }
        if (seq.videoTracks.numTracks > beforeTrackCount) {
          matteTrackIdx = seq.videoTracks.numTracks - 1;
        } else {
          return __error("Crie uma faixa de vídeo livre acima do clipe para receber o Alpha Matte.");
        }
      }

      var matteTrack = seq.videoTracks[matteTrackIdx];
      matteTrack.overwriteClip(matteItem, tlStart);

      // If sequence is larger than the capped matte (e.g. 4K timeline with 1080p matte), scale matte up to cover frame
      var matteScaledTo = null;
      if (${matteScalePct} > 0) {
        for (var mc = 0; mc < matteTrack.clips.numItems; mc++) {
          var mClip = matteTrack.clips[mc];
          if (Math.abs(__ticksToSeconds(mClip.start.ticks) - tlStart) < 0.05 && mClip.components) {
            for (var mk = 0; mk < mClip.components.numItems; mk++) {
              var mComp = mClip.components[mk];
              var mMn = String(mComp.matchName || "");
              var mDn = String(mComp.displayName || "").toLowerCase();
              if (mMn.indexOf("Motion") !== -1 || mDn === "motion" || mDn === "movimento") {
                for (var mp = 0; mp < mComp.properties.numItems; mp++) {
                  var mProp = mComp.properties[mp];
                  var mPn = String(mProp.displayName || "").toLowerCase();
                  if (mp === 1 || mPn === "scale" || mPn === "escala") {
                    try { mProp.setValue(${matteScalePct}, true); matteScaledTo = ${matteScalePct}; } catch (se) {}
                    break;
                  }
                }
                break;
              }
            }
            break;
          }
        }
      }

      // Locate original clip by nodeId & apply Track Matte Key via QE matching start.ticks
      var origClip = null;
      var vClips = seq.videoTracks[${clip.videoTrackIndex}].clips;
      for (var c = 0; c < vClips.numItems; c++) {
        if (String(vClips[c].nodeId) === "${clipNodeEsc}") {
          origClip = vClips[c];
          break;
        }
      }

      var effectApplied = false;
      var effectConfigured = false;
      if (qeSeq && origClip) {
        try {
          var qeTrack = qeSeq.getVideoTrackAt(${clip.videoTrackIndex});
          var qeClip = null;
          var targetStartTicks = String(origClip.start.ticks);
          for (var q = 0; q < qeTrack.numItems; q++) {
            var candQe = qeTrack.getItemAt(q);
            if (candQe && String(candQe.type) !== "Empty" && candQe.start && String(candQe.start.ticks) === targetStartTicks) {
              qeClip = candQe;
              break;
            }
          }
          if (qeClip) {
            var fx = qe.project.getVideoEffectByName("Track Matte Key");
            if (!fx || !fx.name) fx = qe.project.getVideoEffectByName("Chave de fosco de controle");
            if (fx) {
              qeClip.addVideoEffect(fx);
              effectApplied = true;
            }
          }
        } catch (fxErr) {}
      }

      // Configure Matte Track parameter on Track Matte Key component
      if (origClip && origClip.components) {
        for (var k = 0; k < origClip.components.numItems; k++) {
          var comp = origClip.components[k];
          var matchName = String(comp.matchName || "");
          var dispName = String(comp.displayName || "");
          if (matchName.indexOf("Track Matte") !== -1 || dispName.indexOf("Track Matte") !== -1 || dispName.indexOf("fosco") !== -1) {
            for (var p = 0; p < comp.properties.numItems; p++) {
              var prop = comp.properties[p];
              var pName = String(prop.displayName || "").toLowerCase();
              // In Premiere Track Matte Key: param 0 = Matte (Video track index menu), param 1 = Composite Using (0=Alpha, 1=Luma), param 2 = Reverse
              if (p === 0 || pName === "matte" || pName === "fosco") {
                try { prop.setValue(matteTrackIdx + 1, true); effectConfigured = true; } catch (e1) {}
              } else if (p === 1 || pName.indexOf("composite") !== -1 || pName.indexOf("compor") !== -1) {
                try { prop.setValue(1, true); } catch (e2) {} // 1 = Matte Luma
              } else if (p === 2 || pName.indexOf("reverse") !== -1 || pName.indexOf("inverter") !== -1) {
                try { prop.setValue(${invertMatte ? "true" : "false"}, true); } catch (e3) {}
              }
            }
          }
        }
      }

      return __result({
        matteImportedItem: String(matteItem.name),
        mattePlacedOnVideoTrack: matteTrackIdx + 1,
        matteScaledToPercent: matteScaledTo,
        targetClipVideoTrack: ${clip.videoTrackIndex + 1},
        trackMatteEffectApplied: effectApplied,
        trackMatteConfigured: effectConfigured,
        invertMatte: ${invertMatte ? "true" : "false"}
      });
    `),
    { ...bridgeOptions, timeoutMs: 30_000 },
  );

  if (!res.success) {
    throw new Error(res.error || "Falha ao posicionar Alpha Matte na timeline.");
  }
  return (res.data ?? {}) as Record<string, unknown>;
}

export async function applyReframeKeyframesToClip(
  bridgeOptions: BridgeOptions,
  clip: ResolvedTimelineClip,
  keyframes: Array<{ timeOffsetSeconds: number; normX: number; normY: number; scale: number }>,
): Promise<Record<string, unknown>> {
  const clipNodeEsc = escapeForExtendScript(clip.nodeId);
  const kfJson = JSON.stringify(keyframes);

  const res = await sendCommand(
    buildScript(`
      var seq = app.project.activeSequence;
      if (!seq) return __error("Nenhuma sequência ativa.");
      var clips = seq.videoTracks[${clip.videoTrackIndex}].clips;
      var target = null;
      for (var c = 0; c < clips.numItems; c++) {
        if (String(clips[c].nodeId) === "${clipNodeEsc}") { target = clips[c]; break; }
      }
      if (!target) return __error("Clipe não encontrado para aplicar keyframes de Auto-Reframe.");

      var posProp = null;
      var scaleProp = null;
      for (var i = 0; i < target.components.numItems; i++) {
        var comp = target.components[i];
        var mn = String(comp.matchName || "");
        var dn = String(comp.displayName || "").toLowerCase();
        if (mn.indexOf("Motion") !== -1 || dn === "motion" || dn === "movimento") {
          for (var p = 0; p < comp.properties.numItems; p++) {
            var pr = comp.properties[p];
            var pn = String(pr.displayName || "").toLowerCase();
            if (p === 0 || pn === "position" || pn === "posição" || pn === "posicao") posProp = pr;
            if (p === 1 || pn === "scale" || pn === "escala") scaleProp = pr;
          }
        }
      }
      if (!posProp || !scaleProp) return __error("Propriedades Motion Position/Scale não encontradas no clipe.");

      posProp.setTimeVarying(true);
      scaleProp.setTimeVarying(true);

      var kfs = ${kfJson};
      var inSec = __ticksToSeconds(target.inPoint.ticks);
      var applied = 0;
      for (var k = 0; k < kfs.length; k++) {
        var tSec = inSec + kfs[k].timeOffsetSeconds;
        var tObj = new Time();
        tObj.seconds = tSec;
        try {
          try { posProp.addKey(tObj); } catch (pae) {}
          try { posProp.setValueAtKey(tObj, [kfs[k].normX, kfs[k].normY], true); }
          catch (pse) { posProp.setValueAtTime(tObj, [kfs[k].normX, kfs[k].normY], true); }
          try { scaleProp.addKey(tObj); } catch (sae) {}
          try { scaleProp.setValueAtKey(tObj, kfs[k].scale, true); }
          catch (sse) { scaleProp.setValueAtTime(tObj, kfs[k].scale, true); }
          applied++;
        } catch (err) {}
      }

      return __result({
        clipName: String(target.name),
        keyframesRequested: kfs.length,
        keyframesApplied: applied
      });
    `),
    { ...bridgeOptions, timeoutMs: 30_000 },
  );

  if (!res.success) {
    throw new Error(res.error || "Falha ao gravar keyframes de Auto-Reframe no clipe.");
  }
  return (res.data ?? {}) as Record<string, unknown>;
}
