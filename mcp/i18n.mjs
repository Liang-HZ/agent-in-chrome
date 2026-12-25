// Stagefinch — zero-dependency locale resolution & bilingual helper (zh / en).
//
// Precedence:
//   1. explicitLang argument (e.g. CLI --lang=en|zh)
//   2. STAGEFINCH_LANG (with silent fallback to legacy AGENT_IN_CHROME_LANG)
//   3. LC_ALL || LC_MESSAGES || LANG
//   4. Intl.DateTimeFormat().resolvedOptions().locale
// Returns "zh" when the first non-empty candidate starts with "zh" (case-insensitive),
// otherwise "en".

function pickLang(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  return s.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function resolveLang(explicitLang, env = process.env) {
  const fromExplicit = pickLang(explicitLang);
  if (fromExplicit) return fromExplicit;

  const e = env && typeof env === "object" ? env : process.env;
  const fromStagefinch = pickLang(e.STAGEFINCH_LANG || e.AGENT_IN_CHROME_LANG);
  if (fromStagefinch) return fromStagefinch;

  const fromPosix = pickLang(e.LC_ALL || e.LC_MESSAGES || e.LANG);
  if (fromPosix) return fromPosix;

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    const fromIntl = pickLang(intlLocale);
    if (fromIntl) return fromIntl;
  } catch {}

  return "en";
}

export const getLang = resolveLang;

export function isZh(explicitLang, env = process.env) {
  return resolveLang(explicitLang, env) === "zh";
}

export function isEn(explicitLang, env = process.env) {
  return resolveLang(explicitLang, env) === "en";
}

export function t(zh, en, explicitLang, env = process.env) {
  return isZh(explicitLang, env) ? zh : en;
}
