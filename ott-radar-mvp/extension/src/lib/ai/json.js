// JSON helpers: strict extraction of a finished reply, and best-effort parsing of a reply
// that is still streaming in, so the UI can show it as it arrives.

/**
 * Parse a finished reply. Accepts exactly one JSON value, optionally wrapped in a single
 * ```json code fence. Any other text around it is an error, because the model was told
 * to reply with JSON only.
 * Returns { ok: true, value, fenced } or { ok: false, error }.
 */
export function extractJson(text) {
  let s = String(text ?? '').trim();
  if (!s) return { ok: false, error: 'The reply was empty.' };
  let fenced = false;
  const fence = s.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```$/);
  if (fence) {
    s = fence[1].trim();
    fenced = true;
  }
  if (!/^[[{]/.test(s)) {
    const at = s.search(/[[{]/);
    return {
      ok: false,
      error: at > 0 ? 'The reply has text before the JSON. Reply with the JSON object only.' : 'The reply is not JSON.',
    };
  }
  try {
    return { ok: true, value: JSON.parse(s), fenced };
  } catch (err) {
    const msg = String(err.message || err).replace(/^JSON\.parse: /, '');
    const tail = /Unexpected (non-whitespace )?(character|token).*after/i.test(msg)
      ? ' There is text after the JSON. Reply with the JSON object only.'
      : '';
    return { ok: false, error: `The reply is not valid JSON (${msg}).${tail}` };
  }
}

// Close any open strings, arrays and objects in a prefix of JSON text and try to parse it.
function closeAndParse(prefix) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (const ch of prefix) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let s = prefix;
  if (inStr) {
    if (esc) s = s.slice(0, -1); // a lone trailing backslash can't be closed
    s += '"';
  }
  s = s.replace(/[\s,]+$/, '');
  if (/[:]\s*$/.test(s)) return undefined; // key with no value yet
  for (let i = stack.length - 1; i >= 0; i--) s += stack[i] === '{' ? '}' : ']';
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * Best-effort parse of JSON that is still arriving. Returns the most complete value that
 * can be recovered from the text so far, or undefined if nothing useful yet.
 */
export function parsePartialJson(text) {
  const t = String(text ?? '').replace(/^\s*```(?:json|JSON)?\s*/, '');
  const start = t.search(/[[{]/);
  if (start < 0) return undefined;
  const body = t.slice(start).replace(/\s*```\s*$/, '');
  const whole = closeAndParse(body);
  if (whole !== undefined) return whole;
  let tries = 0;
  for (let i = body.length - 1; i > 0 && tries < 200; i--) {
    const c = body[i];
    if (c === ',' || c === '{' || c === '[') {
      tries++;
      const v = closeAndParse(body.slice(0, c === ',' ? i : i + 1));
      if (v !== undefined) return v;
    }
  }
  return undefined;
}
