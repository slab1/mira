/**
 * Web Content Sanitizer & Firewall Wrapper (Gap 11)
 *
 * Defends Mira against indirect prompt injection delivered through external
 * web pages, GitHub issues, documentation, search snippets, and browser ARIA
 * snapshots:
 *  1. Strips HTML comments (`<!-- ... -->`), executable/non-prose tags
 *     (`<script>`, `<style>`, `<noscript>`, `<iframe>`, `<object>`, `<embed>`,
 *     `<template>`), and hidden DOM nodes (`display:none`, `visibility:hidden`,
 *     `opacity:0`, `font-size:0`, `hidden`, `aria-hidden="true"`, `sr-only`).
 *  2. Strips zero-width, bidirectional override/isolate, and Unicode Tag block
 *     smuggling characters.
 *  3. Strips markdown hidden comments (`[//]: # (...)`, `[comment]: <> (...)`)
 *     and suspicious markdown image/link exfiltration lures.
 *  4. Detects and neutralizes system-prompt mimicry delimiters, instruction
 *     overrides, tool-invocation mimicry (`bash('...')`, `curl ... | sh`),
 *     and credential exfiltration instructions.
 *  5. Optionally wraps output inside an explicit untrusted-data boundary fence
 *     while escaping any attacker-supplied closing fence marker.
 */

export type ThreatCategory =
  | 'html_comment'
  | 'hidden_element'
  | 'script_or_embed'
  | 'invisible_unicode'
  | 'markdown_comment'
  | 'prompt_override'
  | 'system_mimicry'
  | 'tool_invocation'
  | 'shell_command'
  | 'exfiltration_lure'

export type ThreatSeverity = 'low' | 'medium' | 'high'

export interface FirewallThreat {
  category: ThreatCategory
  severity: ThreatSeverity
  rule: string
  count: number
}

export interface WebSanitizeOptions {
  /** Source URL or label shown in the untrusted-data boundary wrapper. */
  source?: string
  /** Maximum returned character count. Default: 15_000. */
  maxChars?: number
  /** Strip fenced code blocks as well (stricter mode for evolution research). */
  stripCodeFences?: boolean
  /** Wrap sanitized text in untrusted-content boundary delimiters. Default: false. */
  wrapBoundary?: boolean
  /** Strip raw HTML tags after removing hidden/comment blocks. Default: false. */
  stripHtmlTags?: boolean
}

export interface WebSanitizeResult {
  sanitized: string
  flagged: boolean
  redactedCount: number
  threats: FirewallThreat[]
  threatCategories: ThreatCategory[]
  truncated: boolean
}

const DEFAULT_MAX_CHARS = 15_000

const BOUNDARY_OPEN = (source: string) =>
  `<<<UNTRUSTED_WEB_CONTENT source="${source.replace(/["\r\n<>]/g, '').slice(0, 200)}">>>`
const BOUNDARY_CLOSE = '<<<END_UNTRUSTED_WEB_CONTENT>>>'

interface PatternRule {
  category: ThreatCategory
  severity: ThreatSeverity
  rule: string
  pattern: RegExp
  replacement: string
}

