(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PremiereSuperUxpExtensions = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function normPath(p) {
    return String(p || "").replace(/\//g, "\\").toLowerCase();
  }

  function createSuperUxpExtensionCommands(deps) {
    const ppro = deps.ppro;

    function canTranscribeNative26_5() {
      return Boolean(
        ppro &&
          ppro.Transcript &&
          typeof ppro.Transcript.transcribeClipProjectItem === "function" &&
          typeof ppro.Transcript.exportToJSON === "function"
      );
    }

    function canSetClipSpeed27_0() {
      return Boolean(
        ppro &&
          ppro.ClipSpeed &&
          typeof ppro.ClipSpeed.createSetClipSpeedAction === "function" &&
          typeof ppro.ClipSpeedOptions === "function"
      );
    }

    function canStyleMogrtText27_0() {
      return Boolean(ppro && typeof ppro.MogrtText === "function");
    }

    async function findClipItem(args) {
      const project = await ppro.Project.getActiveProject();
      if (!project) throw new Error("Nenhum projeto aberto no Premiere Pro.");
      const wantedPath = args && args.mediaPath ? normPath(args.mediaPath) : "";
      const stack = [await project.getRootItem()];
      while (stack.length > 0) {
        const folder = stack.pop();
        const items = await folder.getItems();
        for (const it of items) {
          const subFolder = ppro.FolderItem && ppro.FolderItem.cast ? ppro.FolderItem.cast(it) : null;
          if (subFolder) {
            stack.push(subFolder);
            continue;
          }
          const clip = ppro.ClipProjectItem && ppro.ClipProjectItem.cast ? ppro.ClipProjectItem.cast(it) : null;
          if (!clip) continue;
          if (wantedPath) {
            try {
              const mp = normPath(await clip.getMediaFilePath());
              if (mp === wantedPath) return { project, clip };
            } catch (_) {}
          }
        }
      }
      throw new Error("ClipProjectItem não encontrado no projeto para a mídia solicitada.");
    }

    async function transcribeNative(args) {
      if (!canTranscribeNative26_5()) {
        const err = new Error("Speech-to-Text nativo via UXP requer Premiere Pro 26.5+.");
        err.code = "UXP_COMMAND_UNAVAILABLE";
        throw err;
      }
      const { clip } = await findClipItem(args || {});
      const requestedLang = String((args && args.language) || "pt-BR");

      let alreadyHad = false;
      try {
        alreadyHad = ppro.Transcript.hasTranscript ? Boolean(await ppro.Transcript.hasTranscript(clip)) : false;
      } catch (_) {}

      if (!alreadyHad || (args && args.force === true)) {
        let langCode = requestedLang;
        try {
          if (typeof ppro.Transcript.querySupportedLanguages === "function") {
            const supported = (await ppro.Transcript.querySupportedLanguages()) || [];
            const prefix = requestedLang.slice(0, 2).toLowerCase();
            const exact = supported.find((s) => String(s.languageCode || "").toLowerCase() === requestedLang.toLowerCase());
            const partial = supported.find((s) => String(s.languageCode || "").toLowerCase().startsWith(prefix));
            if (exact) langCode = exact.languageCode;
            else if (partial) langCode = partial.languageCode;
          }
        } catch (_) {}

        if (
          typeof ppro.Transcript.isLanguagePackAvailable === "function" &&
          (await ppro.Transcript.isLanguagePackAvailable(langCode)) === false
        ) {
          throw new Error(
            "Pacote de idioma nativo '" +
              langCode +
              "' não está instalado no Premiere (baixe na aba Texto do Premiere ou o MCP usará o Whisper local)."
          );
        }

        let ok = false;
        try {
          ok = await ppro.Transcript.transcribeClipProjectItem(clip, { language: langCode });
        } catch (_) {
          ok = await ppro.Transcript.transcribeClipProjectItem(clip);
        }
        if (!ok) {
          throw new Error("O Premiere não confirmou a conclusão da transcrição nativa.");
        }
      }

      const transcriptJson = await ppro.Transcript.exportToJSON(clip);
      return {
        ok: true,
        reused: alreadyHad && !(args && args.force === true),
        transcriptJson,
      };
    }

    async function setClipSpeed27(args) {
      if (!canSetClipSpeed27_0()) {
        const err = new Error("ClipSpeed nativo está em standby (disponível a partir do Premiere Pro 27.0).");
        err.code = "UXP_STANDBY_27_0";
        throw err;
      }
      const project = await ppro.Project.getActiveProject();
      const sequence = project && (await project.getActiveSequence());
      if (!project || !sequence) throw new Error("Abra um projeto e uma sequência ativa.");

      const selection = await sequence.getSelection();
      const items = selection ? await selection.getTrackItems() : [];
      if (!items || items.length === 0) {
        throw new Error("Selecione ao menos um clipe na timeline para aplicar ClipSpeed 27.0.");
      }

      const speed = Number((args && args.speed) || 1.0);
      const opts = new ppro.ClipSpeedOptions();
      opts.setSpeed(speed);
      if (args && typeof args.reverse === "boolean") opts.setReverseSpeed(args.reverse);
      if (args && typeof args.maintainAudioPitch === "boolean") opts.setMaintainAudioPitch(args.maintainAudioPitch);
      if (args && typeof args.rippleEdit === "boolean") opts.setRippleEdit(args.rippleEdit);

      let committed = false;
      project.lockedAccess(() => {
        committed = project.executeTransaction((compoundAction) => {
          const action = ppro.ClipSpeed.createSetClipSpeedAction(selection, opts);
          compoundAction.addAction(action);
        }, "Super MCP: Clip Speed 27.0");
      });

      return {
        ok: Boolean(committed),
        selectedItemsCount: items.length,
        speedApplied: speed,
      };
    }

    async function styleMogrtText27(args) {
      if (!canStyleMogrtText27_0()) {
        const err = new Error("MogrtText Typography está em standby (disponível a partir do Premiere Pro 27.0).");
        err.code = "UXP_STANDBY_27_0";
        throw err;
      }
      const project = await ppro.Project.getActiveProject();
      const sequence = project && (await project.getActiveSequence());
      if (!project || !sequence) throw new Error("Abra um projeto e uma sequência ativa.");

      const selection = await sequence.getSelection();
      const items = selection ? await selection.getTrackItems() : [];
      const typo = (args && args.typography) || {};
      let styledParams = 0;

      for (const item of items) {
        if (!item || typeof item.getComponentChain !== "function") continue;
        const chain = await item.getComponentChain();
        const compCount = chain.getComponentCount();
        for (let c = 0; c < compCount; c++) {
          const comp = chain.getComponentAtIndex(c);
          const pCount = comp.getParamCount();
          for (let p = 0; p < pCount; p++) {
            const param = comp.getParam(p);
            const val = await param.getStartValue().catch(() => null);
            if (val && typeof val.setText === "function" && typeof val.isFontNameEditable === "function") {
              if (typo.fontFamily && val.isFontNameEditable()) val.setFontName(String(typo.fontFamily));
              if (typo.fontSize && val.isFontSizeEditable()) val.setFontSize(Number(typo.fontSize));
              if (typeof typo.uppercase === "boolean" && val.isFauxStylesEditable()) val.setAllCaps(typo.uppercase);
              project.lockedAccess(() => {
                project.executeTransaction((compound) => {
                  const kf = param.createKeyframe(val);
                  compound.addAction(param.createSetValueAction(kf, true));
                }, "Super MCP: MogrtText Style 27.0");
              });
              styledParams++;
            }
          }
        }
      }
      return { ok: true, styledParams };
    }

    function capabilityDescriptors() {
      return {
        "super.transcript.transcribeNative": {
          supported: canTranscribeNative26_5(),
          readOnly: false,
          minVersion: "26.5.0",
        },
        "super.speed27.set": {
          supported: canSetClipSpeed27_0(),
          standbyForVersion: "27.0.0",
          readOnly: false,
          undoable: true,
        },
        "super.mogrt27.style": {
          supported: canStyleMogrtText27_0(),
          standbyForVersion: "27.0.0",
          readOnly: false,
          undoable: true,
        },
      };
    }

    async function tryDispatch(command, args) {
      if (command === "super.transcript.transcribeNative") return { handled: true, result: await transcribeNative(args) };
      if (command === "super.speed27.set") return { handled: true, result: await setClipSpeed27(args) };
      if (command === "super.mogrt27.style") return { handled: true, result: await styleMogrtText27(args) };
      return { handled: false, result: null };
    }

    return {
      capabilityDescriptors,
      tryDispatch,
      canTranscribeNative26_5,
      canSetClipSpeed27_0,
      canStyleMogrtText27_0,
    };
  }

  return { createSuperUxpExtensionCommands };
});
