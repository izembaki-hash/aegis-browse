const SENSITIVE_KEY_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|access-token|refresh-token|id-token|csrf-token|x-csrf-token|x-xsrf-token|fb_dtsg|password|passwd|secret|client_secret|session|sessionid|token)$/i;

const SENSITIVE_QUERY_RE =
  /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|sig|signature|code|session|sessionid|auth)=)([^&#\s]+)/gi;

const TOKEN_PATTERNS = [
  // Bearer / Basic auth headers inline
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  // JWT tokens
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, "[REDACTED_JWT]"],
  // OpenAI / Stripe / generic sk- keys
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED_KEY]"],
  // GitHub tokens
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, "[REDACTED_GH_TOKEN]"],
  // Google API keys (legacy AIza... and newer AQ.... keys)
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]"],
  [/\bAQ\.[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]"],
  // Slack tokens
  [/\bxox[baprs]-[0-9A-Za-z-]{16,}/g, "[REDACTED_SLACK_TOKEN]"],
  // Cookie & generic secret key=value assignments inline strings
  [
    /\b(sessionid|connect\.sid|c_user|xs|SAPISID|SID|HSID|SSID|__Secure-[\w-]+|token|access_token|refresh_token|api_key|apikey|secret|password)=([^;\s"'&,)]+)/gi,
    "$1=[REDACTED]",
  ],
];

export function redactText(input) {
  if (typeof input !== "string" || input.length === 0) return input;
  let out = input.replace(SENSITIVE_QUERY_RE, "$1[REDACTED]");
  for (const [re, replacement] of TOKEN_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = typeof v === "string" ? redactText(v) : v;
    }
  }
  return out;
}

export function redactDeep(value, depth = 0) {
  if (depth > 8) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactDeep(v, depth + 1);
    }
  }
  return out;
}
