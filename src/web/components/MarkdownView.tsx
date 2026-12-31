import React, { useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/common';
import {
  Check,
  Copy,
  Download,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderOpen,
} from 'lucide-react';
import { api } from '../api/client';

interface MarkdownViewProps {
  content: string;
  /** Only enable interactive local file citation cards in trusted session outputs */
  allowFileCitations?: boolean;
}

interface ParsedFileCitation {
  path: string;
  artifactKind?: string;
  purpose?: string;
  label?: string;
}

const CITATION_PROTOCOL = 'codex-file-citation://file?';

function parseCitationAttrs(rawAttrs: string): ParsedFileCitation | null {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(rawAttrs)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? '';
  }
  const filePath = attrs.path?.trim();
  if (!filePath) return null;
  return {
    path: filePath,
    artifactKind: attrs.artifact_kind?.trim() || undefined,
    purpose: attrs.purpose?.trim() || undefined,
    label: attrs.label?.trim() || attrs.title?.trim() || undefined,
  };
}

function encodeFileCitationUrl(c: ParsedFileCitation): string {
  const qs = new URLSearchParams();
  qs.set('path', c.path);
  if (c.artifactKind) qs.set('artifact_kind', c.artifactKind);
  if (c.purpose) qs.set('purpose', c.purpose);
  if (c.label) qs.set('label', c.label);
  return `${CITATION_PROTOCOL}${qs.toString()}`;
}

function decodeFileCitationUrl(href: string): ParsedFileCitation | null {
  if (!href.startsWith(CITATION_PROTOCOL)) return null;
  try {
    const qs = new URLSearchParams(href.slice(CITATION_PROTOCOL.length));
    const filePath = qs.get('path')?.trim();
    if (!filePath) return null;
    return {
      path: filePath,
      artifactKind: qs.get('artifact_kind') || undefined,
      purpose: qs.get('purpose') || undefined,
      label: qs.get('label') || undefined,
    };
  } catch {
    return null;
  }
}

function replaceCitationsInText(segment: string): string {
  return segment.replace(/:{1,2}codex-file-citation\{([^}\n]+)\}/g, (full, rawAttrs: string) => {
    const parsed = parseCitationAttrs(rawAttrs);
    if (!parsed) return full;
    const baseName = parsed.label || parsed.path.split(/[\\/]/).filter(Boolean).pop() || parsed.path;
    const safeLabel = baseName.replace(/[\[\]]/g, '\\$&');
    return `[${safeLabel}](${encodeFileCitationUrl(parsed)})`;
  });
}

function transformCodexFileCitations(markdown: string): string {
  if (!markdown.includes('codex-file-citation')) return markdown;
  // Split out fenced code blocks and inline code spans so we never rewrite literal code examples
  const tokenRegex = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
  const parts = markdown.split(tokenRegex);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : replaceCitationsInText(part)))
    .join('');
}

function shortenDisplayPath(filePath: string): string {
  return filePath.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

function getFileIcon(filePath: string, artifactKind?: string) {
  const lower = filePath.toLowerCase();
  if (artifactKind === 'workbook' || /\.(xlsx|xls|csv|numbers)$/.test(lower)) {
    return <FileSpreadsheet size={16} className="md-file-citation-icon is-sheet" />;
  }
  if (/\.(png|jpe?g|webp|gif|svg)$/.test(lower)) {
    return <FileImage size={16} className="md-file-citation-icon is-image" />;
  }
  if (/\.(ts|tsx|js|jsx|py|go|rs|java|json|yaml|yml|sh|sql|css|html)$/.test(lower)) {
    return <FileCode2 size={16} className="md-file-citation-icon is-code" />;
  }
  return <FileText size={16} className="md-file-citation-icon" />;
}

const FileCitationCard: React.FC<{ citation: ParsedFileCitation }> = ({ citation }) => {
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const realBaseName = citation.path.split(/[\\/]/).filter(Boolean).pop() || citation.path;
  const fileName =
    citation.label && citation.label !== realBaseName
      ? `${citation.label} (${realBaseName})`
      : realBaseName;
  const displayPath = shortenDisplayPath(citation.path);
  const downloadUrl = `/api/files/download?path=${encodeURIComponent(citation.path)}`;

  const handleOpen = async (mode: 'open' | 'reveal') => {
    setStatusMsg(null);
    try {
      await api.openLocalFile(citation.path, mode);
    } catch (err) {
      setStatusMsg((err as Error).message);
    }
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(citation.path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <span className="md-file-citation-card" title={citation.path}>
      <button
        type="button"
        className="md-file-citation-main"
        onClick={() => void handleOpen('open')}
        title={`打开文件：${citation.path}`}
      >
        {getFileIcon(citation.path, citation.artifactKind)}
        <span className="md-file-citation-meta">
          <span className="md-file-citation-name">{fileName}</span>
          <span className="md-file-citation-path mono">{displayPath}</span>
        </span>
      </button>
      <span className="md-file-citation-actions">
        <button
          type="button"
          className="md-file-citation-btn"
          title="在 Finder 中显示"
          aria-label={`在 Finder 中显示 ${fileName}`}
          onClick={() => void handleOpen('reveal')}
        >
          <FolderOpen size={13} />
        </button>
        <a
          href={downloadUrl}
          className="md-file-citation-btn"
          title="下载文件"
          aria-label={`下载 ${fileName}`}
          download={realBaseName}
        >
          <Download size={13} />
        </a>
        <button
          type="button"
          className="md-file-citation-btn"
          title={copied ? '已复制路径' : '复制文件路径'}
          aria-label={copied ? '已复制路径' : `复制 ${fileName} 路径`}
          onClick={() => void handleCopyPath()}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </button>
      </span>
      {statusMsg && <span className="md-file-citation-error">{statusMsg}</span>}
    </span>
  );
};

const CodeBlock: React.FC<{ className?: string; children: React.ReactNode }> = ({ className, children }) => {
  const [copied, setCopied] = useState(false);
  const rawCode = String(children ?? '').replace(/\n$/, '');
  const langMatch = /language-([\w-]+)/.exec(className ?? '');
  const lang = langMatch?.[1];

  const highlightedHtml = useMemo(() => {
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(rawCode, { language: lang, ignoreIllegals: true }).value;
      }
      return hljs.highlightAuto(rawCode).value;
    } catch {
      return rawCode
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  }, [rawCode, lang]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="md-code-wrap">
      <button
        type="button"
        className="md-code-copy-btn"
        aria-label={copied ? '已复制代码' : '复制代码'}
        title={copied ? '已复制' : '复制'}
        onClick={handleCopy}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
      <pre className="md-code-pre">
        <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
      </pre>
    </div>
  );
};

export const MarkdownView: React.FC<MarkdownViewProps> = ({ content, allowFileCitations = false }) => {
  const processedContent = useMemo(
    () => (allowFileCitations ? transformCodexFileCitations(content) : content),
    [content, allowFileCitations]
  );

  return (
    <div className="md-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) =>
          allowFileCitations && url.startsWith(CITATION_PROTOCOL) ? url : defaultUrlTransform(url)
        }
        components={{
          a: ({ href, children }) => {
            if (allowFileCitations && href && href.startsWith(CITATION_PROTOCOL)) {
              const citation = decodeFileCitationUrl(href);
              if (citation) {
                return <FileCitationCard citation={citation} />;
              }
            }
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
          table: ({ children }) => (
            <div className="md-table-wrap">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children, ...rest }) => {
            const text = String(children ?? '');
            const isBlock = Boolean(className) || text.includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className="md-inline-code" {...rest}>
                {children}
              </code>
            );
          },
        }}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  );
};
