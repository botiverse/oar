import { onboardingScreen } from "./onboarding.js";
import type { LimitResetStartupScreen } from "../../../contracts/account-usage.js";

/** The kinds of reset `/limit-reset` takes, as OAR names them (the `resetId` values). */
export type ClaudeLimitResetKind = "five_hour" | "weekly" | "fable" | "full";
export const CLAUDE_LIMIT_RESET_KINDS: readonly ClaudeLimitResetKind[] = ["five_hour", "weekly", "fable", "full"];

/** Claude Code 2.1.322/2.1.332/2.1.336 `/limit-reset` terminal UI recognisers; unrecognised screens fail closed. */
export const CLAUDE_LIMIT_RESET_KIND_ARGS: Record<ClaudeLimitResetKind, string> = {
  five_hour: "5-hour",
  weekly: "weekly",
  fable: "fable",
  full: "full",
};
const DIALOG_KIND_NAMES: Record<ClaudeLimitResetKind, string> = { five_hour: "5-hour", weekly: "weekly", fable: "Fable", full: "full" };
const COUNT_KIND_NAMES: Record<ClaudeLimitResetKind, string> = { five_hour: "five-hour", weekly: "weekly", fable: "Fable", full: "full" };

/** The line Claude Code prints after a kind's reset was used. */
const SUCCESS_LINES: Record<ClaudeLimitResetKind, RegExp> = {
  five_hour: /^5-hour limit reset · your weekly reset day stays /u,
  weekly: /^Weekly limits reset · your weekly reset day stays /u,
  fable: /^Fable reset used · /u,
  full: /^Limits reset · your weekly reset day stays /u,
};

const DIALOG_FOOTER = "Enter to confirm · Esc to cancel";
/** Non-confirming startup dialogs in 2.1.336 (for example the autocompact default notice) end with Esc to close. */
const DIALOG_CLOSE_FOOTER = "Enter to confirm · Esc to close";
const SELECTED = "❯ ";

function kindFromName(names: Record<ClaudeLimitResetKind, string>, name: string): ClaudeLimitResetKind | null {
  return CLAUDE_LIMIT_RESET_KINDS.find((kind) => names[kind] === name) ?? null;
}

