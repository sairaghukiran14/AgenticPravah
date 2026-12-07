// Safe expression language used by condition nodes and the calculator tool.
// No eval / Function: a tiny tokenizer + recursive-descent parser + tree-walking evaluator.
//
//   num(match(output, "SCORE: *([0-9]+)")) >= 7 && !contains(output, "reject")
//
// Operators: || && == != < <= > >= + - * / % ^ ! (unary -), calls, .member, [index]
// Only whitelisted functions can be called, and only own properties can be read.

export class ExprError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExprError';
  }
}

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const v = Number(src.slice(i, j));
      if (Number.isNaN(v)) throw new ExprError(`Bad number "${src.slice(i, j)}" at ${i}`);
      toks.push({ t: 'num', v, pos: i });
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < src.length) {
          const e = src[j + 1];
          // Keep unknown escapes verbatim so regex classes like \s and \d survive.
          if (e === 'n') s += '\n';
          else if (e === 't') s += '\t';
          else if (e === '\\' || e === '"' || e === "'") s += e;
          else s += '\\' + e;
          j += 2;
        } else {
          s += src[j++];
        }
      }
      if (j >= src.length) throw new ExprError(`Unterminated string starting at ${i}`);
      toks.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < src.length && /[\w$]/.test(src[j])) j++;
      toks.push({ t: 'id', v: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      toks.push({ t: 'op', v: three === '===' ? '==' : '!=', pos: i });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      toks.push({ t: 'op', v: two, pos: i });
      i += 2;
      continue;
    }
    if ('+-*/%^<>!(),.[]'.includes(c)) {
      toks.push({ t: 'op', v: c, pos: i });
      i++;
      continue;
    }
    throw new ExprError(`Unexpected character "${c}" at ${i}`);
  }
  return toks;
}

class Parser {
  constructor(toks) {
    this.toks = toks;
    this.i = 0;
  }
  peek() { return this.toks[this.i]; }
  isOp(v) { const t = this.peek(); return !!t && t.t === 'op' && t.v === v; }
  eatOp(v) {
    if (!this.isOp(v)) {
      const t = this.peek();
      throw new ExprError(t ? `Expected "${v}" but found "${t.v}" at ${t.pos}` : `Expected "${v}" but expression ended`);
    }
    this.i++;
  }
  parse() {
    if (!this.toks.length) throw new ExprError('Expression is empty');
    const e = this.or();
    const t = this.peek();
    if (t) throw new ExprError(`Unexpected "${t.v}" at ${t.pos}`);
    return e;
  }
  or() {
    let l = this.and();
    while (this.isOp('||')) { this.i++; l = { k: 'bin', op: '||', l, r: this.and() }; }
    return l;
  }
  and() {
    let l = this.eq();
    while (this.isOp('&&')) { this.i++; l = { k: 'bin', op: '&&', l, r: this.eq() }; }
    return l;
  }
  eq() {
    let l = this.cmp();
    while (this.isOp('==') || this.isOp('!=')) { const op = this.peek().v; this.i++; l = { k: 'bin', op, l, r: this.cmp() }; }
    return l;
  }
  cmp() {
    let l = this.add();
    while (['<', '<=', '>', '>='].some((o) => this.isOp(o))) { const op = this.peek().v; this.i++; l = { k: 'bin', op, l, r: this.add() }; }
    return l;
  }
  add() {
    let l = this.mul();
    while (this.isOp('+') || this.isOp('-')) { const op = this.peek().v; this.i++; l = { k: 'bin', op, l, r: this.mul() }; }
    return l;
  }
  mul() {
    let l = this.pow();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) { const op = this.peek().v; this.i++; l = { k: 'bin', op, l, r: this.pow() }; }
    return l;
  }
  pow() {
    const l = this.unary();
    if (this.isOp('^')) { this.i++; return { k: 'bin', op: '^', l, r: this.pow() }; } // right-assoc
    return l;
  }
  unary() {
    if (this.isOp('!')) { this.i++; return { k: 'un', op: '!', e: this.unary() }; }
    if (this.isOp('-')) { this.i++; return { k: 'un', op: '-', e: this.unary() }; }
    return this.postfix();
  }
  postfix() {
    let e = this.primary();
    for (;;) {
      if (this.isOp('.')) {
        this.i++;
        const t = this.peek();
        if (!t || t.t !== 'id') throw new ExprError('Expected a property name after "."');
        this.i++;
        e = { k: 'member', o: e, name: t.v };
      } else if (this.isOp('[')) {
        this.i++;
        const idx = this.or();
        this.eatOp(']');
        e = { k: 'index', o: e, i: idx };
      } else if (this.isOp('(')) {
        this.i++;
        const args = [];
        if (!this.isOp(')')) {
          do { args.push(this.or()); } while (this.isOp(',') && ++this.i);
        }
        this.eatOp(')');
        e = { k: 'call', f: e, args };
      } else break;
    }
    return e;
  }
  primary() {
    const t = this.peek();
    if (!t) throw new ExprError('Unexpected end of expression');
    this.i++;
    if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'id') {
      if (t.v === 'true') return { k: 'lit', v: true };
      if (t.v === 'false') return { k: 'lit', v: false };
      if (t.v === 'null') return { k: 'lit', v: null };
      return { k: 'id', name: t.v };
    }
    if (t.v === '(') {
      const e = this.or();
      this.eatOp(')');
      return e;
    }
    throw new ExprError(`Unexpected "${t.v}" at ${t.pos}`);
  }
}

