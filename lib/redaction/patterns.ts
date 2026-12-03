// Redaction pattern store (ADR-0064): ~/.jarela/redaction-patterns.json,
// re-read on mtime change, with baked-in defaults when missing or invalid.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { getDataDir } from "@/lib/db/data-dir";

export const VALIDATOR_NAMES = ["luhn", "mod97", "personnummer_check", "credential_shape"] as const;

const PatternSchema = z.object({
  name: z.string().min(1),
  regex: z.string().min(1),
  type_hint: z.string().min(1),
  validator: z.enum(VALIDATOR_NAMES).optional(),
  enabled: z.boolean().default(true),
});

const EntropyHeuristicSchema = z.object({
  enabled: z.boolean().default(true),
  min_length: z.number().int().positive(),
  min_entropy: z.number().positive(),
  char_class: z.string().min(1),
  exclude_patterns: z.array(z.string()).default([]),
});

// Pure-digit runs (cards, phones, account numbers) have low entropy; this
// catches digits optionally joined by `separators`, counting only digits.
const DigitRunHeuristicSchema = z.object({
  enabled: z.boolean().default(true),
  min_digits: z.number().int().positive(),
  separators: z.string().min(1),
  exclude_patterns: z.array(z.string()).default([]),
});

const DEFAULT_DIGIT_RUN = {
  enabled: true,
  // Catches phones and longer; leaves OTPs, ZIPs, PINs and years alone.
  min_digits: 8,
  // `/` is excluded so dates like `2026/06/19` stay unmatched.
  separators: " -.",
  // Everyday numbers that are 8+ digits once separators are ignored:
  // dates (also inside model ids like gpt-4o-2024-08-06), IPv4 addresses,
  // plain decimals and coordinates, and Unix timestamps (s or ms).
  exclude_patterns: [
    "^(?:\\d{4}[-.]\\d{1,2}[-.]\\d{1,2}|\\d{1,2}[-.]\\d{1,2}[-.]\\d{4})$",
    "^\\d{1,3}(?:\\.\\d{1,3}){3}$",
    "^\\d+\\.\\d+$",
    "^1[5-9]\\d{8}(?:\\d{3})?$",
  ] as string[],
};

// Shared pieces for "key = value" credential patterns. Values are masked
// only when they look like data, not code: references such as
// `os.environ[...]`, `${VAR}`, `<placeholder>`, plain lower-case words
// (`string`, `required`, `none`), and function calls stay visible.
const CODE_REF = "(?!(?:os|process|env|self|this|config|settings|window|request|req|ctx|import)[.\\[]|\\$|%|\\{\\{|<)";
const NOT_PLAIN_WORD = "(?![a-z_]+(?:[\\s\"',;&)\\]}>]|$))";
const NOT_CALL = "(?![^\\s\"',;&]*\\()";
const UNQUOTED_VALUE = `${CODE_REF}${NOT_PLAIN_WORD}${NOT_CALL}[^\\s"',;&]`;
const QUOTED_VALUE = "(?!\\$\\{|\\{\\{|<)[^\"'\\r\\n]";
const PASSWORD_KEY = "(?:[Pp]ass(?:word|wd|phrase)|PASS(?:WORD|WD|PHRASE)|[_-][Ss]ecret|[_-]SECRET)";
// Any identifier whose last word names a credential (`api_key`,
// `x-api-key`, `accessToken`, `session_id`, ...). The lookbehind keeps
// `monkey`/`hotkey` out, and values must pass `credential_shape`, so unknown
// formats are caught by context rather than vendor prefix.
const CREDENTIAL_WORD_LOWER = "(?:key|apikey|token|secret|pass(?:word|wd|phrase)?|credentials?|auth|signature|cookie|session(?:[_-]?id)?|pat)";
const CREDENTIAL_WORD_UPPER = "(?:KEY|APIKEY|TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|CREDENTIALS?|AUTH|SIGNATURE|COOKIE|SESSION(?:_?ID)?|PAT)";
const CREDENTIAL_WORD_CAP = "(?:Key|Token|Secret|Pass(?:word|wd|phrase)?|Credentials?|Auth|Signature|Cookie|Session(?:Id)?)";
const CREDENTIAL_KEY =
  `(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_.-])*(?:${CREDENTIAL_WORD_LOWER}|${CREDENTIAL_WORD_UPPER}|(?:[a-z][A-Za-z0-9]*)?${CREDENTIAL_WORD_CAP})`;
