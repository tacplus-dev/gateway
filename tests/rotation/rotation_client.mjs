// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0
//
// The client leg of #68's end-to-end rotation test: the generated TypeScript
// C2S client (c2sm over grpc-js) of the rotation fixture, talking to the
// generated Rust ViewerService THROUGH THE GATEWAY, which
// src/e2e_rotation_generated.rs runs and drives this script against.
// Adapted from tacplus' cross-test/rotation-clients (v2.7.2), whose callers
// these are: plain caller code, nothing in them mentions rotation. Each
// stream must outlive several token lifetimes with no loss, duplication or
// reordering, on one handler call.
//
// Env: ROTATION_ADDR (the gateway), ROTATION_CONTROL (the fixture server's
// tokens and handler ends), ROTATION_GATEWAY (the test's hold on the
// gateway: /forget drops its session table), ROTATION_TOKEN_LIFETIME_MS,
// TS_C2SM and TS_TYPES (the generated modules).

import * as grpc from '@grpc/grpc-js';
import { create } from '@bufbuild/protobuf';
import { pathToFileURL } from 'node:url';

const { ServiceManager } = await import(pathToFileURL(process.env.TS_C2SM).href);
const { TickSchema } = await import(pathToFileURL(process.env.TS_TYPES).href);

const ADDR = process.env.ROTATION_ADDR;
const CONTROL = process.env.ROTATION_CONTROL;
const GATEWAY = process.env.ROTATION_GATEWAY;
const LIFETIME_MS = Number(process.env.ROTATION_TOKEN_LIFETIME_MS);
// Several token lifetimes.
const STREAM_FOR_MS = 3 * LIFETIME_MS;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkSequence(what, got, n) {
  assert(got.length === n, `${what}: got ${got.length} messages, want ${n} (loss or duplication)`);
  got.forEach((seq, i) => {
    assert(seq === i + 1, `${what}: message ${i} is seq ${seq}, want ${i + 1} (reordering, loss or duplication)`);
  });
}

async function get(base, path) {
  const resp = await fetch(`${base}${path}`);
  assert(resp.ok, `${base}${path}: HTTP ${resp.status}`);
  return resp.text();
}

// tokenSource is the caller's token provider: alice's tokens, until revoked
// (the mint fails) or impersonating (another subject's).
function tokenSource() {
  const src = { subject: 'alice@example.com', revoked: false };
  src.provide = async () => {
    if (src.revoked) throw new Error('identity: caller revoked');
    return get(CONTROL, `/token?sub=${encodeURIComponent(src.subject)}`);
  };
  return src;
}

function client(src) {
  const sm = new ServiceManager(ADDR, grpc.credentials.createInsecure(), src.provide);
  return { sm, api: sm.grpc().rotationclients().viewer_service_client() };
}

// handlerEnd waits for the handler's one end since the last call: one
// handler call per logical stream, however many legs carried it.
async function handlerEnd(method, withinMs = 10_000) {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const ends = JSON.parse(await get(CONTROL, '/ends'));
    if (ends.length > 0) {
      assert(ends.length === 1, `${method}: ${ends.length} handler calls, want one: ${JSON.stringify(ends)}`);
      assert(ends[0].method === method, `handler end is ${ends[0].method}, want ${method}`);
      return ends[0];
    }
    assert(Date.now() < deadline, `${method}: the handler did not return within ${withinMs}ms`);
    await sleep(50);
  }
}

async function mints() {
  return Number(await get(CONTROL, '/mints'));
}

const tick = (seq, m) => create(TickSchema, { seq: BigInt(seq), m });

// The bidi stream both ways at once across several lifetimes: every tick
// reaches the handler and comes back exactly once, in order, on one handler
// call and one connect of the caller's stream.
async function bidiBothWays() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const before = await mints();
  const echoed = [];
  let connects = 0;
  const handle = api.assistTicks(() => { connects++; }, (m) => echoed.push(Number(m.seq)));
  const start = Date.now();
  let n = 0;
  while (Date.now() - start < STREAM_FOR_MS) {
    n++;
    await handle.send(tick(n, 'up'));
    await sleep(2);
  }
  const deadline = Date.now() + 5_000;
  while (echoed.length < n && Date.now() < deadline) await sleep(10);
  handle.close();
  checkSequence('bidi echoed', echoed, n);
  assert(connects === 1, `bidi: the caller's stream connected ${connects} times, want once`);
  const end = await handlerEnd('AssistTicks');
  assert(end.received === n && end.inOrder, `bidi: the handler received ${end.received} (in order: ${end.inOrder}), want 1..${n}`);
  assert(end.subject === 'alice@example.com', `bidi: the handler's caller is ${end.subject}`);
  const renewed = (await mints()) - before;
  assert(renewed >= 3, `bidi: ${renewed} tokens minted, want several: the stream did not rotate`);
  sm.close();
  console.log(`bidi: ${n} ticks both ways across ${renewed} tokens, one handler call`);
}

// A server stream across several lifetimes: every tick once, in order, and
// the stream ends OK with the handler's own end.
async function serverStream() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const before = await mints();
  const want = Math.floor(STREAM_FOR_MS / 50);
  const stream = await api.generateTicks(tick(want, 'down'));
  const got = [];
  for await (const m of stream) got.push(Number(m.seq));
  checkSequence('server stream', got, want);
  const end = await handlerEnd('GenerateTicks');
  assert(end.code === 'OK' && end.received === want, `server stream: handler end ${JSON.stringify(end)}`);
  const renewed = (await mints()) - before;
  assert(renewed >= 3, `server stream: ${renewed} tokens minted, want several: the stream did not rotate`);
  sm.close();
  console.log(`server stream: ${want} ticks across ${renewed} tokens, one handler call`);
}

