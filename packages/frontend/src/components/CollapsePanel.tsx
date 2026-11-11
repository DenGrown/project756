import { useId, useState, type ReactNode } from 'react';

interface Props {
  title: string;
  hint?: string;
  right?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}

export default function CollapsePanel({ title, hint, right, defaultOpen = false, className = '', children }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();

  return (
    <section className={`panel ${className}`}>
      <div className="panel-head">
        <button
          type="button"
          className="panel-trigger"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`panel-chevron ${open ? 'open' : ''}`} aria-hidden="true">▶</span>
          <span className="panel-title">{title}</span>
          {hint && <span className="panel-hint">{hint}</span>}
        </button>
        <div className="right" onClick={(e) => e.stopPropagation()}>
          {right}
        </div>
      </div>
      {open && <div className="panel-body" id={panelId}>{children}</div>}
    </section>
  );
}
