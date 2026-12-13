/**
 * Safe, length-capped rendering of arbitrary values for error messages.
 *
 * Messages embed raw, untrusted values (a document's `version` field, a
 * migration's thrown value). `JSON.stringify` throws on bigint and circular
 * structures and returns `undefined` for functions and symbols, and a hostile
 * document could be arbitrarily large: these helpers never throw and never
 * return an unbounded string.
 *
 * @packageDocumentation
 */

/** Default cap, in UTF-16 code units, of {@link renderValue}. */
export const DEFAULT_RENDER_LIMIT = 200;

const safeString = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

/**
 * Truncates `text` to `maxLength` code units plus a `…` marker, never leaving
 * a lone high surrogate at the cut. Returns `text` unchanged when it fits.
 */
export const truncate = (text: string, maxLength: number = DEFAULT_RENDER_LIMIT): string => {
  if (text.length <= maxLength) return text;
  let end = maxLength;
  // Do not leave a lone high surrogate at the cut.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
};

const renderUncapped = (value: unknown): string => {
  switch (typeof value) {
    case 'bigint':
      return `${value.toString()}n`;
    case 'undefined':
      return 'undefined';
    case 'symbol':
      return value.toString();
    case 'function':
      return value.name.length > 0 ? `[function ${value.name}]` : '[function]';
    case 'number':
      // JSON would render NaN and Infinity as `null`.
      return String(value);
    default:
      break;
  }
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // Circular structure, nested bigint, throwing toJSON...
  }
  return safeString(value);
};

/**
 * Renders any value as a short string for use inside a message: JSON when
 * the value is JSON-safe, otherwise a best-effort textual form. Never throws;
 * the result is at most `maxLength` code units plus a one-character `…`
 * truncation marker.
 */
export const renderValue = (value: unknown, maxLength: number = DEFAULT_RENDER_LIMIT): string =>
  truncate(renderUncapped(value), maxLength);

/**
 * Returns `value` itself when it round-trips through `JSON.stringify`
 * (strings, finite numbers, booleans, `null` and JSON-safe objects), else its
 * `String()` form. Used for `meta` fields that consumers may serialise.
 */
export const toJsonSafe = (value: unknown): unknown => {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'object':
      if (value === null) return null;
      try {
        if (typeof JSON.stringify(value) === 'string') return value;
      } catch {
        // fall through to the String() form
      }
      return safeString(value);
    default:
      return safeString(value);
  }
};