const KEY_SEPARATOR = "\\s*(?:=>|[:=])\\s*";

const RedactionConfigSchema = z.object({
  patterns: z.array(PatternSchema).default([]),
  heuristics: z
    .object({
      high_entropy: EntropyHeuristicSchema,
      // Pattern files written before digit_run existed omit it; treat a
      // missing block as the default rather than silently disabling it.
      digit_run: DigitRunHeuristicSchema.default(DEFAULT_DIGIT_RUN),
    })
    .default({
      high_entropy: {
        enabled: true,
        min_length: 16,
        min_entropy: 4.0,
        char_class: "[A-Za-z0-9_=+/.-]",
        exclude_patterns: [],
      },
      digit_run: DEFAULT_DIGIT_RUN,
    }),
  field_name_allowlist: z.array(z.string()).default([]),
});

export type RedactionConfig = z.infer<typeof RedactionConfigSchema>;
type RedactionPattern = RedactionConfig["patterns"][number];

function defaultPattern(
  name: string,
  regex: string,
  type_hint: string = name,
  validator?: RedactionPattern["validator"],
): RedactionPattern {
  return { name, regex, type_hint, ...(validator ? { validator } : {}), enabled: true };
}

export const DEFAULT_REDACTION_CONFIG: RedactionConfig = {
  patterns: [
    defaultPattern("anthropic_api_key", "sk-ant-[A-Za-z0-9_-]{20,}"),
    defaultPattern("openai_api_key", "sk-(?:proj-)?[A-Za-z0-9_-]{20,}"),
    defaultPattern("aws_access_key", "AKIA[0-9A-Z]{16}"),
    defaultPattern("github_token", "gh[pousr]_[A-Za-z0-9]{36,}"),
    defaultPattern("github_fine_grained_token", "github_pat_[A-Za-z0-9_]{50,}", "github_token"),
    defaultPattern("gitlab_token", "glpat-[A-Za-z0-9_-]{20,}"),
    defaultPattern("slack_token", "xox[abposr]-[A-Za-z0-9-]{10,}"),
    defaultPattern("stripe_key", "\\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}"),
    defaultPattern("google_api_key", "AIza[A-Za-z0-9_-]{35}"),
    defaultPattern("npm_token", "\\bnpm_[A-Za-z0-9]{36}\\b"),
    defaultPattern("huggingface_token", "\\bhf_[A-Za-z0-9]{30,}\\b"),
    defaultPattern("jwt", "eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"),
    defaultPattern("pem_block", "-----BEGIN [A-Z ]+-----[\\s\\S]+?-----END [A-Z ]+-----"),
    defaultPattern("bearer_header", "Bearer\\s+[A-Za-z0-9._~+/=-]{20,}", "bearer_token"),
    defaultPattern("basic_auth_header", "(?<=[Aa]uthorization[\"']?\\s*:\\s*[\"']?[Bb]asic\\s+)[A-Za-z0-9+/]{8,}={0,2}", "basic_auth"),
    defaultPattern("us_ssn", "\\b\\d{3}-\\d{2}-\\d{4}\\b"),
    defaultPattern("swedish_personnummer", "\\b(?:\\d{2})?\\d{6}[-+]\\d{4}\\b", "swedish_personnummer", "personnummer_check"),
    defaultPattern("iban", "\\b[A-Z]{2}\\d{2}[A-Z0-9]{11,30}\\b", "iban", "mod97"),
    defaultPattern("swedish_bankgiro", "\\b\\d{3,4}-\\d{4}\\b", "swedish_bankgiro", "luhn"),
    defaultPattern("swedish_plusgiro", "\\b\\d{2,8}-\\d\\b", "swedish_plusgiro", "luhn"),
    // Credential assignments mask only the value (lookbehind keeps the key
    // visible) so the model still knows what kind of value was held back.
    // `pwd` is left out on purpose: it is the shell working-directory
    // command and shows up constantly in tool output.
    defaultPattern("password_quoted", `(?<=${PASSWORD_KEY}["']?\\s*[:=]\\s*["'])${QUOTED_VALUE}{3,}(?=["'])`, "password"),
    defaultPattern("password_assignment", `(?<=${PASSWORD_KEY}\\s*[:=]\\s*)${UNQUOTED_VALUE}{3,}`, "password"),
    defaultPattern(
      "password_phrase",
      "(?<=\\b(?:[Pp]ass(?:word|phrase|code)|PASSWORD)\\s+(?:is|was)\\s+)(?![a-z]+\\b)[^\\s\"',;]{4,}(?<!\\.)",
      "password",
    ),
    defaultPattern(
      "credential_quoted",
      `(?<=${CREDENTIAL_KEY}["']?${KEY_SEPARATOR}["'])[^"'\\r\\n]{8,}(?=["'])`,
      "credential",
      "credential_shape",
    ),
    defaultPattern(
      "credential_assignment",
      `(?<=${CREDENTIAL_KEY}${KEY_SEPARATOR})[^\\s"',;&<>(){}\\[\\]]{8,}`,
      "credential",
      "credential_shape",
    ),
    defaultPattern(
      "pin_code",
      "(?<=\\b(?:PIN|[Pp]in [Cc]ode|PIN [Cc]ode|[Pp]asscode|CVV|CVC|[Cc]vv|[Cc]vc|[Ss]ecurity [Cc]ode)(?:\\s+(?:is|was))?\\s*[:=#]?\\s*)\\d{3,8}\\b",
      "pin",
    ),
    defaultPattern(
      "labelled_private_key",
      "(?<=\\b(?:[Pp]rivate[ _-]?[Kk]ey|PRIVATE_KEY|[Ss]eed)\\W{0,4}(?:0x)?)[a-fA-F0-9]{64}\\b",
      "private_key",
    ),
    defaultPattern("us_phone", "\\(\\d{3}\\)\\s?\\d{3}[-.\\s]\\d{4}\\b", "phone"),
    defaultPattern(
      "bank_account",
      "(?<=\\b(?:[Kk]onto(?:nummer|nr\\.?)?|[Bb]ank [Aa]ccount(?: [Nn]o\\.?| [Nn]umber)?|[Aa]ccount [Nn](?:o\\.?|umber))\\s*[:#]?\\s*)\\d[\\d -]{5,}\\d",
    ),
    defaultPattern("passport_number", "(?<=\\b[Pp]assport\\s*(?:(?:[Nn]o\\.?|[Nn]umber|#)\\s*)?[:#]?\\s*)(?=[A-Z]*\\d)[A-Z0-9]{6,9}\\b"),
    defaultPattern("url_credentials", "(?<=\\b[A-Za-z][A-Za-z0-9+.-]*://[^\\s:/@]+:)[^\\s@/]+(?=@)", "url_password"),
  ],
  heuristics: {
    high_entropy: {
      enabled: true,
      // Smallest length that can reach 4.0 bits (max entropy is log2(N)).
      min_length: 16,
      min_entropy: 4.0,
      char_class: "[A-Za-z0-9_=+/.-]",
      exclude_patterns: [
        // The char class includes `=`, so allow an optional `<word>=`
        // prefix: ids stay excluded bare or as a key=value right side.
        "^(?:\\w+=)?[a-f0-9]{40}$",
        "^(?:\\w+=)?[a-f0-9]{64}$",
        "^(?:\\w+=)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        "^(?:\\w+=)?[0-9A-HJKMNP-TV-Z]{26}$",
        // Prefixed object ids (`cus_…`, `toolu_…`) up to 24 chars; longer
        // prefixed values are treated as tokens (unknown vendor prefixes).
        "^[a-z]{2,8}_[A-Za-z0-9]{14,24}$",
      ],
    },
    digit_run: DEFAULT_DIGIT_RUN,
  },
  field_name_allowlist: [
    "id", "_id", "uuid", "guid", "node_id",
    "run_id", "job_id", "task_id", "thread_id", "message_id",
    "sha", "commit", "commit_sha", "tree_sha", "parent_sha",
    "url", "uri", "href", "self", "html_url", "api_url",
  ],
};

