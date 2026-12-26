/**
 * A runtime's reported effective tool names, or null when the report is not a
 * list of non-empty strings. Every runtime's report is checked the same way so
 * an empty name or mixed value cannot become a tool event.
 */
export function reportedToolNames(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === "string" && name.length > 0)) {
    return null;
  }
  return [...value];
}

/** Whether two reports list the same tool names in the same order. */
export function sameToolNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}