/** Parse an expression into an AST. Throws ExprError on bad syntax. */
export function parse(src) {
  if (typeof src !== 'string') throw new ExprError('Expression must be a string');
  if (src.length > 2000) throw new ExprError('Expression is too long (max 2000 chars)');
  return new Parser(tokenize(src)).parse();
}

function getProp(o, k) {
  if (o == null) return undefined;
  if (typeof k === 'string' && BAD_KEYS.has(k)) return undefined;
  if (Array.isArray(o)) {
    if (k === 'length') return o.length;
    return typeof k === 'number' ? o[k] : undefined;
  }
  if (typeof o === 'string') return k === 'length' ? o.length : undefined;
  if (typeof o === 'object') return Object.hasOwn(o, k) ? o[k] : undefined;
  return undefined;
}

const looseEq = (a, b) => a === b || (a == null && b == null);

function ev(n, scope, fns) {
  switch (n.k) {
    case 'lit': return n.v;
    case 'id': return Object.hasOwn(scope, n.name) ? scope[n.name] : undefined;
    case 'member': return getProp(ev(n.o, scope, fns), n.name);
    case 'index': return getProp(ev(n.o, scope, fns), ev(n.i, scope, fns));
    case 'call': {
      if (n.f.k !== 'id' || !Object.hasOwn(fns, n.f.name)) {
        throw new ExprError(`Unknown function "${n.f.k === 'id' ? n.f.name : 'expression'}"`);
      }
      return fns[n.f.name](...n.args.map((a) => ev(a, scope, fns)));
    }
    case 'un': {
      const v = ev(n.e, scope, fns);
      return n.op === '!' ? !v : -Number(v);
    }
    case 'bin': {
      if (n.op === '&&') { const l = ev(n.l, scope, fns); return l ? ev(n.r, scope, fns) : l; }
      if (n.op === '||') { const l = ev(n.l, scope, fns); return l ? l : ev(n.r, scope, fns); }
      const l = ev(n.l, scope, fns);
      const r = ev(n.r, scope, fns);
      switch (n.op) {
        case '==': return looseEq(l, r);
        case '!=': return !looseEq(l, r);
        case '<': return l < r;
        case '<=': return l <= r;
        case '>': return l > r;
        case '>=': return l >= r;
        case '+': return typeof l === 'string' || typeof r === 'string' ? String(l ?? '') + String(r ?? '') : Number(l) + Number(r);
        case '-': return Number(l) - Number(r);
        case '*': return Number(l) * Number(r);
        case '/': return Number(l) / Number(r);
        case '%': return Number(l) % Number(r);
        case '^': return Math.pow(Number(l), Number(r));
        default: throw new ExprError(`Unknown operator ${n.op}`);
      }
    }
    default: throw new ExprError('Bad expression node');
  }
}

/** Evaluate an AST (or source string) against a scope with a whitelist of functions. */
export function evaluate(astOrSrc, scope = {}, fns = CONDITION_FUNCTIONS) {
  const ast = typeof astOrSrc === 'string' ? parse(astOrSrc) : astOrSrc;
  return ev(ast, scope, fns);
}

const str = (x) => (x == null ? '' : typeof x === 'string' ? x : JSON.stringify(x));

export const CONDITION_FUNCTIONS = {
  contains: (s, sub) => (Array.isArray(s) ? s.includes(sub) : str(s).toLowerCase().includes(str(sub).toLowerCase())),
  len: (x) => (x == null ? 0 : Array.isArray(x) || typeof x === 'string' ? x.length : Object.keys(x).length),
  lower: (s) => str(s).toLowerCase(),
  upper: (s) => str(s).toUpperCase(),
  trim: (s) => str(s).trim(),
  startsWith: (s, p) => str(s).startsWith(str(p)),
  endsWith: (s, p) => str(s).endsWith(str(p)),
  num: (x) => (typeof x === 'number' ? x : parseFloat(str(x))),
  round: (x, d = 0) => { const f = 10 ** d; return Math.round(Number(x) * f) / f; },
  floor: (x) => Math.floor(Number(x)),
  ceil: (x) => Math.ceil(Number(x)),
  abs: (x) => Math.abs(Number(x)),
  min: (...a) => Math.min(...a.map(Number)),
  max: (...a) => Math.max(...a.map(Number)),
  has: (o, k) => o != null && typeof o === 'object' && Object.hasOwn(o, k),
  json: (s) => { try { return JSON.parse(str(s)); } catch { return null; } },
  // match(text, "regex", group?) -> captured string or null (case-insensitive)
  match: (s, pattern, group) => {
    const p = str(pattern);
    if (p.length > 200) throw new ExprError('Regex pattern too long (max 200 chars)');
    let re;
    try { re = new RegExp(p, 'i'); } catch (e) { throw new ExprError(`Bad regex: ${e.message}`); }
    const m = re.exec(str(s).slice(0, 100_000));
    if (!m) return null;
    const g = group ?? (m.length > 1 ? 1 : 0);
    return m[g] ?? null;
  },
};

export const MATH_FUNCTIONS = {
  abs: Math.abs, round: (x, d = 0) => { const f = 10 ** d; return Math.round(x * f) / f; },
  floor: Math.floor, ceil: Math.ceil, sqrt: Math.sqrt, pow: Math.pow, min: Math.min, max: Math.max,
  log: Math.log, log10: Math.log10, exp: Math.exp, sin: Math.sin, cos: Math.cos, tan: Math.tan,
};

export const MATH_SCOPE = { pi: Math.PI, e: Math.E };