export const REDACTION_CONFIG_FILENAME = "redaction-patterns.json";

export function getRedactionConfigPath(): string {
  return join(getDataDir(), REDACTION_CONFIG_FILENAME);
}

interface CacheEntry {
  config: RedactionConfig;
  mtimeMs: number;
}

let cache: CacheEntry | null = null;

export function clearRedactionConfigCache(): void {
  cache = null;
}

export function loadRedactionConfig(): RedactionConfig {
  const path = getRedactionConfigPath();

  if (!existsSync(path)) {
    cache = { config: DEFAULT_REDACTION_CONFIG, mtimeMs: 0 };
    return DEFAULT_REDACTION_CONFIG;
  }

  let mtimeMs = 0;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return cache?.config ?? DEFAULT_REDACTION_CONFIG;
  }

  if (cache && cache.mtimeMs === mtimeMs) return cache.config;

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return DEFAULT_REDACTION_CONFIG;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(
      `[redaction] failed to parse ${path}; using defaults: ${(err as Error).message}`,
    );
    return DEFAULT_REDACTION_CONFIG;
  }

  const result = RedactionConfigSchema.safeParse(parsed);
  if (!result.success) {
    console.warn(
      `[redaction] invalid config in ${path}; using defaults: ${result.error.message}`,
    );
    return DEFAULT_REDACTION_CONFIG;
  }

  cache = { config: upgradeLegacyDefaults(withMissingDefaultPatterns(result.data)), mtimeMs };
  return cache.config;
}

