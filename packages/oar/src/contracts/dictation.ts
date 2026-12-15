import type { AvailableInstallation } from "./installation.js";
import type { SessionOptions } from "./session-options.js";

/** A native recognizer. Host-local means the machine running the runtime. */
export interface DictationSource {
  readonly id: string;
  readonly displayName: string;
  readonly location: "host-local" | "cloud" | "unknown";
  readonly state: "ready" | "sign_in_required" | "needs_preparation" | "unavailable" | "unknown";
}

export interface DictationOptions {
  readonly cwd: string;
  readonly env?: SessionOptions["env"];
  /** Cancel this operation. Cancellation cannot recall audio already sent. */
  readonly signal?: AbortSignal;
  /** Budget including process startup. Defaults to 60 seconds. */
  readonly timeoutMs?: number;
}

export interface TranscribeOptions extends DictationOptions {
  /** An explicit choice from sources(). Both fields are checked again before use. */
  readonly source: Pick<DictationSource, "id" | "location">;
  /** One complete 16 kHz, mono, signed PCM16 WAV recording. Keep its bytes unchanged until settlement. */
  readonly wav: Uint8Array;
}

interface UnsupportedDictation {
  readonly kind: "unsupported";
  readonly reason: string;
}

export type DictationCatalog = UnsupportedDictation | {
  readonly kind: "ok";
  readonly sources: readonly DictationSource[];
  readonly maxAudioBytes: number;
  readonly maxDurationSeconds: number;
};

export type DictationResult =
  | UnsupportedDictation
  | { readonly kind: "unavailable"; readonly code: "source_changed" | "not_ready" | "invalid_audio" | "transcription_failed" }
  | { readonly kind: "ok"; readonly text: string };

/** No microphone access or agent turn. Only transcribe can send audio to the selected provider. */
export interface Dictation {
  readonly sources: (installation: AvailableInstallation, options: DictationOptions) => Promise<DictationCatalog>;
  readonly transcribe: (installation: AvailableInstallation, options: TranscribeOptions) => Promise<DictationResult>;
}
