import type { RequestBody, RequestRecord } from "../../contracts/session.js";
import { automaticAppReply } from "../../shared/automatic-app-reply.js";
import type { LoadedImage } from "../../shared/input-images.js";
import type { JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { OmpRpcControl } from "./control.js";

/** Input OAR holds until omp takes another prompt. */
export interface HeldInput {
  readonly request: RequestRecord;
  readonly inputId?: string | undefined;
  readonly input: string;
  readonly images: readonly LoadedImage[];
  readonly body: Extract<RequestBody, { readonly kind: "queue" }>;
  accepted?: boolean;
}

/** The text and images of a `prompt` or `steer` command. */
export function ompInput(message: string, images: readonly LoadedImage[]): JsonRecord {
  return { message, ...(images.length === 0 ? {} : { images: images.map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })) }) };
}

/** Ask omp to abort its run; `disarm` cancels the bounded fallback when omp refuses. */
export async function sendOmpAbort(kernel: SessionKernel, control: OmpRpcControl, disarm: () => void): Promise<void> {
  try {
    const response = await control.request({ type: "abort" });
    if (!response.success) {
      disarm();
      kernel.frame({ type: "omp/abort_rejected", native: response, events: [] });
    }
  } catch { /* Exit and the bounded fallback are observed separately. */ }
}

const DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "form", "ask"]);

/** No host answers omp's dialogs here, so cancel one and record both sides, unless disposed synchronously. False for any other frame. */
export function cancelOmpDialog(kernel: SessionKernel, control: OmpRpcControl, frame: JsonRecord): boolean {
  if (frame.type !== "extension_ui_request" || !DIALOG_METHODS.has(String(frame.method)) || typeof frame.id !== "string") { return false; }
  const request = kernel.request("toApp", { kind: "native", type: frame.type, native: frame }, { id: frame.id });
  const answer = { type: "extension_ui_response", id: frame.id, cancelled: true };
  automaticAppReply(kernel, request.id, () => { control.write(answer); return answer; });
  return true;
}
