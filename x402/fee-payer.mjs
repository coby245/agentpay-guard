import { AsyncLocalStorage } from 'node:async_hooks';

// All local shops and facilitators in this process share the source account's next sequence.
const queues = new Map();
const pending = new Map();

export class FeePayerBusy extends Error {
  constructor() {
    super('The fee payer has a pending transaction. This payment was not sent. Try again later.');
  }
}

// Release in finally. Pass the signed transaction's maxTime if submission may still succeed.
export async function acquireFeePayer(network, publicKey) {
  const key = network + '/' + publicKey;
  const previous = queues.get(key);
  const turn = Promise.withResolvers();
  queues.set(key, turn.promise);
  await previous;

  function release(maxTime = 0, hash) {
    if (maxTime > 0) pending.set(key, { maxTime: Number(maxTime), hash });
    if (queues.get(key) === turn.promise) queues.delete(key);
    turn.resolve();
  }

  const now = Math.floor(Date.now() / 1000);
  for (const [payer, { maxTime }] of pending) {
    if (now > maxTime) pending.delete(payer);
  }
  if (pending.has(key)) {
    release();
    throw new FeePayerBusy();
  }
  return release;
}

// Reuse the HTTP route's turn when it calls the desk, including through a shop wrapper.
const invoiceTurn = new AsyncLocalStorage();
const registrationTimeout = () => Math.ceil(Date.now() / 1000) + 120;
export async function withInvoiceFeePayer(network, publicKey, issue) {
  const key = network + '/' + publicKey;
  const active = invoiceTurn.getStore();
  if (active?.key === key) {
    // Parallel calls from the same request still need distinct sequence numbers.
    const job = active.queue.then(() => {
      if (active.maxTime) throw new FeePayerBusy();
      return issue(active);
    });
    active.queue = job.catch(() => { active.maxTime ??= registrationTimeout(); });
    return job;
  }
  const release = await acquireFeePayer(network, publicKey);
  const turn = { key, queue: Promise.resolve() };
  try {
    const result = await invoiceTurn.run(turn, issue, turn);
    // A wrapper can report an error after the desk has already submitted.
    if (result?.code !== 'InvoiceNotConfirmed') turn.maxTime ??= 0;
    return result;
  } finally {
    turn.key = null;
    await turn.queue;
    // Keep the full registration timeout if a custom desk did not report submission.
    release(turn.maxTime ?? registrationTimeout());
  }
}

// A late confirmation must not release a newer payment from the same account.
export function confirmFeePayerTransaction(network, publicKey, hash) {
  const key = network + '/' + publicKey;
  if (hash && pending.get(key)?.hash === hash) pending.delete(key);
}

export function withinTimeBounds(bounds) {
  if (!bounds) return true;
  const now = Math.floor(Date.now() / 1000);
  return now >= Number(bounds.minTime) && (Number(bounds.maxTime) === 0 || now < Number(bounds.maxTime));
}