// Entropy excludes that earlier versions wrote into pattern files, mapped to
// their current form. Only exact copies of a retired default are replaced;
// excludes the user wrote are left alone.
const LEGACY_ENTROPY_EXCLUDES: Record<string, string> = {
  "^[a-f0-9]{40}$": "^(?:\\w+=)?[a-f0-9]{40}$",
  "^[a-f0-9]{64}$": "^(?:\\w+=)?[a-f0-9]{64}$",
  "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$":
    "^(?:\\w+=)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
  "^[0-9A-HJKMNP-TV-Z]{26}$": "^(?:\\w+=)?[0-9A-HJKMNP-TV-Z]{26}$",
  // Hid every prefixed token, including credentials with unknown prefixes.
  "^[a-z]{2,8}_[A-Za-z0-9]{14,}$": "^[a-z]{2,8}_[A-Za-z0-9]{14,24}$",
};

function upgradeLegacyDefaults(config: RedactionConfig): RedactionConfig {
  const excludes = config.heuristics.high_entropy.exclude_patterns;
  if (!excludes.some((p) => p in LEGACY_ENTROPY_EXCLUDES)) return config;
  return {
    ...config,
    heuristics: {
      ...config.heuristics,
      high_entropy: {
        ...config.heuristics.high_entropy,
        exclude_patterns: excludes.map((p) => LEGACY_ENTROPY_EXCLUDES[p] ?? p),
      },
    },
  };
}

// A pattern file snapshots the defaults when written, so append default
// patterns added later; users disable one with `enabled: false`.
function withMissingDefaultPatterns(config: RedactionConfig): RedactionConfig {
  const names = new Set(config.patterns.map((p) => p.name));
  const missing = DEFAULT_REDACTION_CONFIG.patterns.filter((p) => !names.has(p.name));
  return missing.length === 0 ? config : { ...config, patterns: [...config.patterns, ...missing] };
}

// Seed the default config file if missing (idempotent), e.g. before the
// settings UI opens it for editing.
export function ensureRedactionConfigFile(): string {
  const path = getRedactionConfigPath();
  if (existsSync(path)) return path;
  writeFileSync(path, JSON.stringify(DEFAULT_REDACTION_CONFIG, null, 2), "utf8");
  return path;
}
