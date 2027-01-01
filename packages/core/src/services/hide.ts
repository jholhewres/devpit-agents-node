const HIDDEN = "[hidden]";

/** A key as others write it: in hex, as a URL or JSON writes it, and in base64 wherever it starts. */
function formsOf(key: string): string[] {
  const bytes = Buffer.from(key);
  const base64 = [0, 1, 2].map((before) => {
    const text = Buffer.concat([Buffer.alloc(before), bytes])
      .toString("base64")
      .replace(/=+$/, "");
    // Its first and last letters also hold bits of what stands beside it.
    const from = Math.ceil((before * 8) / 6);
    const whole = Math.floor(((before + bytes.length) * 8) / 6);
    return text.slice(from, whole);
  });
  return [
    key,
    encodeURIComponent(key),
    JSON.stringify(key).slice(1, -1),
    ...base64,
    ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
  ];
}

/** Takes a key out of what a service answered, before any of it is cut. */
export function hideKey(key: string, text: string, json: boolean): string {
  const forms = [...new Set(formsOf(key))].sort((a, b) => b.length - a.length);
  const hex = new RegExp(Buffer.from(key).toString("hex"), "gi");
  const clean = (one: string) =>
    forms.reduce((left, form) => left.replaceAll(form, HIDDEN), one).replace(hex, HIDDEN);
  const deep = (value: unknown): unknown => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(deep);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, each]) => [clean(name), deep(each)]),
    );
  };
  if (json)
    try {
      // Read first: a text may be written in escapes no form here has.
      return clean(JSON.stringify(deep(JSON.parse(text))));
    } catch {}
  // Escapes in what only looks like JSON, or was cut by the service.
  return clean(
    text.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16))),
  );
}
