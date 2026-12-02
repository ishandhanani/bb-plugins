// Waiting on the author: a block the PR factory keeps at the bottom of your own
// PR's description. It lists what only you can settle (a question the author's
// agent left on a thread, a bot's thread it could not close, CI it cannot fix,
// or why the factory stopped), one line each with a link. The factory rewrites
// it when the list changes and removes it when the list is empty, so a PR that
// is handed to reviewers no longer has it. No imports: the host and the server
// both use this file.

export const NEEDS_YOU_START = "<!-- review-desk:needs-you (kept up to date by the PR factory; not part of the description, do not edit) -->";
export const NEEDS_YOU_END = "<!-- /review-desk:needs-you -->";

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Only the factory's own block: the exact start marker at the start of a line, up to the first end marker, with no
// second start marker between them. A description that talks about the markers is not a block.
const BLOCK = `(?<=^|\\n)${escapeRe(NEEDS_YOU_START)}(?:(?!<!-- review-desk:needs-you)[\\s\\S])*?${escapeRe(NEEDS_YOU_END)}`;

/** kind: "question" is an open question of the author's agent, "thread" a bot's thread it answered that is still open, "ci" CI handed to the author. */
export interface NeedsYouItem { kind: "question" | "thread" | "ci"; title: string; url: string; note: string }

// The description is public and these texts were written for the author. Taken out: paths on the author's machine,
// addresses on it or its private networks, and thread ids of the author's tools.
const ROOTS = "home|Users|root|tmp|ephemeral|var|opt|mnt|workspace|workspaces|data|raid|srv|scratch|usr|etc|private|Volumes";
const PATH_START = `(?<![\\w.:/-])(?:(?:~|\\$HOME|/(?:${ROOTS}))/|[A-Za-z]:\\\\)`;
const PATH_REST = "[^\\s),;:`'\"]*";
const ADDRESS = "(?:https?://)?(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|10\\.\\d+\\.\\d+\\.\\d+|192\\.168\\.\\d+\\.\\d+|100\\.\\d+\\.\\d+\\.\\d+|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+)(?::\\d+)?(?:/[^\\s)`'\"]*)?";
export function publicText(text: string): string {
  return text
    // A parenthesis that only says where something is on the machine goes whole.
    .replace(new RegExp(`\\s*\\([^()]*${PATH_START}[^()]*\\)`, "g"), "")
    .replace(new RegExp(`${PATH_START}${PATH_REST}`, "g"), "a local path")
    .replace(new RegExp(`(?<![\\w./-])${ADDRESS}`, "g"), "a local address")
    .replace(/\bthr_[a-z0-9]{6,}\b/g, "a thread")
    // No HTML from a title or a note: it could close the marker early or fold the list.
    .replace(/</g, "&lt;");
}

const oneLine = (text: string, max: number): string => {
  const flat = Array.from(publicText(text).replace(/\s+/g, " ").trim());
  return flat.length > max ? `${flat.slice(0, max - 1).join("").trimEnd()}…` : flat.join("");
};

/** The block's text, or null when nothing waits on the author. */
export function needsYouBlock(o: { why: string | null; head: string; items: NeedsYouItem[] }): string | null {
  const why = o.why === null ? "" : oneLine(o.why, 300);
  if (why === "" && o.items.length === 0) return null;
  const items = o.items.map((i) => {
    const title = oneLine(i.title.replace(/[[\]]/g, ""), 120) || "comment";
    const note = oneLine(i.note, 280);
    return `- ${i.url === "" ? title : `[${title}](${i.url})`}${note === "" ? "" : `: ${note}`}`;
  });
  return [
    NEEDS_YOU_START,
    "---",
    "### Waiting on the author",
    "",
    ...(why === "" ? [] : [`The PR factory stopped at \`${o.head.slice(0, 7)}\`: ${why.replace(/\.$/, "")}.`, ""]),
    ...items,
    ...(items.length === 0 ? [] : [""]),
    "<sub>Kept up to date by the PR factory. An item goes when it is answered; this section goes when nothing is waiting.</sub>",
    NEEDS_YOU_END,
  ].join("\n");
}

/** The factory's block in a PR description, or null. */
export function needsYouIn(body: string): string | null {
  return new RegExp(BLOCK).exec(body)?.[0] ?? null;
}

/** The description with the block replaced (or added at the bottom), or removed when block is null. Everything else is left as it is. */
export function withNeedsYou(body: string, block: string | null): string {
  let rest = body;
  let found = false;
  for (let m = new RegExp(BLOCK).exec(rest); m !== null; m = new RegExp(BLOCK).exec(rest)) {
    found = true;
    const before = rest.slice(0, m.index).trimEnd();
    const after = rest.slice(m.index + m[0].length).trimStart();
    rest = [before, after].filter((part) => part !== "").join("\n\n");
  }
  if (!found && block === null) return body;
  rest = rest.trimEnd();
  return block === null ? rest : rest === "" ? block : `${rest}\n\n${block}`;
}
