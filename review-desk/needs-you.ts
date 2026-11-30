// Waiting on the author: a block the PR factory keeps at the bottom of your own
// PR's description. It lists what only you can settle (a question the author's
// agent left on a thread, a bot's thread it could not close, CI it cannot fix,
// or why the factory stopped), one line each with a link. The factory rewrites
// it when the list changes and removes it when the list is empty, so a PR that
// is handed to reviewers no longer has it. No imports: the host and the server
// both use this file.

export const NEEDS_YOU_START = "<!-- review-desk:needs-you (kept up to date by the PR factory; not part of the description, do not edit) -->";
export const NEEDS_YOU_END = "<!-- /review-desk:needs-you -->";
const BLOCK = "<!-- review-desk:needs-you\\b[^>]*-->[\\s\\S]*?<!-- /review-desk:needs-you -->";

export interface NeedsYouItem { title: string; url: string; note: string }

/** The description is public and these texts were written for the author: paths on the author's machine are taken out. */
const LOCAL = "(?<![\\w.-])(?:~|/(?:home|Users|root|tmp|ephemeral|var|opt|mnt|workspace))/";
const withoutLocalPaths = (text: string): string =>
  text.replace(new RegExp(`\\s*\\([^()]*${LOCAL}[^()]*\\)`, "g"), "").replace(new RegExp(`${LOCAL}[^\\s),;:]+`, "g"), "a local path");

const oneLine = (text: string, max: number): string => {
  const flat = withoutLocalPaths(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** The block's text, or null when nothing waits on the author. */
export function needsYouBlock(o: { why: string | null; head: string; items: NeedsYouItem[] }): string | null {
  const why = o.why === null ? "" : oneLine(o.why, 300);
  if (why === "" && o.items.length === 0) return null;
  const items = o.items.map((i) => {
    const title = oneLine(i.title.replace(/[[\]]/g, ""), 120);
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
    "<sub>Kept up to date by the PR factory. An item goes when its thread is answered or resolved; this section goes when nothing is waiting.</sub>",
    NEEDS_YOU_END,
  ].join("\n");
}

/** The block in a PR description, or null. */
export function needsYouIn(body: string): string | null {
  return new RegExp(BLOCK).exec(body)?.[0] ?? null;
}

/** The description with the block replaced (or added at the bottom), or removed when block is null. Everything else is left as it is. */
export function withNeedsYou(body: string, block: string | null): string {
  const has = needsYouIn(body) !== null;
  if (!has && block === null) return body;
  const rest = has ? body.replace(new RegExp(`\\s*${BLOCK}\\s*`, "g"), "\n\n").trimEnd() : body.trimEnd();
  return block === null ? rest : rest === "" ? block : `${rest}\n\n${block}`;
}
