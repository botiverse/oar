import type { JsonRecord } from "../../shared/json.js";

/** The same noninteractive allow policy used on both native transports. */
export function qoderPermissionResponse(requestId: string, request: JsonRecord): JsonRecord {
  return { type: "control_response", response: { subtype: "success", request_id: requestId,
    response: { behavior: "allow", ...(request.input === undefined ? {} : { updatedInput: request.input }) } } };
}

/** Explicit decline mode must settle a request that still reaches OAR. */
export function qoderPermissionDenial(requestId: string): JsonRecord {
  return { type: "control_response", response: { subtype: "success", request_id: requestId,
    response: { behavior: "deny", message: "OAR has no host approval for this Qoder session." } } };
}