// A client stream across several lifetimes: the handler's one answer counts
// every tick, in order.
async function clientStream() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const before = await mints();
  let n = 0;
  async function* ticks() {
    const start = Date.now();
    while (Date.now() - start < STREAM_FOR_MS) {
      n++;
      yield tick(n, 'up');
      await sleep(5);
    }
  }
  const resp = await api.sendTicks(ticks());
  assert(Number(resp.seq) === n && resp.m === 'in-order', `client stream: the handler answered ${resp.seq} ${resp.m}, want ${n} in-order`);
  const end = await handlerEnd('SendTicks');
  assert(end.code === 'OK' && end.received === n, `client stream: handler end ${JSON.stringify(end)}`);
  const renewed = (await mints()) - before;
  assert(renewed >= 3, `client stream: ${renewed} tokens minted, want several: the stream did not rotate`);
  sm.close();
  console.log(`client stream: ${n} ticks across ${renewed} tokens, one handler call`);
}

// streamError reads a server stream until it ends; it resolves the error it
// ended with (undefined: OK), how long after open, and how many ticks came;
// onFirst runs at the first tick.
async function streamError(stream, onFirst = async () => {}) {
  const opened = Date.now();
  let ticks = 0;
  try {
    for await (const _ of stream) {
      if (ticks++ === 0) await onFirst();
    }
    return { err: undefined, ms: Date.now() - opened, ticks };
  } catch (err) {
    return { err, ms: Date.now() - opened, ticks };
  }
}

// A rotation with another subject's token and the valid session id is
// refused PERMISSION_DENIED: the gateway's session table refuses it before
// any dial, the code the generated server would answer itself. The client
// never retries PERMISSION_DENIED, so the refusal costs one token; the
// stream ends with its current leg, within about a lifetime.
async function anotherSubjectRefused() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const stream = await api.generateTicks(tick(0, 'down'));
  let before;
  const { err, ms, ticks } = await streamError(stream, async () => {
    before = await mints();
    src.subject = 'mallory@example.com';
  });
  assert(ticks > 0, 'another subject: no tick arrived before the refusal');
  assert(err?.code === grpc.status.PERMISSION_DENIED, `another subject: the stream ended with ${err?.code} (${err?.message}), want PERMISSION_DENIED`);
  assert(ms < 2 * LIFETIME_MS + 3_000, `another subject: the stream lasted ${ms}ms, want it ended within its token's lifetime`);
  const tried = (await mints()) - before;
  assert(tried === 1, `another subject: ${tried} tokens minted for the refused rotation, want 1 (PERMISSION_DENIED is not retried)`);
  const end = await handlerEnd('GenerateTicks');
  assert(end.cancelled && end.subject === 'alice@example.com', `another subject: handler end ${JSON.stringify(end)}`);
  sm.close();
  console.log(`another subject: refused PERMISSION_DENIED after ${ms}ms`);
}

// A rotation naming a session the gateway does not hold is refused
// UNAUTHENTICATED by the gateway (#26; the generated server's own answer
// would be PERMISSION_DENIED). The client retries UNAUTHENTICATED once with a
// fresh token, so through the gateway the refusal costs two tokens where the
// server's would cost one; then the stream ends with its current leg.
async function unknownSessionRefused() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const stream = await api.generateTicks(tick(0, 'down'));
  let before;
  const { err, ms, ticks } = await streamError(stream, async () => {
    before = await mints();
    await get(GATEWAY, '/forget');
  });
  assert(ticks > 0, 'unknown session: no tick arrived before the refusal');
  assert(err?.code === grpc.status.UNAUTHENTICATED, `unknown session: the stream ended with ${err?.code} (${err?.message}), want UNAUTHENTICATED`);
  assert(ms < 2 * LIFETIME_MS + 3_000, `unknown session: the stream lasted ${ms}ms, want it ended within its token's lifetime`);
  const tried = (await mints()) - before;
  assert(tried === 2, `unknown session: ${tried} tokens minted for the refused rotation, want 2 (the rotation and one retry with a fresh token)`);
  const end = await handlerEnd('GenerateTicks');
  assert(end.cancelled && end.subject === 'alice@example.com', `unknown session: handler end ${JSON.stringify(end)}`);
  sm.close();
  console.log(`unknown session: refused UNAUTHENTICATED (after one retry) after ${ms}ms`);
}

// A caller that can no longer get a token (revoked) is cut off within one
// lifetime: UNAUTHENTICATED at its last token's exp.
async function revokedCutOff() {
  const src = tokenSource();
  const { sm, api } = client(src);
  const stream = await api.generateTicks(tick(0, 'down'));
  src.revoked = true;
  const { err, ms } = await streamError(stream);
  assert(err?.code === grpc.status.UNAUTHENTICATED, `revoked: the stream ended with ${err?.code} (${err?.message}), want UNAUTHENTICATED`);
  assert(ms < LIFETIME_MS + 3_000, `revoked: the stream lasted ${ms}ms, want it cut off within one lifetime`);
  const end = await handlerEnd('GenerateTicks');
  assert(end.cancelled, `revoked: the handler's call was not cancelled: ${JSON.stringify(end)}`);
  sm.close();
  console.log(`revoked: cut off UNAUTHENTICATED after ${ms}ms`);
}

for (const leg of [bidiBothWays, serverStream, clientStream, anotherSubjectRefused, unknownSessionRefused, revokedCutOff]) {
  console.log(`--- ${leg.name}`);
  await leg();
}
console.log('typescript rotation legs through the gateway OK');
process.exit(0);
