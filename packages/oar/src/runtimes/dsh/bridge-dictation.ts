/** DSH speech operations share no agent or session state. */
export const dshDictationSource = String.raw`
    async dictationSources() {
      const speech = ctx.get("speechController");
      for (const key of ["follow", "catalog", "transcribe"]) { requireMethod(speech, key, "dictation"); }
      // A fresh process first checks the installed model files asynchronously.
      for await (const catalog of speech.follow(new AbortController().signal)) {
        if (!catalog.providers.some(p => p.preparation.phase === "checking")) { return catalog; }
      }
      throw refusal("catalog_closed", "DSH stopped checking speech providers");
    },
    async transcribe(request) {
      const speech = ctx.get("speechController");
      const provider = speech.catalog().providers.find(p => p.id === request.providerId);
      if (!provider || provider.location !== request.location || provider.preparation.phase !== request.phase) {
        return { changed: true };
      }
      // The controller validates WAV and captures this exact provider synchronously.
      try {
        const { text } = await speech.transcribe({ providerId: provider.id, audioBase64: request.audioBase64 }, new AbortController().signal);
        return { text };
      } catch {
        // A provider error can echo the audio or its request credentials.
        throw refusal("transcription_failed", "DSH could not transcribe this recording");
      }
    },
`;