function trimmedLines(screen: string): string[] {
  return screen.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/** The slash command typed for a kind, always with its argument. */
export function claudeLimitResetCommand(kind: ClaudeLimitResetKind): string {
  return `/limit-reset ${CLAUDE_LIMIT_RESET_KIND_ARGS[kind]}`;
}

/** Whether any dialog that takes Enter is open. */
export function hasDialogFooter(screen: string): boolean {
  return screen.includes(DIALOG_FOOTER) || screen.includes(DIALOG_CLOSE_FOOTER);
}

/**
 * The text in the input box, when there is one and no dialog over it. The box
 * is `❯` and a no-break space, which a submitted command's echo
 * (`❯ /limit-reset …`, a plain space) never has, and it runs to the rule line
 * under it: text on any later row is input too (joined with newlines), and
 * without that closing rule the box is not recognised.
 */
export function inputLine(screen: string): string | null {
  if (hasDialogFooter(screen)) { return null; }
  const lines = screen.split("\n");
  const starts = lines.flatMap((line, index) => (line.startsWith("❯\u00A0") ? [index] : []));
  const [start] = starts;
  if (starts.length !== 1 || start === undefined) { return null; }
  const end = lines.findIndex((line, index) => index > start && /^─+$/u.test(line.trimEnd()));
  if (end === -1) { return null; }
  const rows = lines.slice(start, end).map((line, index) => (index === 0 ? line.slice(2).trimEnd() : line.trim()));
  while (rows.length > 1 && rows.at(-1) === "") { rows.pop(); }
  return rows.join("\n");
}

/**
 * The suggestion an empty input box shows in a new project (2.1.322 and
 * 2.1.323 on real accounts: `Try "edit <filepath> to..."`). It is drawn
 * dim, which the screen text does not keep, and the driver never types text
 * of this shape, so it reads as an empty box.
 */
const PLACEHOLDER = /^Try ".+"$/u;

/**
 * The input box's text when the main prompt is showing, ready for a command,
 * with its status line under it ("" when it is empty or shows only the
 * placeholder suggestion); null on any other screen.
 */
export function promptInput(screen: string): string | null {
  if (!screen.includes("shift+tab to cycle") && !screen.includes("? for shortcuts")) { return null; }
  const input = inputLine(screen);
  return input !== null && PLACEHOLDER.test(input) ? "" : input;
}

const TRUST_QUESTION = "Quick safety check: Is this a project you created or one you trust?";

/**
 * The "do you trust this folder" screen a working directory gets the first
 * time, and which of its two rows is selected ("No, exit" is, when it opens).
 */
export function trustScreen(screen: string): "no_selected" | "yes_selected" | null {
  const lines = trimmedLines(screen);
  const footer = lines.lastIndexOf(DIALOG_FOOTER);
  if (footer !== lines.length - 1 || footer < 2 || !lines.some((line) => line.startsWith(TRUST_QUESTION))) { return null; }
  const rows = `${lines[footer - 2]}\n${lines[footer - 1]}`;
  if (rows === `${SELECTED}No, exit\nYes, I trust this folder`) { return "no_selected"; }
  if (rows === `No, exit\n${SELECTED}Yes, I trust this folder`) { return "yes_selected"; }
  return null;
}

/** The version in the banner Claude Code draws above its prompt ("Claude Code v2.1.322"); null when there is no banner. */
export function bannerVersion(screen: string): string | null {
  return /(?:^|\s)Claude Code v(\d+\.\d+\.\d+)\s*$/mu.exec(screen)?.[1] ?? null;
}

/** The prompt of a Claude Code with no login: its status line says so. */
export function isSignInScreen(screen: string): boolean {
  return screen.includes("Not logged in · Run /login") || screen.includes("Not logged in · run /login");
}

/**
 * The main prompt a command may be decided at: the input box and its status
 * line with no dialog over them, and a version banner. An empty box without
 * a banner counts too, so that it is reported `unsupported_version`.
 */
export function isMainPrompt(screen: string): boolean {
  const input = promptInput(screen);
  return input !== null && (input === "" || bannerVersion(screen) !== null);
}

/**
 * What a startup screen is, in OAR's own words only: the result carries this
 * to the host, so no text from the screen (a path, an email, a conversation)
 * goes into it, only which recorded piece of chrome was seen.
 */
export function startupScreenOf(screen: string): Exclude<LimitResetStartupScreen, "exited"> {
  if (screen.trim() === "") { return "blank"; }
  if (onboardingScreen(screen) !== null) { return "onboarding"; }
  if (screen.includes(TRUST_QUESTION)) { return "trust_unrecognised"; }
  if (hasDialogFooter(screen)) { return "dialog"; }
  const input = promptInput(screen);
  if (input === null) { return "unknown"; }
  if (bannerVersion(screen) === null) { return "no_banner"; }
  // An empty prompt under a banner is only given up on when it never held still in time.
  return input === "" ? "unsettled" : "prompt_with_text";
}

/** A limit the effect line may name: the only words allowed in its list. */
const LIMIT_NAME = "(?:5-hour|weekly|Opus|Sonnet|Fable)";
/** "Nov 14, 5:33pm", "Nov 14, 5pm": claude's short date. */
const SHORT_DATE = String.raw`[A-Z][a-z]{2} \d{1,2}, \d{1,2}(?::\d{2})?(?:am|pm)`;
/** The limit each kind must say it refills. */
const REFILLS: Record<ClaudeLimitResetKind, readonly string[]> = {
  five_hour: ["5-hour"],
  weekly: ["weekly"],
  fable: ["Fable"],
  full: ["5-hour", "weekly"],
};

/**
 * The dialog's body, its lines joined (a long line wraps): an optional
 * early-use warning, the effect line, and the count line, each exactly as
 * recorded but for the dates, the count, the percentage and which known
 * limits the effect line lists. Anything else, missing or added: null.
 */
function dialogBody(kind: ClaudeLimitResetKind, text: string): { resetsLeft: number; expiresText: string } | null {
  const name = DIALOG_KIND_NAMES[kind];
  const pattern = new RegExp(
    String.raw`^(?:(?:You still have \d{1,3}% of your ${LIMIT_NAME} limit left|You haven't reached a limit yet) \u2014 use your ${name} reset anyway\? )?`
    + String.raw`Refills your (${LIMIT_NAME}(?:, ${LIMIT_NAME})*(?: and ${LIMIT_NAME})?) limits? now · `
    + (kind === "fable" ? "(?:returns what Fable used to your weekly limit · )?" : "")
    + String.raw`your weekly reset day stays ${SHORT_DATE} `
    + String.raw`(\d{1,3}) ${COUNT_KIND_NAMES[kind]} resets? left · use by (${SHORT_DATE})$`,
    "u",
  );
  const [, refilled, count, expiresText] = pattern.exec(text) ?? [];
  if (refilled === undefined || count === undefined || expiresText === undefined) { return null; }
  const listed = refilled.split(/, | and /u);
  if (!REFILLS[kind].every((limit) => listed.includes(limit))) { return null; }
  return { resetsLeft: Number(count), expiresText };
}

export interface ClaudeConfirmDialog {
  kind: ClaudeLimitResetKind;
  /** "2 five-hour resets left": the count the dialog shows. */
  resetsLeft: number;
  /** "use by Nov 19, 4:58pm", in Claude Code's words. */
  expiresText: string;
}

/**
 * The confirmation dialog for one kind, only when everything about it is as
 * recorded: the title, the Yes row naming the same kind and selected, the No
 * row below it, and the footer as the last nonempty line.
 */
export function confirmDialog(screen: string): ClaudeConfirmDialog | null {
  const lines = trimmedLines(screen);
  const footer = lines.lastIndexOf(DIALOG_FOOTER);
  // `footer` is at least 3 here, so every line read below exists.
  if (footer !== lines.length - 1 || footer < 3 || lines[footer - 1] !== "No, keep it") { return null; }
  const yes = /^❯ Yes, use my (.+) reset$/u.exec(lines[footer - 2] ?? "");
  if (!yes) { return null; }
  const titleAt = lines.slice(0, footer - 2).findLastIndex((line) => /^Use an? .+\?$/u.test(line));
  // Group 1 always takes part in a match of either pattern.
  const titleName = titleAt === -1 ? undefined : /^Use a (.+) reset\?$/u.exec(lines[titleAt] ?? "")?.[1];
  if (titleName === undefined || titleName !== yes[1]) { return null; }
  const kind = kindFromName(DIALOG_KIND_NAMES, titleName);
  if (!kind) { return null; }
  // The whole body must be as recorded: what Yes would do decides whether it may be sent.
  const body = dialogBody(kind, lines.slice(titleAt + 1, footer - 2).join(" "));
  if (body === null) { return null; }
  return { kind, resetsLeft: body.resetsLeft, expiresText: body.expiresText };
}

/** What Claude Code printed under a command instead of, or after, a dialog. */
export type ClaudeResultLine =
  /** The kind's reset was used. */
  | { is: "reset"; kind: ClaudeLimitResetKind }
  /** The dialog was cancelled and the reset kept. */
  | { is: "kept" }
  /** The account holds no reset of that kind, or none at all. */
  | { is: "none" }
  /** It holds one that can only be used at a usage limit, and is not at one. */
  | { is: "needs_limit" }
  /** Claude Code explicitly reported this reset cannot be used right now (`outcome: "not_offered"`). */
  | { is: "not_offered" }
  /** Claude's older once-a-week 5-hour reset was spent, with no confirmation. */
  | { is: "legacy_reset" }
  /** The older reset is not available now (does not distinguish not-at-limit from none held). */
  | { is: "legacy_unavailable" }
  /** The older program explicitly reported the weekly 5-hour reset was already spent. */
  | { is: "legacy_spent" }
  /** The older program refused because the account is at a non-5-hour limit that CLI cannot reset. */
  | { is: "legacy_not_offered" }
  /** A line this driver has no record of. */
  | { is: "unrecognised" };

const NOT_OFFERED_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`^Your (?:5-hour|weekly|Fable|full) reset can't be used (?:right now|while you're at (?:your ${LIMIT_NAME} limit|another limit it doesn't refill)) · `, "u"),
  new RegExp(String.raw`^Your reset (?:can't be used (?:right now|for this limit right now)|doesn't refill your ${LIMIT_NAME} limit, so it can't be used until that resets) · `, "u"),
  new RegExp(String.raw`^None of your resets refill your ${LIMIT_NAME} limit · `, "u"),
  /^Resets can't be used while you continue at lower priority · run \/limit-reset after that ends$/u,
];

