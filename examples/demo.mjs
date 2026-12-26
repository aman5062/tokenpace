// Shows pacing and a retry without an API key: npm run build && node examples/demo.mjs
import { createPacer } from '../dist/index.js';

const start = Date.now();
const log = (text) => console.log(`${((Date.now() - start) / 1000).toFixed(1)}s  ${text}`);
const pacer = createPacer({ concurrency: 2, minGapMs: 200, onRetry: ({ delayMs }) => log(`rate limited, trying again in ${Math.round(delayMs)} ms`) });

let calls = 0;
async function fakeModel(question) {
  if (++calls === 3) throw Object.assign(new Error('Too many requests'), { status: 429, headers: { 'retry-after': '1' } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { text: `Answer to ${question}`, usage: { input_tokens: 10, output_tokens: 5 } };
}

await Promise.all([1, 2, 3, 4, 5].map((n) => pacer.run(() => fakeModel(`question ${n}`), { tokens: 20 }).then((reply) => log(reply.text))));
console.log(pacer.stats());
