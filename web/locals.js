const TYPE = 1;
const FUNCTION = 3;
const CODE = 10;

const ONE_INDEX = new Set([0x02, 0x03, 0x04, 0x0c, 0x0d, 0x10, 0x12, 0x23, 0x24, 0x25, 0x26, 0x3f, 0x40, 0x41, 0x42, 0xd0, 0xd2]);
const TWO_INDEXES = new Set([0x11, 0x13]);
const LOCAL = new Set([0x20, 0x21, 0x22]);
const BULK_INDEXES = { 8: 2, 9: 1, 10: 2, 11: 1, 12: 2, 13: 1, 14: 2, 15: 1, 16: 1, 17: 1 };

function cursor(bytes) {
  return {
    at: 0,
    byte() {
      return bytes[this.at++];
    },
    number() {
      let value = 0;
      let scale = 1;
      for (;;) {
        const b = bytes[this.at++];
        value += (b & 0x7f) * scale;
        if (b < 0x80) return value;
        scale *= 128;
      }
    },
    skip(count) {
      this.at += count;
    },
    pass(count = 1) {
      for (let i = 0; i < count; i++) while (bytes[this.at++] & 0x80);
    },
  };
}

function number(value) {
  const out = [];
  do {
    const low = value % 128;
    value = Math.floor(value / 128);
    out.push(value ? low | 0x80 : low);
  } while (value);
  return out;
}

function passOperands(r, op) {
  if (ONE_INDEX.has(op)) r.pass();
  else if (TWO_INDEXES.has(op) || (op >= 0x28 && op <= 0x3e)) r.pass(2);
  else if (op === 0x0e) r.pass(r.number() + 1);
  else if (op === 0x1c) r.skip(r.number());
  else if (op === 0x43) r.at += 4;
  else if (op === 0x44) r.at += 8;
  else if (op === 0xfc) {
    const sub = r.number();
    if (sub > 17) throw new Error(`unknown instruction fc ${sub}`);
    r.pass(BULK_INDEXES[sub] ?? 0);
  } else if (op === 0xfd) {
    const sub = r.number();
    if (sub <= 11 || sub === 92 || sub === 93) r.pass(2);
    else if (sub === 12 || sub === 13) r.at += 16;
    else if (sub >= 21 && sub <= 34) r.at += 1;
    else if (sub >= 84 && sub <= 91) {
      r.pass(2);
      r.at += 1;
    }
  } else if (op === 0x06 || op === 0x07 || op === 0x08 || op === 0x09 || (op >= 0x14 && op <= 0x19) || op === 0x1f || op > 0xc4) {
    throw new Error(`unknown instruction ${op.toString(16)}`);
  }
}

function trimBody(bytes, r, end, params) {
  const types = [];
  for (let groups = r.number(); groups > 0; groups--) {
    const count = r.number();
    const type = r.byte();
    if (type < 0x7b || type > 0x7f) throw new Error(`unknown local type ${type.toString(16)}`);
    for (let i = 0; i < count; i++) types.push(type);
  }

  const codeStart = r.at;
  const uses = [];
  while (r.at < end) {
    const at = r.at;
    const op = r.byte();
    if (LOCAL.has(op)) uses.push({ at, op, index: r.number(), next: r.at });
    else passOperands(r, op);
  }
  if (r.at !== end) throw new Error('a body did not end where it should');

  const used = new Set(uses.map((u) => u.index));
  const kept = types
    .map((type, i) => ({ type, index: params + i }))
    .filter((l) => used.has(l.index))
    .sort((a, b) => b.type - a.type || a.index - b.index);
  const renamed = new Map(kept.map((l, i) => [l.index, params + i]));

  const groups = [];
  for (const { type } of kept) {
    const last = groups.at(-1);
    if (last?.type === type) last.count++;
    else groups.push({ type, count: 1 });
  }

  const out = [...number(groups.length)];
  for (const g of groups) out.push(...number(g.count), g.type);
  let from = codeStart;
  for (const u of uses) {
    for (let i = from; i < u.at; i++) out.push(bytes[i]);
    out.push(u.op, ...number(renamed.get(u.index) ?? u.index));
    from = u.next;
  }
  for (let i = from; i < end; i++) out.push(bytes[i]);
  return out;
}

function trim(bytes) {
  const r = cursor(bytes);
  r.at = 8;
  const paramsOf = [];
  const typeOf = [];
  const parts = [bytes.subarray(0, 8)];

  while (r.at < bytes.length) {
    const start = r.at;
    const id = r.byte();
    const size = r.number();
    const end = r.at + size;

    if (id === TYPE) {
      for (let n = r.number(); n > 0; n--) {
        if (r.byte() !== 0x60) throw new Error('unknown type form');
        const params = r.number();
        r.skip(params);
        r.skip(r.number());
        paramsOf.push(params);
      }
    } else if (id === FUNCTION) {
      for (let n = r.number(); n > 0; n--) typeOf.push(r.number());
    }

    if (id !== CODE) {
      parts.push(bytes.subarray(start, end));
      r.at = end;
      continue;
    }

    const count = r.number();
    const bodies = [Uint8Array.from(number(count))];
    for (let f = 0; f < count; f++) {
      const bodySize = r.number();
      const body = trimBody(bytes, r, r.at + bodySize, paramsOf[typeOf[f]]);
      bodies.push(Uint8Array.from(number(body.length)), Uint8Array.from(body));
    }
    const total = bodies.reduce((sum, b) => sum + b.length, 0);
    parts.push(Uint8Array.from([CODE, ...number(total)]), ...bodies);
  }

  const out = new Uint8Array(parts.reduce((sum, b) => sum + b.length, 0));
  let at = 0;
  for (const b of parts) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

export function dropUnusedLocals(bytes) {
  try {
    const out = trim(bytes);
    return WebAssembly.validate(out) ? out : bytes;
  } catch {
    return bytes;
  }
}
