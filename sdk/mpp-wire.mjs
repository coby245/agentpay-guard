// Zero-dependency RFC / `mppx` + `@stellar/mpp` (`draft-httpauth-payment` & `draft-stellar-charge-00`)
// wire serializer and deserializer for HTTP `402 Payment Required` Machine Payments Protocol (MPP).
//
// Wire headers supported byte-for-byte with `mppx@0.6.x` and `@stellar/mpp@0.7.x`:
// - Challenge (`HTTP 402`): `WWW-Authenticate: Payment id="...", realm="...", method="stellar", intent="charge", request="<base64url>"`
// - Credential (Client retry): `Authorization: Payment <base64url({ challenge, payload, source })>`
// - Receipt (`HTTP 200`): `Payment-Receipt: <base64url({ method: "stellar", reference: "<txHash>", status: "success", timestamp })>`

import crypto from 'node:crypto';

export function toBase64Url(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

export function fromBase64Url(encoded, { rejectPadding = false } = {}) {
  const pattern = rejectPadding ? /^[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_-]+={0,2}$/;
  if (typeof encoded !== 'string' || !pattern.test(encoded)) {
    throw new TypeError(rejectPadding ? 'Invalid unpadded base64url string' : 'Invalid base64url string');
  }
  return Buffer.from(encoded, 'base64url').toString('utf8');
}

function daysInGregorianMonth(year, month) {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function assertValidRfc3339(ts, label) {
  if (typeof ts !== 'string') {
    throw new TypeError(`${label} must be an RFC 3339 / ISO-8601 timestamp string`);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/i.exec(ts);
  if (!m) {
    throw new TypeError(`${label} must be an RFC 3339 / ISO-8601 timestamp string`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > daysInGregorianMonth(year, month)) {
    throw new TypeError(`${label} contains an invalid calendar date`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new TypeError(`${label} contains an out-of-range RFC 3339 time-of-day`);
  }
  if (m[8] !== undefined) {
    const offHour = Number(m[8]);
    const offMin = Number(m[9]);
    if (offHour > 23 || offMin > 59) {
      throw new TypeError(`${label} contains an out-of-range RFC 3339 timezone offset`);
    }
  }
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) {
    throw new TypeError(`${label} is not a valid calendar timestamp`);
  }
  return ms;
}

/**
 * RFC 8785 (JCS) canonical JSON serialization, matching `mppx` (`ox` `Json.canonicalize`).
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizeJson(item === undefined ? null : item)).join(',') + ']';
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalizeJson(value[k])).join(',') + '}';
}

export function serializeMppRequest(requestObj) {
  return toBase64Url(canonicalizeJson(requestObj));
}

export function deserializeMppRequest(encoded) {
  const parsed = JSON.parse(fromBase64Url(encoded));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('MPP request must decode to a JSON object');
  }
  return parsed;
}

function authParam(name, value) {
  const str = String(value);
  if (/[\r\n]/.test(str)) throw new TypeError(`Invalid CR/LF in MPP auth-param "${name}"`);
  return `${name}="${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function computeMppChallengeId(challenge, secretKey) {
  const reqEncoded = typeof challenge.request === 'string'
    ? challenge.request
    : serializeMppRequest(challenge.request);
  const opaque = challenge.opaque ?? (challenge.meta ? serializeMppRequest(challenge.meta) : '');
  const canonicalInput = [
    challenge.realm ?? '',
    challenge.method ?? '',
    challenge.intent ?? '',
    reqEncoded,
    challenge.expires ?? '',
    challenge.digest ?? '',
    opaque,
  ].join('|');
  return crypto.createHmac('sha256', String(secretKey)).update(canonicalInput, 'utf8').digest('base64url');
}

export function createMppStellarChargeChallenge({
  realm = 'agentpay-guard.local',
  amountStroops,
  currency,
  recipient,
  network = 'stellar:testnet',
  feePayer = true,
  credentialTypes = feePayer ? ['transaction'] : ['transaction', 'hash'],
  description,
  externalId,
  expires,
  id,
  secretKey,
} = {}) {
  if (typeof amountStroops === 'number' && !Number.isSafeInteger(amountStroops)) {
    throw new TypeError('MPP amountStroops above 2^53 must be a string or bigint');
  }
  if (!/^\d+$/.test(String(amountStroops)) || BigInt(amountStroops) <= 0n) {
    throw new TypeError('MPP amountStroops must be a positive integer string');
  }
  if (typeof currency !== 'string' || !currency) throw new TypeError('MPP currency (SAC C-address) required');
  if (typeof recipient !== 'string' || !recipient) throw new TypeError('MPP recipient required');
  let isoExpires;
  if (expires !== undefined && expires !== null) {
    if (typeof expires === 'string') {
      assertValidRfc3339(expires, 'MPP challenge expires');
    }
    const parsedMs = expires instanceof Date ? expires.getTime() : Date.parse(String(expires));
    if (!Number.isFinite(parsedMs)) throw new TypeError('MPP challenge expires must be a valid timestamp');
    isoExpires = new Date(parsedMs).toISOString();
  }
  const request = {
    amount: String(amountStroops),
    currency,
    recipient,
    ...(description ? { description: String(description) } : {}),
    ...(externalId ? { externalId: String(externalId) } : {}),
    methodDetails: {
      network,
      ...(feePayer ? { feePayer: true } : {}),
      credentialTypes,
    },
  };
  const base = {
    realm: String(realm),
    method: 'stellar',
    intent: 'charge',
    request,
    ...(description ? { description: String(description) } : {}),
    ...(isoExpires ? { expires: isoExpires } : {}),
  };
  const resolvedId = id ?? (secretKey ? computeMppChallengeId(base, secretKey) : crypto.randomBytes(16).toString('base64url'));
  return { id: resolvedId, ...base };
}

export function serializeMppChallenge(challenge) {
  if (!challenge?.id || !challenge?.realm || !challenge?.method || !challenge?.intent || !challenge?.request) {
    throw new TypeError('Incomplete MPP challenge object');
  }
  if (challenge.expires !== undefined) {
    assertValidRfc3339(challenge.expires, 'MPP challenge expires');
  }
  const reqStr = typeof challenge.request === 'string'
    ? challenge.request
    : serializeMppRequest(challenge.request);
  const parts = [
    authParam('id', challenge.id),
    authParam('realm', challenge.realm),
    authParam('method', challenge.method),
    authParam('intent', challenge.intent),
    authParam('request', reqStr),
  ];
  if (challenge.description !== undefined) parts.push(authParam('description', challenge.description));
  if (challenge.digest !== undefined) parts.push(authParam('digest', challenge.digest));
  if (challenge.expires !== undefined) parts.push(authParam('expires', challenge.expires));
  if (challenge.opaque !== undefined) parts.push(authParam('opaque', challenge.opaque));
  else if (challenge.meta !== undefined) parts.push(authParam('opaque', serializeMppRequest(challenge.meta)));
  if (challenge.header !== undefined) parts.push(authParam('header', challenge.header));
  return `Payment ${parts.join(', ')}`;
}

function readQuoted(input, start) {
  let i = start;
  let val = '';
  let escaped = false;
  while (i < input.length) {
    const ch = input[i++];
    if (escaped) {
      val += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') return [val, i];
    val += ch;
  }
  throw new Error('Unterminated quoted-string in WWW-Authenticate Payment header');
}

function extractAllPaymentChallenges(header) {
  if (typeof header !== 'string' || !header) return [];
  const token = 'payment';
  const starts = [];
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (inQuotes) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (header.slice(i, i + token.length).toLowerCase() !== token) continue;
    const next = header[i + token.length];
    if (!next || !/\s/.test(next)) continue;
    const prefix = header.slice(0, i);
    if (prefix.trim() && !prefix.trimEnd().endsWith(',')) continue;
    let paramStart = i + token.length;
    while (paramStart < header.length && /\s/.test(header[paramStart])) paramStart++;
    starts.push({ schemeIdx: i, paramStart });
  }
  return starts.map((entry, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1].schemeIdx : header.length;
    return header.slice(entry.paramStart, end);
  });
}

function parseSingleChallengeParams(paramsStr) {
  const params = {};
  let i = 0;
  while (i < paramsStr.length) {
    while (i < paramsStr.length && /[\s,]/.test(paramsStr[i])) i++;
    if (i >= paramsStr.length) break;
    const kStart = i;
    while (i < paramsStr.length && /[A-Za-z0-9_-]/.test(paramsStr[i])) i++;
    const key = paramsStr.slice(kStart, i);
    if (!key) throw new Error('Malformed auth-param in Payment challenge');
    while (i < paramsStr.length && /\s/.test(paramsStr[i])) i++;
    if (paramsStr[i] !== '=') break;
    i++;
    while (i < paramsStr.length && /\s/.test(paramsStr[i])) i++;
    let val;
    if (paramsStr[i] === '"') {
      [val, i] = readQuoted(paramsStr, i + 1);
    } else {
      const vStart = i;
      while (i < paramsStr.length && paramsStr[i] !== ',') i++;
      val = paramsStr.slice(vStart, i).trim();
    }
    if (Object.hasOwn(params, key)) throw new Error(`Duplicate auth-param "${key}"`);
    params[key] = val;
  }
  if (!params.id || !params.realm || !params.method || !params.intent || !params.request) {
    throw new Error('Incomplete Payment challenge parameters');
  }
  if (!/^[a-z][a-z0-9:_-]*$/.test(params.method)) {
    throw new Error(`Invalid MPP method "${params.method}"`);
  }
  if (params.expires !== undefined) {
    assertValidRfc3339(params.expires, 'MPP challenge expires');
  }
  const { request: encodedReq, ...rest } = params;
  return {
    ...rest,
    request: deserializeMppRequest(encodedReq),
  };
}

/** Every Payment challenge in the header, in order. `onError` can replace an unreadable one instead of rejecting them all. */
export function deserializeMppChallenges(headerValue, onError = (error) => { throw error; }) {
  const segments = extractAllPaymentChallenges(headerValue);
  if (segments.length === 0) throw new Error('Missing Payment scheme in WWW-Authenticate header');
  return segments.map((segment) => {
    try { return parseSingleChallengeParams(segment); } catch (error) { return onError(error); }
  });
}

export function deserializeMppChallenge(
  headerValue,
  { preferredMethod = null, preferredIntent = null } = {},
) {
  const parsedList = deserializeMppChallenges(headerValue);
  if (preferredMethod && preferredIntent) {
    const exactMatch = parsedList.find(
      (c) => c.method === preferredMethod && c.intent === preferredIntent,
    );
    if (exactMatch) return exactMatch;
  }
  if (preferredMethod) {
    const methodMatch = parsedList.find((c) => c.method === preferredMethod);
    if (methodMatch) return methodMatch;
  }
  return parsedList[0];
}

export function serializeMppCredential(credential) {
  if (!credential?.challenge || !credential?.payload) {
    throw new TypeError('MPP credential requires challenge and payload');
  }
  const { meta, opaque, request, ...challengeFields } = credential.challenge;
  const wireOpaque = opaque ?? (meta !== undefined ? serializeMppRequest(meta) : undefined);
  const wire = {
    challenge: {
      ...challengeFields,
      ...(wireOpaque !== undefined ? { opaque: wireOpaque } : {}),
      request: typeof request === 'string' ? request : serializeMppRequest(request),
    },
    payload: credential.payload,
    ...(credential.source ? { source: credential.source } : {}),
  };
  return `Payment ${toBase64Url(JSON.stringify(wire))}`;
}

export function deserializeMppCredential(headerValue) {
  if (typeof headerValue !== 'string') throw new TypeError('Missing Authorization header');
  const m = headerValue.trim().match(/^Payment\s+([A-Za-z0-9_-]+)$/i);
  if (!m?.[1]) throw new Error('Missing or invalid unpadded base64url Payment credential in Authorization header');
  const parsed = JSON.parse(fromBase64Url(m[1], { rejectPadding: true }));
  if (!parsed?.challenge || typeof parsed.challenge !== 'object' || !parsed?.payload || typeof parsed.payload !== 'object') {
    throw new Error('Malformed MPP credential JSON');
  }
  if (parsed.challenge.expires !== undefined) {
    assertValidRfc3339(parsed.challenge.expires, 'MPP credential challenge.expires');
  }
  const { request, ...restChallenge } = parsed.challenge;
  return {
    challenge: {
      ...restChallenge,
      request: typeof request === 'string' ? deserializeMppRequest(request) : request,
    },
    payload: parsed.payload,
    ...(parsed.source ? { source: parsed.source } : {}),
  };
}

export function serializeMppReceipt(receipt) {
  if (!receipt || receipt.status !== 'success' || !receipt.method || !receipt.reference || !receipt.timestamp) {
    throw new TypeError('Invalid MPP receipt object');
  }
  assertValidRfc3339(receipt.timestamp, 'MPP receipt timestamp');
  return toBase64Url(JSON.stringify(receipt));
}

export function deserializeMppReceipt(headerValue) {
  const token = String(headerValue ?? '').trim();
  const parsed = JSON.parse(fromBase64Url(token, { rejectPadding: true }));
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || parsed.status !== 'success'
    || typeof parsed.method !== 'string'
    || !parsed.method
    || typeof parsed.reference !== 'string'
    || !parsed.reference
  ) {
    throw new Error('Invalid MPP Payment-Receipt payload');
  }
  assertValidRfc3339(parsed.timestamp, 'MPP Payment-Receipt timestamp');
  return parsed;
}
