import { memo } from 'react';
import { renderAnsiLines, type RenderedLine } from '../lib/ansi';
import './TerminalView.css';

function RuleLine({ line }: { line: RenderedLine }) {
  let cls = line.dashed ? 'term-rule is-dashed' : 'term-rule';
  if (line.ruleClass) cls += ` ${line.ruleClass}`;
  return <div className={cls} style={line.ruleColor ? { color: line.ruleColor } : undefined} aria-hidden />;
}

/** One terminal line. Memoized on the rendered object, which is cached per screen array. */
const Line = memo(
  function Line({ line }: { line: RenderedLine }) {
    if (line.kind === 'rule') return <RuleLine line={line} />;
    // ansi_up escapes the text (escape_html stays on); only its own spans are markup.
    return <div className="term-line" dangerouslySetInnerHTML={{ __html: line.html }} />;
  },
  (a, b) =>
    a.line === b.line ||
    (a.line.kind === b.line.kind &&
      a.line.html === b.line.html &&
      a.line.ruleClass === b.line.ruleClass &&
      a.line.ruleColor === b.line.ruleColor &&
      a.line.dashed === b.line.dashed),
);

interface TerminalViewProps {
  lines: readonly string[];
  className?: string;
}

/**
 * Renders a screen's lines as reflowing pre-wrap rows. Lines are keyed by index and memoized on
 * their HTML, so a 5 Hz screen update only touches the rows that changed.
 */
export const TerminalView = memo(function TerminalView({ lines, className }: TerminalViewProps) {
  const rendered = renderAnsiLines(lines);
  return (
    <div className={className ? `term ${className}` : 'term'}>
      {rendered.map((line, i) => (
        <Line key={i} line={line} />
      ))}
    </div>
  );
});

/** Fixed-height, non-wrapping preview of selected line indices (dashboard cards). */
export const TerminalPreview = memo(function TerminalPreview({
  lines,
  indices,
}: {
  lines: readonly string[];
  indices: readonly number[];
}) {
  const rendered = renderAnsiLines(lines);
  return (
    <>
      {indices.map((i) => {
        const line = rendered[i];
        if (!line) return null;
        return line.kind === 'rule' ? (
          <RuleLine key={i} line={line} />
        ) : (
          <div key={i} className="term-pline" dangerouslySetInnerHTML={{ __html: line.html }} />
        );
      })}
    </>
  );
});