/** Legacy program refusal when blocked by a non-5-hour limit (`Hle(i)` in 2.1.336: weekly, Opus, Sonnet or Fable). */
const LEGACY_NOT_OFFERED_PATTERN = /^Claude Code can't reset your (?:weekly|Opus|Sonnet|Fable) limit · (?:any resets you have are at https:\/\/claude\.ai\/settings\/usage|see Usage in Settings for any resets you have)$/u;

function classifyResultLine(text: string): ClaudeResultLine {
  const matched = CLAUDE_LIMIT_RESET_KINDS.find((kind) => SUCCESS_LINES[kind].test(text));
  if (matched) { return { is: "reset", kind: matched }; }
  if (/^(5-hour|Weekly|Fable|Full) reset kept · /u.test(text)) { return { is: "kept" }; }
  if (/^No (reset|5-hour reset|weekly reset|Fable reset|full reset) to use · /u.test(text)
    || text === "Reset used · no resets left") { return { is: "none" }; }
  if (text.startsWith("You have a reset saved for when you reach a usage limit · ")) { return { is: "needs_limit" }; }
  if (NOT_OFFERED_PATTERNS.some((pattern) => pattern.test(text))) { return { is: "not_offered" }; }
  if (text.startsWith("5-hour limit reset · next reset available ")
    || text.startsWith("5-hour limit reset · your weekly limit still applies")) { return { is: "legacy_reset" }; }
  if (text === "A 5-hour limit reset isn't available right now.") { return { is: "legacy_unavailable" }; }
  if (text === "Weekly reset used" || text.startsWith("Weekly reset used · available again ")) { return { is: "legacy_spent" }; }
  if (LEGACY_NOT_OFFERED_PATTERN.test(text)) { return { is: "legacy_not_offered" }; }
  return { is: "unrecognised" };
}

