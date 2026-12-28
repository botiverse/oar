import type { RequestBody, RequestRecord } from "../../contracts/session.js";
import type { LoadedImage } from "../../shared/input-images.js";
import type { JsonRecord } from "../../shared/json.js";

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
