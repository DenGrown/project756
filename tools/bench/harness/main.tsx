import React, { Profiler, useEffect, useRef } from 'react';
import ReactDOM from 'react-dom/client';
import ArbRow from '../../../packages/frontend/src/components/ArbRow';
import { venueLabel } from '../../../packages/frontend/src/venueMeta';
import '../../../packages/frontend/src/index.css';
import { makeOpportunities } from './fixture';

type Phase = 'mount' | 'update' | 'nested-update';

interface RenderStat {
  mount: number;
  update: number;
  total: number;
  actualMs: number;
  baseMs: number;
  lastCommitMs: number;
}

interface MutationStat {
  batches: number;
  records: number;
  lastAt: number;
}

const params = new URLSearchParams(window.location.search);
const count = Math.max(1, Math.min(500, Number(params.get('count')) || 4));
const layout = params.get('layout') === 'list' ? 'list' : 'grid';
const experiment = params.get('exp');
const opportunities = makeOpportunities(count);
const experimentCss = experiment === 'cv'
  ? '.arb-card{content-visibility:auto;contain-intrinsic-size:auto 324px}'
  : experiment === 'contain'
    ? '.arb-card{contain:layout style}'
    : '';

const bench = {
  count,
  layout,
  ready: false,
  mountedAt: 0,
  paintedAt: 0,
  readyAt: 0,
  renderCalls: 0,
  commits: 0,
  lastCommitAt: 0,
  commitTimestamps: [] as number[],
  stats: Object.fromEntries(
    opportunities.map((opportunity) => [
      opportunity.id,
      { mount: 0, update: 0, total: 0, actualMs: 0, baseMs: 0, lastCommitMs: 0 },
    ]),
  ) as Record<string, RenderStat>,
  mutations: Object.fromEntries(
    opportunities.map((opportunity) => [opportunity.id, { batches: 0, records: 0, lastAt: 0 }]),
  ) as Record<string, MutationStat>,
  getSummary() {
    const perCard = Object.values(this.stats);
    const mutationStats = Object.values(this.mutations);
    return {
      count: this.count,
      layout: this.layout,
      ready: this.ready,
      mountedAt: this.mountedAt,
      paintedAt: this.paintedAt,
      readyAt: this.readyAt,
      renderCalls: this.renderCalls,
      commits: this.commits,
      lastCommitAt: this.lastCommitAt,
      mountCards: perCard.filter((stat) => stat.mount > 0).length,
      updatedCards: perCard.filter((stat) => stat.update > 0).length,
      totalActualMs: perCard.reduce((sum, stat) => sum + stat.actualMs, 0),
      maxCardActualMs: Math.max(0, ...perCard.map((stat) => stat.actualMs)),
      maxCardUpdateCount: Math.max(0, ...perCard.map((stat) => stat.update)),
      minCardUpdateCount: Math.min(...perCard.map((stat) => stat.update)),
      mutationBatches: mutationStats.reduce((sum, stat) => sum + stat.batches, 0),
      mutationRecords: mutationStats.reduce((sum, stat) => sum + stat.records, 0),
      mutatedCards: mutationStats.filter((stat) => stat.batches > 0).length,
      minCardMutationBatches: Math.min(...mutationStats.map((stat) => stat.batches)),
      maxCardMutationBatches: Math.max(...mutationStats.map((stat) => stat.batches)),
    };
  },
  resetUpdates() {
    for (const stat of Object.values(this.stats)) {
      stat.update = 0;
      stat.total = stat.mount;
      stat.actualMs = 0;
      stat.baseMs = 0;
      stat.lastCommitMs = 0;
    }
    for (const stat of Object.values(this.mutations)) {
      stat.batches = 0;
      stat.records = 0;
      stat.lastAt = 0;
    }
    this.renderCalls = 0;
    this.commits = 0;
    this.commitTimestamps = [];
    this.lastCommitAt = 0;
  },
};

declare global {
  interface Window {
    __bench: typeof bench;
  }
}
window.__bench = bench;

function App() {
  const observers = useRef<MutationObserver[]>([]);

  useEffect(() => {
    bench.mountedAt = performance.now();
    const cards = [...document.querySelectorAll('.arb-card')];
    observers.current = cards.map((card, index) => {
      const id = opportunities[index]?.id;
      if (!id) return new MutationObserver(() => undefined);
      const observer = new MutationObserver((records) => {
        const stat = bench.mutations[id]!;
        stat.batches += 1;
        stat.records += records.length;
        stat.lastAt = performance.now();
      });
      observer.observe(card, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      return observer;
    });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        bench.paintedAt = performance.now();
        bench.ready = true;
        bench.readyAt = performance.now();
      });
    });
    return () => {
      for (const observer of observers.current) observer.disconnect();
      observers.current = [];
    };
  }, []);

  return (
    <main style={{ padding: 16 }}>
      {experimentCss ? <style>{experimentCss}</style> : null}
      <div className={`cards-grid ${layout === 'list' ? 'is-list' : 'is-grid'}`} data-view={layout}>
        {opportunities.map((opportunity) => (
          <Profiler
            key={opportunity.id}
            id={opportunity.id}
            onRender={(_id, phase: Phase, actualDuration, baseDuration, _startTime, commitTime) => {
              const stat = bench.stats[opportunity.id]!;
              if (phase === 'mount') stat.mount += 1;
              else stat.update += 1;
              stat.total += 1;
              stat.actualMs += actualDuration;
              stat.baseMs += baseDuration;
              stat.lastCommitMs = commitTime;
              bench.renderCalls += 1;
              bench.lastCommitAt = commitTime;
              if (!bench.commitTimestamps.includes(commitTime)) bench.commitTimestamps.push(commitTime);
              bench.commits = bench.commitTimestamps.length;
            }}
          >
            <ArbRow
              opp={opportunity}
              venueLabel={venueLabel}
              layout={layout}
              venueUrl={() => null}
              onOpen={() => undefined}
              displayCurrency="USD"
              usdRub={null}
              bankroll={100}
            />
          </Profiler>
        ))}
      </div>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
