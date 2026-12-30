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

  function release(maxTime = 0) {
    if (maxTime > 0) pending.set(key, Number(maxTime));
    if (queues.get(key) === turn.promise) queues.delete(key);
    turn.resolve();
  }

  const now = Math.floor(Date.now() / 1000);
  for (const [payer, maxTime] of pending) {
    if (now > maxTime) pending.delete(payer);
  }
  if (pending.has(key)) {
    release();
    throw new FeePayerBusy();
  }
  return release;
}

export function withinTimeBounds(bounds) {
  if (!bounds) return true;
  const now = Math.floor(Date.now() / 1000);
  return now >= Number(bounds.minTime) && (Number(bounds.maxTime) === 0 || now < Number(bounds.maxTime));
}
