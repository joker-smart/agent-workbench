export function redactSensitivePatternsWithCount(raw: string, customPatterns: string[] = []): { text: string; count: number } {
  let out = raw;
  let count = 0;
  const patterns: Array<[RegExp, string]> = [
    [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
    [/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/@:?#]*):([^\s/@?#]+)@/gi, '$1$2:[REDACTED_PASSWORD]@'],
    [/\bsk-[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]'],
    [/\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]'],
    [/\bgh[pousr]_[a-zA-Z0-9]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
    [/\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
    [/\bglpat-[a-zA-Z0-9_-]{16,}\b/g, '[REDACTED_GITLAB_TOKEN]'],
    [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
    [/Bearer\s+[a-zA-Z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]'],
    [/(Authorization\s*:\s*Basic|Basic)\s+[A-Za-z0-9+/]{12,}={0,2}/gi, '$1 [REDACTED_BASIC_AUTH]'],
    [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
    [/(password|passwd|密码|secret|api_?key|token|access_?token|private_?key)\s*[:=：]\s*(?!\[REDACTED_)(?:["'][^"'\r\n]+["']|[^\s,;"'，。]+)/gi, '$1=[REDACTED_SECRET]'],
    [/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]'],
    [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]'],
  ];

  for (const [re, replacement] of patterns) {
    out = out.replace(re, (...args) => {
      count++;
      let res = replacement;
      if (res.includes('$1') && typeof args[1] === 'string') res = res.replace('$1', args[1]);
      if (res.includes('$2') && typeof args[2] === 'string') res = res.replace('$2', args[2]);
      return res;
    });
  }

  for (const pattern of customPatterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    try {
      const re = new RegExp(trimmed, 'gi');
      out = out.replace(re, () => {
        count++;
        return '[REDACTED_CUSTOM]';
      });
    } catch {
      if (out.includes(trimmed)) {
        count += out.split(trimmed).length - 1;
        out = out.split(trimmed).join('[REDACTED_CUSTOM]');
      }
    }
  }

  return { text: out, count };
}

/**
 * Unified sensitive-data redaction helper used by Slack scanning and Knowledge publishing.
 */
export function redactSensitivePatterns(raw: string, customPatterns: string[] = []): string {
  return redactSensitivePatternsWithCount(raw, customPatterns).text;
}
