import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { PrismLight as SyntaxHighlighter } from 'react-syntax-highlighter';
import markup from 'react-syntax-highlighter/dist/esm/languages/prism/markup';
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript';
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
import jsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx';
import tsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx';
import java from 'react-syntax-highlighter/dist/esm/languages/prism/java';
import json from 'react-syntax-highlighter/dist/esm/languages/prism/json';
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash';
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python';
import yaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml';
import markdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown';
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark';
import oneLight from 'react-syntax-highlighter/dist/esm/styles/prism/one-light';
import { Check, Copy, FileCode2 } from 'lucide-react';
import { copyText, cn } from '../../lib/utils';
import { useTheme } from '../ui/ThemeProvider';
import { useToast } from '../ui/ToastProvider';

SyntaxHighlighter.registerLanguage('markup', markup);
SyntaxHighlighter.registerLanguage('javascript', javascript);
SyntaxHighlighter.registerLanguage('typescript', typescript);
SyntaxHighlighter.registerLanguage('jsx', jsx);
SyntaxHighlighter.registerLanguage('tsx', tsx);
SyntaxHighlighter.registerLanguage('java', java);
SyntaxHighlighter.registerLanguage('json', json);
SyntaxHighlighter.registerLanguage('bash', bash);
SyntaxHighlighter.registerLanguage('python', python);
SyntaxHighlighter.registerLanguage('yaml', yaml);
SyntaxHighlighter.registerLanguage('markdown', markdown);

const supportedLanguages = new Set(['markup', 'html', 'xml', 'javascript', 'js', 'typescript', 'ts', 'jsx', 'tsx', 'java', 'json', 'bash', 'sh', 'shell', 'python', 'py', 'yaml', 'yml', 'markdown', 'md']);
const languageAliases: Record<string, string> = {
  html: 'markup', xml: 'markup', js: 'javascript', ts: 'typescript', sh: 'bash', shell: 'bash', py: 'python', yml: 'yaml', md: 'markdown',
};

interface CodeBlockProps {
  code: string;
  language?: string;
}

/** Code is rendered as React elements by Prism; raw model HTML is never injected into the DOM. */
function CodeBlock({ code, language = 'text' }: CodeBlockProps) {
  const { theme } = useTheme();
  const { pushToast } = useToast();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const normalized = language.toLowerCase();
  const prismLanguage = languageAliases[normalized] ?? normalized;

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  async function handleCopy(): Promise<void> {
    try {
      await copyText(code);
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch (error) {
      setCopied(false);
      pushToast({ variant: 'error', title: '代码复制失败', description: error instanceof Error ? error.message : '请手动选择代码复制' });
    }
  }

  return (
    <div className="group/code my-4 overflow-hidden rounded-xl border border-line bg-subtle/80 shadow-sm">
      <div className="flex h-9 items-center justify-between border-b border-line/80 bg-surface/70 px-3">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.08em] text-faint">
          <FileCode2 className="h-3.5 w-3.5" />
          {language}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={cn(
            'flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            copied ? 'text-success' : 'text-muted hover:bg-subtle hover:text-ink',
          )}
          aria-label={copied ? '代码已复制' : '复制代码'}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <div className="code-scroll max-w-full overflow-x-auto">
        <SyntaxHighlighter
          language={supportedLanguages.has(normalized) ? prismLanguage : 'text'}
          style={theme === 'dark' ? oneDark : oneLight}
          PreTag="div"
          customStyle={{ margin: 0, padding: '16px', background: 'transparent', fontSize: '12.5px', lineHeight: '1.7' }}
          codeTagProps={{ style: { fontFamily: '"JetBrains Mono", "SFMono-Regular", Consolas, monospace', background: 'transparent' } }}
        >
          {code}
        </SyntaxHighlighter>
      </div>
    </div>
  );
}

const components: Components = {
  // React Markdown normally wraps code in <pre>; the block renderer already owns that container.
  pre: ({ children }) => <>{children}</>,
  code: ({ node: _node, className, children, ...props }) => {
    const raw = String(children);
    const match = /language-([\w-]+)/.exec(className ?? '');
    const isBlock = Boolean(match) || raw.includes('\n');
    if (isBlock) return <CodeBlock code={raw.replace(/\n$/, '')} language={match?.[1] ?? 'text'} />;
    return <code className={className} {...props}>{children}</code>;
  },
  a: ({ node: _node, href, children, ...props }) => (
    <a
      href={href}
      target={href?.startsWith('http') ? '_blank' : undefined}
      rel={href?.startsWith('http') ? 'noreferrer noopener' : undefined}
      {...props}
    >
      {children}
    </a>
  ),
};

/** GFM is enabled while skipHtml and React Markdown's safe URL transform block raw HTML and javascript URLs. */
export function MarkdownView({ content, className }: { content: string; className?: string }) {
  return (
    <div className={cn('prose prose-neutral dark:prose-invert markdown-body max-w-none', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
