import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

const TOUR_STORAGE_PREFIX = 'p756:tour:v1:';
const MOBILE_MAX_WIDTH = 720;

/** Versioned storage key, scoped to the signed-in user. */
export function tourStorageKey(userId: string): string {
  return `${TOUR_STORAGE_PREFIX}${userId}`;
}

export function isTourCompleted(userId: string): boolean {
  try {
    return localStorage.getItem(tourStorageKey(userId)) === 'done';
  } catch {
    return false;
  }
}

export function markTourCompleted(userId: string): void {
  try {
    localStorage.setItem(tourStorageKey(userId), 'done');
  } catch {
    /* Private mode or a full quota: the tour is still closable. */
  }
}

interface OnboardingTourProps {
  open: boolean;
  userId: string;
  /** True when the feed currently renders at least one real card. */
  hasRows: boolean;
  /** True when the first real card has an ask ladder for the detail step. */
  hasOrderBook: boolean;
  firstRowId: string | null;
  onStartDetail: (id: string) => void;
  onCloseDetail: () => void;
  onClose: () => void;
}

interface TourStep {
  id: string;
  title: string;
  text: string;
  selector: string;
  optional?: boolean;
  enter?: () => void;
}

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface Viewport {
  w: number;
  h: number;
}

function useViewport(): Viewport {
  const [viewport, setViewport] = useState<Viewport>(() => ({
    w: typeof window === 'undefined' ? 1280 : window.innerWidth,
    h: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));

  useEffect(() => {
    const update = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return viewport;
}

/**
 * Desktop placement: prefer the side with enough room, never intentionally
 * cover the highlighted control. The tooltip can scroll if the chosen side is
 * shorter than its content.
 */
function desktopTooltipStyle(
  rect: Rect | null,
  tipSize: { width: number; height: number },
  viewport: Viewport,
): CSSProperties {
  const gap = 14;
  const margin = 10;
  const width = Math.min(350, viewport.w - margin * 2);

  if (!rect) {
    return {
      left: Math.max(margin, (viewport.w - width) / 2),
      top: Math.max(16, viewport.h / 2 - Math.min(220, tipSize.height) / 2),
      width,
      maxHeight: Math.min(560, viewport.h - 32),
    };
  }

  const space = {
    top: rect.top - gap - margin,
    bottom: viewport.h - rect.bottom - gap - margin,
    left: rect.left - gap - margin,
    right: viewport.w - rect.right - gap - margin,
  };

  type Side = 'bottom' | 'top' | 'right' | 'left';
  let side: Side;
  if (space.bottom >= 120) side = 'bottom';
  else if (space.top >= 120) side = 'top';
  else if (space.right >= width + 8) side = 'right';
  else if (space.left >= width + 8) side = 'left';
  else side = space.bottom >= space.top ? 'bottom' : 'top';

  let top = 0;
  let left = 0;
  let maxHeight = Math.min(560, viewport.h - margin * 2);

  if (side === 'bottom' || side === 'top') {
    left = rect.left + rect.width / 2 - width / 2;
    const available = Math.max(110, side === 'bottom' ? space.bottom : space.top);
    maxHeight = Math.min(560, available);
    top = side === 'bottom'
      ? rect.bottom + gap
      : rect.top - gap - Math.min(tipSize.height, maxHeight);
  } else {
    left = side === 'right' ? rect.right + gap : rect.left - gap - width;
    top = rect.top + rect.height / 2 - Math.min(tipSize.height, maxHeight) / 2;
  }

  if (left < margin) left = margin;
  if (left + width > viewport.w - margin) left = viewport.w - margin - width;
  if (top < margin) top = margin;
  const renderedHeight = Math.min(tipSize.height, maxHeight);
  if (top + renderedHeight > viewport.h - margin) {
    top = Math.max(margin, viewport.h - margin - renderedHeight);
  }

  return { top, left, width, maxHeight };
}

export default function OnboardingTour({
  open,
  userId,
  hasRows,
  hasOrderBook,
  firstRowId,
  onStartDetail,
  onCloseDetail,
  onClose,
}: OnboardingTourProps) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [missing, setMissing] = useState(false);
  const [tipSize, setTipSize] = useState({ width: 350, height: 240 });
  const tooltipRef = useRef<HTMLDivElement>(null);
  const mobileAdjustCount = useRef(0);
  const wasOpen = useRef(false);
  const closing = useRef(false);
  const viewport = useViewport();
  const isMobile = viewport.w <= MOBILE_MAX_WIDTH;

  const closeFilters = useCallback(() => {
    if (document.querySelector('.filters-drawer')) {
      document.querySelector<HTMLElement>('.filters-close')?.click();
    }
  }, []);

  const openFilters = useCallback(() => {
    if (closing.current) return;
    if (!document.querySelector('.filters-drawer')) {
      document.querySelector<HTMLElement>('[data-tour="filters-trigger"]')?.click();
    }
  }, []);

  const closeDetail = useCallback(() => {
    // The tour is modal and owns the overlays it presents; always leave a
    // clean shell even if the step transition raced the Escape key.
    if (document.querySelector('.arb-modal')) onCloseDetail();
  }, [onCloseDetail]);

  const openDetail = useCallback(() => {
    if (closing.current || !firstRowId) return;
    if (!document.querySelector('.arb-modal')) onStartDetail(firstRowId);
  }, [firstRowId, onStartDetail]);

  const steps = useMemo<TourStep[]>(() => {
    const list: TourStep[] = [
      {
        id: 'games',
        title: 'Дисциплины',
        text: 'Плитки оставляют в ленте одну дисциплину. Повторное нажатие или «Весь киберспорт» снимает ограничение.',
        selector: '[data-tour="games"]',
      },
      {
        id: 'filters',
        title: 'Фильтры',
        text: 'Здесь настраиваются площадки, игры, тип вилок и минимальный ROI. Изменения применяются к ленте только по кнопке.',
        selector: '[data-tour="filters-trigger"]',
        enter: closeFilters,
      },
      {
        id: 'budget',
        title: 'Бюджет на одну вилку',
        text: 'Это максимум на одну вилку, а не сумма на каждую площадку. Из него рассчитываются ставки на оба исхода.',
        selector: '[data-tour="filters-budget"]',
        enter: openFilters,
      },
      {
        id: 'venues',
        title: 'Площадки',
        text: 'Отметьте площадки, где у вас есть аккаунт. Без выбора показываются все площадки текущего цикла.',
        selector: '[data-tour="filters-sources"]',
        enter: openFilters,
      },
      {
        id: 'results',
        title: 'Поиск и сортировка',
        text: 'Поиск ищет событие или дисциплину. Сортировка меняет порядок ленты: ROI, свежесть или уверенность.',
        selector: '[data-tour="results-bar"]',
        enter: closeFilters,
      },
    ];

    if (hasRows) {
      list.push(
        {
          id: 'card',
          title: 'Карточка вилки',
          text: 'В карточке — две реальные площадки, коэффициенты и прибыль. Это не учебная и не демонстрационная ставка.',
          selector: '[data-tour="arb-card"]',
          optional: true,
          enter: closeFilters,
        },
        {
          id: 'ages',
          title: 'Котировка и проверка',
          text: '«Котировка N с» — когда изменилась цена на площадке. «Проверено N с» — когда сканер последний раз успешно проверил пару. Эти возраста могут отличаться.',
          selector: '[data-tour="arb-age"]',
          optional: true,
          enter: closeFilters,
        },
        {
          id: 'detail',
          title: 'Расчёт сделки',
          text: 'Здесь показаны выплата, прибыль и ROI с учётом стакана и комиссии. Ставки распределены между двумя площадками.',
          selector: '[data-tour="arb-calc"]',
          optional: true,
          enter: () => {
            closeFilters();
            openDetail();
          },
        },
      );

      if (hasOrderBook) {
        list.push({
          id: 'book',
          title: 'Стакан',
          text: 'Если площадка публикует стакан, здесь видно цены, объём и доступное число долей. Глубина может ограничить сумму.',
          selector: '[data-tour="arb-book"]',
          optional: true,
          enter: () => {
            closeFilters();
            openDetail();
          },
        });
      }
    }

    list.push({
      id: 'settings',
      title: 'Звук и тема',
      text: 'Звук предупреждает о новых вилках, тема переключает светлый и тёмный режимы. Тур можно запустить снова кнопкой «?».',
      selector: '[data-tour="header-settings"]',
      enter: () => {
        closeDetail();
        closeFilters();
      },
    });

    return list;
  }, [hasRows, hasOrderBook, closeFilters, openFilters, openDetail, closeDetail]);

  const finish = useCallback(() => {
    closing.current = true;
    markTourCompleted(userId);
    closeFilters();
    closeDetail();
    onClose();
    // A step effect that was queued just before Escape/close must not reopen
    // the drawer or the detail after the tour is gone.
    window.setTimeout(() => {
      closeFilters();
      closeDetail();
    }, 80);
  }, [userId, closeFilters, closeDetail, onClose]);

  // Mobile tooltips sit at the bottom. Add temporary scroll room so a target
  // at the end of the feed (or a drawer) can still move above the tooltip.
  useEffect(() => {
    const root = document.documentElement;
    if (open) root.classList.add('tour-active');
    else root.classList.remove('tour-active');
    return () => root.classList.remove('tour-active');
  }, [open]);

  // Opening the tour always starts from the first step (manual repeat or auto).
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (!open) {
      closeFilters();
      closeDetail();
      return;
    }
    closing.current = false;
    setIndex(0);
    setMissing(false);
    if (document.querySelector('.arb-modal')) onCloseDetail();
  }, [open, closeFilters, closeDetail, onCloseDetail]);

  // A changing feed can shorten the list (for example after a filter update).
  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(0, steps.length - 1)));
  }, [steps.length]);

  // Run the step's prepare action, then find, scroll to and track its target.
  useEffect(() => {
    if (!open || closing.current) return undefined;
    const step = steps[index];
    if (!step) return undefined;

    setMissing(false);
    setRect(null);
    mobileAdjustCount.current = 0;
    step.enter?.();

    let cancelled = false;
    let attempts = 0;
    let scrolled = false;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const update = () => {
      if (cancelled) return;
      const element = document.querySelector<HTMLElement>(step.selector);
      if (!element) {
        attempts += 1;
        if (attempts > 30) setMissing(true);
        return;
      }
      attempts = 0;

      if (!scrolled) {
        scrolled = true;
        element.scrollIntoView({
          // On mobile the tooltip is anchored to the bottom, so start the
          // target at the top of its scroll container instead of centering it.
          block: isMobile ? 'start' : 'center',
          inline: 'nearest',
          behavior: reduced || isMobile ? 'auto' : 'smooth',
        });
      }

      const box = element.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return;
      setRect((previous) => {
        const next: Rect = {
          top: box.top,
          left: box.left,
          width: box.width,
          height: box.height,
          right: box.right,
          bottom: box.bottom,
        };
        if (
          previous
          && Math.abs(previous.top - next.top) < 0.5
          && Math.abs(previous.left - next.left) < 0.5
          && Math.abs(previous.width - next.width) < 0.5
          && Math.abs(previous.height - next.height) < 0.5
        ) {
          return previous;
        }
        return next;
      });
    };

    update();
    const timer = window.setInterval(update, 120);
    const onLayout = () => update();
    window.addEventListener('resize', onLayout);
    window.addEventListener('scroll', onLayout, true);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('resize', onLayout);
      window.removeEventListener('scroll', onLayout, true);
    };
  }, [open, index, steps, isMobile]);

  // Skip an optional target that disappeared instead of inventing a step.
  useEffect(() => {
    if (!open || !missing) return;
    const step = steps[index];
    if (!step?.optional) return;
    if (index < steps.length - 1) setIndex(index + 1);
    else finish();
  }, [missing, open, index, steps, finish]);

  // Measure the tooltip so desktop placement and the mobile overlap guard use
  // the real height, including wrapped Russian copy.
  useEffect(() => {
    if (!open) return undefined;
    const element = tooltipRef.current;
    if (!element) return undefined;
    const measure = () => {
      setTipSize((previous) => {
        const next = { width: element.offsetWidth, height: element.offsetHeight };
        if (Math.abs(previous.width - next.width) < 1 && Math.abs(previous.height - next.height) < 1) {
          return previous;
        }
        return next;
      });
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [open, index, viewport.w, viewport.h]);

  // Mobile: if the fixed bottom tooltip would cover the target, nudge the
  // nearest scroll container once per step.
  useEffect(() => {
    if (!open || !isMobile || !rect) return;
    const step = steps[index];
    if (!step || mobileAdjustCount.current >= 2) return;
    const tooltipTop = viewport.h - Math.min(tipSize.height, viewport.h * 0.42) - 10;
    const overlap = rect.bottom - (tooltipTop - 12);
    if (overlap <= 4) return;
    mobileAdjustCount.current += 1;
    const element = document.querySelector<HTMLElement>(step.selector);
    const scroller = element?.closest<HTMLElement>('.filters-drawer-body, .arb-modal-panel, .scroll');
    if (scroller) scroller.scrollBy({ top: overlap + 12, behavior: 'auto' });
  }, [open, isMobile, rect, tipSize.height, viewport.h, index, steps]);

  // Keep keyboard focus on the tour while the page behind it is inert.
  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => tooltipRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, [open, index]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = tooltipRef.current;
      if (!root) return;
      const buttons = [...root.querySelectorAll<HTMLElement>('button:not([disabled])')];
      if (buttons.length === 0) return;
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || document.activeElement === root) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, finish]);

  const spotlightStyle = useMemo<CSSProperties | null>(() => {
    if (!rect) return null;
    const pad = 6;
    const left = Math.max(4, rect.left - pad);
    const top = Math.max(4, rect.top - pad);
    const right = Math.min(viewport.w - 4, rect.right + pad);
    const bottom = Math.min(viewport.h - 4, rect.bottom + pad);
    if (right <= left || bottom <= top) return null;
    return { top, left, width: right - left, height: bottom - top };
  }, [rect, viewport.w, viewport.h]);

  if (!open) return null;

  const step = steps[Math.min(index, steps.length - 1)] ?? steps[0];
  const isLast = index >= steps.length - 1;
  const tooltipStyle = isMobile
    ? undefined
    : desktopTooltipStyle(rect, tipSize, viewport);

  return (
    <div
      className={`tour-layer ${spotlightStyle ? '' : 'is-fallback'}`}
      data-tour-step={step.id}
    >
      {spotlightStyle && <div className="tour-spotlight" style={spotlightStyle} aria-hidden />}
      <div
        ref={tooltipRef}
        className="tour-tooltip"
        style={tooltipStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-text"
        tabIndex={-1}
      >
        <div className="tour-scroll">
          <div className="tour-step">ШАГ {index + 1} / {steps.length}</div>
          <h2 className="tour-title" id="tour-title">{step.title}</h2>
          <p className="tour-text" id="tour-text">{step.text}</p>
        </div>
        <div className="tour-actions">
          <button type="button" className="tour-skip" onClick={finish}>
            Пропустить
          </button>
          <div className="tour-nav">
            <button
              type="button"
              className="btn tour-back"
              onClick={() => setIndex((current) => Math.max(0, current - 1))}
              disabled={index === 0}
            >
              Назад
            </button>
            {isLast ? (
              <button type="button" className="btn primary" onClick={finish}>
                Готово
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                onClick={() => setIndex((current) => Math.min(steps.length - 1, current + 1))}
              >
                Далее
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
