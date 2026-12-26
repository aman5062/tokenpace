import './common.js';
import { createPacer, MemoryStore } from '../src/index.ts';

const root = document.querySelector('[data-demo="pace"]');
if (root) {
  const value = (name) => Number(root.querySelector(`[name="${name}"]`).value) || 0;
  const lanes = root.querySelector('.lanes');
  const status = root.querySelector('.status');
  // One simulated minute lasts six seconds, so nobody has to wait for a real one.
  const SPEED = 10;
  let run = 0;

  const play = async () => {
    const mine = ++run;
    const total = Math.min(40, Math.max(1, value('total')));
    const store = new MemoryStore();
    const fast = {
      take: (charges) => store.take(charges.map((c) => ({ ...c, windowMs: c.windowMs / SPEED }))),
      adjust: (ticket, changes) => store.adjust(ticket, changes),
      pause: (ms) => store.pause(ms),
    };
    const pacer = createPacer({
      store: fast,
      ...(value('rpm') ? { requestsPerMinute: value('rpm') } : {}),
      ...(value('concurrency') ? { concurrency: value('concurrency') } : {}),
      retryDelayMs: 300,
    });
    const start = performance.now();
    const now = () => performance.now() - start;
    const failing = new Set(Array.from({ length: Math.round((total * value('failures')) / 100) }, (_, i) => Math.floor(((i + 0.5) * total) / Math.max(1, Math.round((total * value('failures')) / 100)))));

    const rows = Array.from({ length: total }, (_, i) => {
      const lane = document.createElement('div');
      lane.className = 'lane';
      const track = document.createElement('div');
      track.className = 'track';
      lane.append(String(i + 1), track);
      return { lane, track, parts: [{ kind: 'waiting', from: 0 }] };
    });
    lanes.replaceChildren(...rows.map((r) => r.lane));

    let finished = 0;
    let retries = 0;
    const change = (row, kind) => {
      const at = now();
      row.parts.at(-1).to = at;
      if (kind) row.parts.push({ kind, from: at });
    };
    const draw = () => {
      const span = Math.max(2000, now());
      for (const { track, parts } of rows) {
        while (track.children.length < parts.length) track.append(document.createElement('i'));
        parts.forEach((part, i) => {
          const bar = track.children[i];
          bar.className = part.kind;
          bar.style.left = `${(part.from / span) * 100}%`;
          bar.style.width = `${(((part.to ?? now()) - part.from) / span) * 100}%`;
        });
      }
      status.textContent = `${finished} of ${total} finished after ${((now() * SPEED) / 1000).toFixed(0)} simulated seconds, with ${retries} ${retries === 1 ? 'retry' : 'retries'}.`;
    };
    const tick = () => {
      if (mine !== run) return pacer.close();
      draw();
      if (finished < total) requestAnimationFrame(tick);
    };
    tick();
    await Promise.allSettled(
      rows.map((row, i) =>
        pacer.run(async ({ attempt }) => {
          const fails = attempt === 1 && failing.has(i);
          change(row, fails ? 'failed' : 'running');
          await new Promise((done) => setTimeout(done, fails ? 120 : 350 + ((i * 137) % 300)));
          if (fails) {
            retries++;
            change(row, 'waiting');
            throw Object.assign(new Error('Too many requests'), { status: 429 });
          }
          change(row);
          finished++;
        }),
      ),
    );
    if (mine === run) draw();
  };
  root.querySelector('[name="play"]').addEventListener('click', play);
  play();
}