export type ClaudeCommandScreen =
  /** The confirmation dialog, for whichever kind it names. */
  | { is: "confirm"; dialog: ClaudeConfirmDialog }
  /** Some other dialog that takes Enter (the picker, or one never seen). */
  | { is: "other_dialog" }
  /** The command finished with a line and the prompt is back. */
  | { is: "result"; line: ClaudeResultLine }
  /** This account's Claude Code has no `/limit-reset`. */
  | { is: "no_command" }
  /** Nothing recognisable yet: still drawing, or a screen never seen. */
  | { is: "pending" };

/**
 * What the screen shows for the last `command` submitted. A result counts
 * only once the prompt is back under it, so a line still being drawn or
 * wrapped is never read half way.
 */
export function commandScreen(screen: string, command: string): ClaudeCommandScreen {
  const dialog = confirmDialog(screen);
  if (dialog) { return { is: "confirm", dialog }; }
  if (hasDialogFooter(screen)) { return { is: "other_dialog" }; }
  if (promptInput(screen) !== "") { return { is: "pending" }; }
  if (screen.includes("Unknown command: /limit-reset")) { return { is: "no_command" }; }
  const lines = screen.split("\n");
  const echo = lines.lastIndexOf(`❯ ${command}`);
  if (echo === -1) { return { is: "pending" }; }
  // Group 1 always takes part in a match of either pattern.
  const first = /^ {2}⎿ [ \u00A0](\S.*)$/u.exec(lines[echo + 1] ?? "")?.[1];
  if (first === undefined) { return { is: "pending" }; }
  const parts = [first.trimEnd()];
  for (const line of lines.slice(echo + 2)) {
    const continuation = /^ {5}(\S.*)$/u.exec(line)?.[1];
    if (continuation === undefined) { break; }
    parts.push(continuation.trimEnd());
  }
  return { is: "result", line: classifyResultLine(parts.join(" ")) };
}
