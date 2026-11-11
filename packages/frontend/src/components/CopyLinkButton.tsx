import { useEffect, useRef, useState } from 'react';
import { copyText } from '../clipboard';

/**
 * Copies the direct event link of one venue.
 *
 * It must stay a sibling of the venue anchor: a button nested into a link is
 * invalid markup and would open the event instead of copying. Venue pages
 * without a direct event link keep the control disabled with a hint.
 */
export default function CopyLinkButton({
  href,
  venue,
}: {
  href: string | null;
  venue: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const title = href
    ? `Скопировать ссылку на ${venue}`
    : `Прямая ссылка на событие ${venue} пока недоступна`;

  return (
    <button
      type="button"
      className={`pv-copy-link ${copied ? 'is-copied' : ''}`}
      disabled={!href}
      title={title}
      aria-label={title}
      onClick={(event) => {
        // The row itself can be clickable: copying must not open the detail.
        event.stopPropagation();
        if (!href) return;
        void copyText(href).then(() => {
          setCopied(true);
          if (timer.current !== null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? 'скопировано' : 'ссылка'}
    </button>
  );
}
