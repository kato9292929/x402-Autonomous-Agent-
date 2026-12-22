/** Test helper: cite a value from the pick prompt's "`id` = value" lines, as Claude is asked to. */
export function citeFrom(prompt: string, id: string): { id: string; value: string } {
  const m = prompt.match(new RegExp("`" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "` = (.*)"));
  if (!m) throw new Error(`no ${id} in the prompt`);
  let value = m[1];
  try {
    const j = JSON.parse(value);
    if (typeof j === "string") value = j;
  } catch {
    /* a number or a word */
  }
  return { id, value };
}

/** A claim citing these ids (the text should hold no number the citations do not). */
export const claimFrom = (prompt: string, text: string, ...ids: string[]) => ({ claim: text, citations: ids.map((id) => citeFrom(prompt, id)) });
