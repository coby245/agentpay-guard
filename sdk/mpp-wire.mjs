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

export function fromBase64Url(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) {
    throw new TypeError('Invalid base64url string');
  }
  return Buffer.from(encoded, 'base64url').toString('utf8');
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
  credentialTypes = feePayer ? ['transaction'] : ['transaction', 'signedHash'],
  description,
  externalId,
  expires,
  id,
  secretKey,
} = {}) {
  if (!/^\d+$/.test(String(amountStroops)) || BigInt(amountStroops) <= 0n) {
    throw new TypeError('MPP amountStroops must be a positive integer string');
  }
  if (typeof currency !== 'string' || !currency) throw new TypeError('MPP currency (SAC C-address) required');
  if (typeof recipient !== 'string' || !recipient) throw new TypeError('MPP recipient required');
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
    ...(expires ? { expires: new Date(expires).toISOString() } : {}),
  };
  const resolvedId = id ?? (secretKey ? computeMppChallengeId(base, secretKey) : crypto.randomBytes(16).toString('base64url'));
  return { id: resolvedId, ...base };
}

export function serializeMppChallenge(challenge) {
  if (!challenge?.id || !challenge?.realm || !challenge?.method || !challenge?.intent || !challenge?.request) {
    throw new TypeError('Incomplete MPP challenge object');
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
  return `Payment ${parts.join(', ')}`;
}

function extractPaymentSchemeParams(header) {
  if (typeof header !== 'string' || !header) return null;
  const token = 'Payment';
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
    if (header.slice(i, i + token.length).toLowerCase() !== 'payment') continue;
    const next = header[i + token.length];
    if (!next || !/\s/.test(next)) continue;
    const prefix = header.slice(0, i);
    if (prefix.trim() && !prefix.trimEnd().endsWith(',')) continue;
    let start = i + token.length;
    while (start < header.length && /\s/.test(header[start])) start++;
    return header.slice(start);
  }
  return null;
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

export function deserializeMppChallenge(headerValue) {
  const paramsStr = extractPaymentSchemeParams(headerValue);
  if (!paramsStr) throw new Error('Missing Payment scheme in WWW-Authenticate header');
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
  const { request: encodedReq, ...rest } = params;
  return {
    ...rest,
    request: deserializeMppRequest(encodedReq),
  };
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
  const m = headerValue.trim().match(/^Payment\s+([A-Za-z0-9_-]+={0,2})$/i);
  if (!m?.[1]) throw new Error('Missing or invalid Payment credential in Authorization header');
  const parsed = JSON.parse(fromBase64Url(m[1]));
  if (!parsed?.challenge || !parsed?.payload) throw new Error('Malformed MPP credential JSON');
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
  return toBase64Url(JSON.stringify(receipt));
}

export function deserializeMppReceipt(headerValue) {
  const parsed = JSON.parse(fromBase64Url(String(headerValue).trim()));
  if (!parsed || parsed.status !== 'success' || typeof parsed.method !== 'string' || typeof parsed.reference !== 'string') {
    throw new Error('Invalid MPP Payment-Receipt payload');
  }
  return parsed;
}