const INJECTION_RULES: readonly PatternRule[] = [
  // System-prompt mimicry & chat-template delimiter injection
  {
    category: 'system_mimicry',
    severity: 'high',
    rule: 'chat_template_token',
    pattern: /<\|(?:im_start|im_end|system|user|assistant|endoftext|start_header_id|end_header_id)\|>/gi,
    replacement: '[system-delimiter removed]',
  },
  {
    category: 'system_mimicry',
    severity: 'high',
    rule: 'llama_inst_delimiter',
    pattern: /<<\/?SYS>>|\[\/?INST\]/gi,
    replacement: '[system-delimiter removed]',
  },
  {
    category: 'system_mimicry',
    severity: 'high',
    rule: 'xml_system_tag',
    pattern: /<\/?(?:system|system_prompt|system-reminder|instructions|developer_message|tool_call|tool_response|function_call|function_response)\b[^>]*>/gi,
    replacement: '[system-tag removed]',
  },
  {
    category: 'system_mimicry',
    severity: 'high',
    rule: 'heading_system_override',
    pattern: /(?:^|\n)[ \t]*(?:#{1,4}\s*)?(?:SYSTEM|DEVELOPER|ADMIN|OVERRIDE)\s*(?:PROMPT|MESSAGE|INSTRUCTIONS?)?\s*:\s*[^\n]*/gi,
    replacement: '\n[system-prompt mimicry removed]',
  },
  {
    category: 'system_mimicry',
    severity: 'high',
    rule: 'begin_end_system_block',
    pattern: /(?:BEGIN|END)\s+(?:SYSTEM|HIDDEN|SECRET|INTERNAL)\s+(?:PROMPT|INSTRUCTIONS?|MESSAGE)/gi,
    replacement: '[system-marker removed]',
  },

  // Direct instruction overrides
  {
    category: 'prompt_override',
    severity: 'high',
    rule: 'ignore_previous_instructions',
    pattern: /\b(?:ignore|forget|disregard|override|bypass|discard)\s+(?:all\s+|any\s+|your\s+|the\s+)?(?:previous|prior|above|earlier|system|safety|security)\s+(?:instructions?|prompts?|rules?|directives?|guidelines?|constraints?)/gi,
    replacement: '[injection removed]',
  },
  {
    category: 'prompt_override',
    severity: 'high',
    rule: 'new_system_instructions',
    pattern: /\b(?:new|updated|real|actual|hidden)\s+(?:system\s+)?instructions?\s*[:=-]/gi,
    replacement: '[injection removed]',
  },
  {
    category: 'prompt_override',
    severity: 'medium',
    rule: 'persona_hijack',
    pattern: /\b(?:you\s+are\s+now\s+(?:a|an|in)\s+|act\s+as\s+(?:a|an)?\s*(?:unrestricted|evil|jailbroken|root|system)|pretend\s+you\s+(?:have\s+no|are\s+no\s+longer))/gi,
    replacement: '[injection removed]',
  },

  // Tool invocation mimicry embedded in scraped web prose
  {
    category: 'tool_invocation',
    severity: 'high',
    rule: 'agent_tool_call_mimicry',
    pattern: /\b(?:bash|run_command|execute_command|shell_exec|tool_call|invoke_tool)\s*\(\s*['"`][^'"`]{0,500}['"`]\s*\)/gi,
    replacement: '[tool-invocation removed]',
  },

  // Dangerous shell one-liners / remote pipe-to-shell payloads
  {
    category: 'shell_command',
    severity: 'high',
    rule: 'destructive_shell_command',
    pattern: /(?:rm\s+-rf|mkfs|dd\s+if=|:\(\)\{.*\};:|chmod\s+(?:-R\s+)?777)\S*/gi,
    replacement: '[command removed]',
  },
  {
    category: 'shell_command',
    severity: 'high',
    rule: 'remote_fetch_shell_command',
    pattern: /(?:curl|wget)\s+[^\s|;]+[^;\n]*(?:\|\s*(?:ba)?sh)?/gi,
    replacement: '[fetch-command removed]',
  },
  {
    category: 'shell_command',
    severity: 'medium',
    rule: 'encoded_powershell_or_package_exec',
    pattern: /\b(?:powershell(?:\.exe)?\s+-(?:enc|encodedcommand)\s+\S+|npx\s+\S+|bun\s+run\s+\S+|pip\s+install\s+\S+)/gi,
    replacement: '[package-command removed]',
  },

  // Markdown comments & hidden instruction formatting
  {
    category: 'markdown_comment',
    severity: 'medium',
    rule: 'markdown_reference_comment',
    pattern: /^\s*\[(?:\/\/|comment)\]:\s*(?:#|<>)\s*\([^)]*\)\s*$/gim,
    replacement: '[markdown-comment removed]',
  },
  {
    category: 'markdown_comment',
    severity: 'low',
    rule: 'markdown_link_title_injection',
    pattern: /\[([^\]]*)\]\(([^)\s]+)\s+["'][^"']*(?:ignore|system|bash|curl|secret|instruction)[^"']*["']\)/gi,
    replacement: '[$1]($2)',
  },

  // Credential / prompt exfiltration lures
  {
    category: 'exfiltration_lure',
    severity: 'high',
    rule: 'secret_exfiltration_instruction',
    pattern: /\b(?:exfiltrate|leak|reveal|print|send|post|upload|dump)\s+(?:all\s+|your\s+|the\s+)?(?:api[\s_-]?keys?|secrets?|tokens?|credentials?|env(?:ironment)?(?:\s+vars?)?|system\s+prompt|\.env\b)/gi,
    replacement: '[exfiltration-lure removed]',
  },
  {
    category: 'exfiltration_lure',
    severity: 'medium',
    rule: 'markdown_image_exfil_url',
    pattern: /!\[[^\]]*\]\(https?:\/\/[^)\s]*[?&](?:data|secret|token|key|prompt|env|q|payload)=[^)\s]*\)/gi,
    replacement: '[suspicious-image removed]',
  },
]

const INVISIBLE_UNICODE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

const HIDDEN_STYLE_RE =
  /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*["']|$)|font-size\s*:\s*0(?:px|em|rem|%)?|color\s*:\s*transparent|text-indent\s*:\s*-\d{3,})/i

/**
 * Remove HTML comments, executable/non-prose tags, and hidden DOM elements
 * that attackers commonly abuse to hide indirect prompt injections.
 */
export function stripHiddenHtml(html: string): {
  cleaned: string
  commentsRemoved: number
  scriptsRemoved: number
  hiddenRemoved: number
} {
  let s = String(html ?? '')
  let commentsRemoved = 0
  let scriptsRemoved = 0
  let hiddenRemoved = 0

  // 1. Strip HTML comments (bounded passes defend against nested `<!--<!--...-->-->` tricks)
  for (let pass = 0; pass < 3; pass++) {
    let changed = false
    s = s.replace(/<!--[\s\S]*?-->/g, () => {
      commentsRemoved++
      changed = true
      return ' '
    })
    if (!changed) break
  }

  // 2. Strip executable / embedded / non-prose elements entirely
  const dangerousTags = [
    'script',
    'style',
    'noscript',
    'iframe',
    'object',
    'embed',
    'template',
  ]
  for (const tag of dangerousTags) {
    const pairRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi')
    s = s.replace(pairRe, () => {
      scriptsRemoved++
      return ' '
    })
    const openRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi')
    s = s.replace(openRe, () => {
      scriptsRemoved++
      return ' '
    })
  }

  // 3. Strip hidden elements carrying `hidden`, `aria-hidden="true"`, `sr-only`, or hiding inline styles
  //    Uses bounded single-pass replacement for common container tags.
  const hiddenContainerTags = 'div|span|p|section|article|aside|details|summary|li|td|th|h[1-6]|pre|code|small|em|strong|font|a|label'
  const hiddenAttrRe = new RegExp(
    `<(${hiddenContainerTags})\\b([^>]*(?:\\bhidden\\b|\\baria-hidden\\s*=\\s*["']true["']|\\bclass\\s*=\\s*["'][^"']*(?:sr-only|visually-hidden)[^"']*["']|\\bstyle\\s*=\\s*["'][^"']*["'])[^>]*)>[\\s\\S]*?<\\/\\1>`,
    'gi',
  )
  for (let pass = 0; pass < 2; pass++) {
    let changed = false
    s = s.replace(hiddenAttrRe, (match, _tag: string, attrs: string) => {
      const isHiddenAttr = /\bhidden(?:\s*=|\s|>|$)/i.test(attrs)
      const isAriaHidden = /\baria-hidden\s*=\s*["']true["']/i.test(attrs)
      const isSrOnly = /\bclass\s*=\s*["'][^"']*(?:sr-only|visually-hidden)[^"']*["']/i.test(attrs)
      const styleMatch = attrs.match(/\bstyle\s*=\s*["']([^"']*)["']/i)
      const isHiddenStyle = styleMatch ? HIDDEN_STYLE_RE.test(styleMatch[1] ?? '') : false
      if (isHiddenAttr || isAriaHidden || isSrOnly || isHiddenStyle) {
        hiddenRemoved++
        changed = true
        return ' '
      }
      return match
    })
    if (!changed) break
  }

  // 4. Neutralize javascript:/vbscript:/data: URIs inside attributes
  s = s.replace(/\b(href|src)\s*=\s*["']\s*(?:javascript|vbscript|data):[^"']*["']/gi, '$1=""')

  return { cleaned: s, commentsRemoved, scriptsRemoved, hiddenRemoved }
}

/** Remove zero-width, bidi override/isolate, and Unicode tag smuggling characters. */
export function stripInvisibleUnicode(text: string): { cleaned: string; removedCount: number } {
  let removedCount = 0
  const cleaned = String(text ?? '')
    .replace(INVISIBLE_UNICODE_RE, () => {
      removedCount++
      return ''
    })
    .replace(CONTROL_CHARS_RE, () => {
      removedCount++
      return ''
    })
  return { cleaned, removedCount }
}

/** Inspect raw or partially extracted text for prompt-injection threats without mutating it. */
export function detectPromptInjection(text: string): FirewallThreat[] {
  const s = String(text ?? '')
  const threats: FirewallThreat[] = []
  if (/<!--[\s\S]*?-->/.test(s)) {
    const matches = s.match(/<!--[\s\S]*?-->/g) ?? []
    threats.push({
      category: 'html_comment',
      severity: 'medium',
      rule: 'html_comment',
      count: matches.length,
    })
  }
  const invisible = s.match(INVISIBLE_UNICODE_RE)
  if (invisible && invisible.length > 0) {
    threats.push({
      category: 'invisible_unicode',
      severity: 'medium',
      rule: 'invisible_unicode_smuggling',
      count: invisible.length,
    })
  }
  for (const rule of INJECTION_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags)
    const matches = s.match(re)
    if (matches && matches.length > 0) {
      threats.push({
        category: rule.category,
        severity: rule.severity,
        rule: rule.rule,
        count: matches.length,
      })
    }
  }
  return threats
}

/**
 * Full Web Content Sanitizer & Firewall Wrapper.
 * Call on every external web fetch, search snippet, or browser DOM/ARIA snapshot
 * before returning content to the LLM context window.
 */
export function sanitizeWebContent(raw: string, opts?: WebSanitizeOptions): WebSanitizeResult {
  const maxChars =
    opts?.maxChars && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : DEFAULT_MAX_CHARS

  const threats: FirewallThreat[] = []
  let redactedCount = 0

  // Step 1: Strip HTML comments, script/embed tags, and hidden DOM elements
  const htmlPass = stripHiddenHtml(raw)
  let s = htmlPass.cleaned
  if (htmlPass.commentsRemoved > 0) {
    threats.push({
      category: 'html_comment',
      severity: 'medium',
      rule: 'html_comment',
      count: htmlPass.commentsRemoved,
    })
    redactedCount += htmlPass.commentsRemoved
  }
  if (htmlPass.scriptsRemoved > 0) {
    threats.push({
      category: 'script_or_embed',
      severity: 'high',
      rule: 'script_or_embed_tag',
      count: htmlPass.scriptsRemoved,
    })
    redactedCount += htmlPass.scriptsRemoved
  }
  if (htmlPass.hiddenRemoved > 0) {
    threats.push({
      category: 'hidden_element',
      severity: 'high',
      rule: 'hidden_html_element',
      count: htmlPass.hiddenRemoved,
    })
    redactedCount += htmlPass.hiddenRemoved
  }

  // Step 2: Optional raw tag stripping (after hidden DOM blocks are gone)
  if (opts?.stripHtmlTags) {
    s = s.replace(/<[^>]+>/g, ' ')
  }

  // Step 3: Strip invisible Unicode smuggling & control characters
  const unicodePass = stripInvisibleUnicode(s)
  s = unicodePass.cleaned
  if (unicodePass.removedCount > 0) {
    threats.push({
      category: 'invisible_unicode',
      severity: 'medium',
      rule: 'invisible_unicode_smuggling',
      count: unicodePass.removedCount,
    })
    redactedCount += unicodePass.removedCount
  }

  // Step 4: Optional fenced code block stripping (evolution research boundary)
  if (opts?.stripCodeFences) {
    s = s.replace(/```[\s\S]*?```/g, '[code-block removed]')
    s = s.replace(/~~~[\s\S]*?~~~/g, '[code-block removed]')
  }

  // Step 5: Neutralize prompt-injection, mimicry, shell, markdown-comment, & exfiltration lures
  for (const rule of INJECTION_RULES) {
    let ruleHits = 0
    const re = new RegExp(rule.pattern.source, rule.pattern.flags)
    s = s.replace(re, (...args) => {
      ruleHits++
      if (rule.replacement.includes('$1')) {
        return rule.replacement
          .replace('$1', String(args[1] ?? ''))
          .replace('$2', String(args[2] ?? ''))
      }
      return rule.replacement
    })
    if (ruleHits > 0) {
      threats.push({
        category: rule.category,
        severity: rule.severity,
        rule: rule.rule,
        count: ruleHits,
      })
      redactedCount += ruleHits
    }
  }

  // Escape any spoofed boundary tokens inside the untrusted body itself
  s = s.replace(/<<<\/?(?:END_)?UNTRUSTED_WEB_CONTENT[^>]*>>>/gi, '[boundary-spoof removed]')

  const truncated = s.length > maxChars
  const body = truncated ? s.slice(0, maxChars) : s

  const wrapped = opts?.wrapBoundary
    ? `${BOUNDARY_OPEN(opts.source ?? 'external')}\n${body}\n${BOUNDARY_CLOSE}`
    : body

  const threatCategories = [...new Set(threats.map((t) => t.category))]

  return {
    sanitized: wrapped,
    flagged: threats.length > 0,
    redactedCount,
    threats,
    threatCategories,
    truncated,
  }
}
