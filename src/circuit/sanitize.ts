import type { CableMethod, CableSpec, Circuit, LampColor, OpStep, Part, PartType, Pole, Rot, Wire, WireColor } from './types';
import { PARTS } from './parts';
import { uid } from '../model/wave';

const POLES: Pole[] = ['+24V', '0V', 'L', 'N', 'L1', 'L2', 'L3', 'PE'];
const METHODS: CableMethod[] = ['A1', 'A2', 'B1', 'B2', 'C', 'D1', 'D2', 'E', 'F'];

function sanitizeCable(raw: unknown): CableSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  const n = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
  const mm2 = n(q.mm2, 0.1, 5000);
  const len = n(q.len, 0, 1e5);
  if (mm2 === null || len === null) return null;
  const c: CableSpec = { ins: q.ins === 'pvc' ? 'pvc' : 'xlpe', mm2, method: METHODS.includes(q.method as CableMethod) ? (q.method as CableMethod) : 'B1', cores: q.cores === 2 ? 2 : 3, len };
  if (q.kind === 'bus') c.kind = 'bus';
  const amb = n(q.amb, -20, 90);
  if (amb !== null && amb !== 30) c.amb = amb;
  const group = n(q.group, 1, 50);
  if (group !== null && group > 1) c.group = Math.round(group);
  const iz = n(q.iz, 0.1, 1e5);
  if (iz !== null) c.iz = iz;
  return c;
}

const WIRE_COLORS: WireColor[] = ['brown', 'black', 'grey', 'blue', 'gy', 'red', 'yellow', 'white', 'orange'];
const COLORS: LampColor[] = ['red', 'green', 'yellow', 'white', 'blue'];

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const optStr = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const pt = (v: unknown): [number, number] | null => (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number' && Number.isFinite(x)) ? [Math.round(v[0]), Math.round(v[1])] : null);

/** 파일·자동 백업에서 읽은 회로를 검사하고 빠진 값을 채운다 (모르는 부품은 뺀다) */
export function sanitizeCircuit(raw: unknown): Circuit | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const parts: Part[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(o.parts) ? o.parts : []) {
    if (!r || typeof r !== 'object') continue;
    const q = r as Record<string, unknown>;
    const type = q.type as PartType;
    if (!(type in PARTS)) continue;
    let id = str(q.id) || uid('cp');
    if (seen.has(id)) id = uid('cp');
    seen.add(id);
    const rot = ([0, 90, 180, 270].includes(q.rot as number) ? q.rot : 0) as Rot;
    const p: Part = { id, type, x: Math.round(num(q.x)), y: Math.round(num(q.y)), rot, tag: str(q.tag) };
    if (optStr(q.name)) p.name = str(q.name);
    if (optStr(q.spec)) p.spec = str(q.spec);
    if (POLES.includes(q.pole as Pole)) p.pole = q.pole as Pole;
    if (q.timerMode === 'on' || q.timerMode === 'off' || q.timerMode === 'flicker' || q.timerMode === 'interval') p.timerMode = q.timerMode;
    if (typeof q.preset === 'number' && q.preset >= 0) p.preset = q.preset;
    if (typeof q.presetOff === 'number' && q.presetOff > 0) p.presetOff = q.presetOff;
    if (COLORS.includes(q.color as LampColor)) p.color = q.color as LampColor;
    if (typeof q.stroke === 'number' && q.stroke >= 0) p.stroke = q.stroke;
    if (typeof q.strokeBack === 'number' && q.strokeBack >= 0) p.strokeBack = q.strokeBack;
    if (typeof q.solPlus === 'string') p.solPlus = q.solPlus;
    if (typeof q.solMinus === 'string') p.solMinus = q.solMinus;
    if (optStr(q.cyl)) p.cyl = str(q.cyl);
    if (q.end === '+' || q.end === '-') p.end = q.end;
    if (typeof q.text === 'string') p.text = q.text;
    if (optStr(q.inBase)) p.inBase = str(q.inBase);
    if (optStr(q.outBase)) p.outBase = str(q.outBase);
    if (['inductive', 'capacitive', 'photo', 'reed', 'float', 'pressure', 'temp'].includes(q.sense as string)) p.sense = q.sense as Part['sense'];
    if (q.npn === true) p.npn = true;
    if (optStr(q.solA)) p.solA = str(q.solA);
    if (optStr(q.solB)) p.solB = str(q.solB);
    if (typeof q.speed === 'number' && q.speed > 0) p.speed = Math.min(100, q.speed);
    if (typeof q.n === 'number' && q.n >= 1) p.n = Math.min(40, Math.round(q.n));
    if (q.inst13 === true) p.inst13 = true;
    if (typeof q.watt === 'number' && q.watt >= 0 && q.watt < 1e8) p.watt = q.watt;
    if (typeof q.pf === 'number' && q.pf > 0 && q.pf <= 1) p.pf = q.pf;
    if (typeof q.eff === 'number' && q.eff > 0 && q.eff <= 1) p.eff = q.eff;
    if (typeof q.volt === 'number' && q.volt > 0 && q.volt < 1e5) p.volt = q.volt;
    if (q.lighting === true) p.lighting = true;
    if (typeof q.amps === 'number' && q.amps > 0 && q.amps < 1e5) p.amps = q.amps;
    if (q.elb === true) p.elb = true;
    if (q.bars === 3 || q.bars === 4) p.bars = q.bars;
    if (typeof q.mm2 === 'number' && q.mm2 > 0 && q.mm2 < 1e5) p.mm2 = q.mm2;
    if (q.sock === 'pf' || q.sock === 'pfr') p.sock = q.sock;
    if (typeof q.kva === 'number' && q.kva > 0 && q.kva < 1e6) p.kva = q.kva;
    if (typeof q.z === 'number' && q.z > 0 && q.z < 100) p.z = q.z;
    if (typeof q.xr === 'number' && q.xr > 0 && q.xr < 1000) p.xr = q.xr;
    if (typeof q.kv === 'number' && q.kv > 0 && q.kv < 1000) p.kv = q.kv;
    if (typeof q.ka === 'number' && q.ka > 0 && q.ka < 1000) p.ka = q.ka;
    if (typeof q.count === 'number' && q.count >= 1) p.count = Math.min(999999, Math.round(q.count));
    if (optStr(q.pos3)) p.pos3 = str(q.pos3).slice(0, 60);
    if (q.sel === -1 || q.sel === 1) p.sel = q.sel;
    if (q.ac === true) p.ac = true;
    if (q.ncOut === true) p.ncOut = true;
    if (q.conn === 'din') p.conn = 'din';
    // 온도 기기
    const temp = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= -100 && v <= 2000;
    if (temp(q.sv)) p.sv = q.sv as number;
    if (typeof q.hys === 'number' && q.hys > 0 && q.hys <= 500) p.hys = q.hys;
    if (temp(q.alarm)) p.alarm = q.alarm as number;
    if (q.tcMode === 'heat' || q.tcMode === 'cool') p.tcMode = q.tcMode;
    if (q.ctrl === 'onoff') p.ctrl = 'onoff';
    for (const k of ['hz', 'hzH', 'hzM', 'hzL'] as const) if (typeof q[k] === 'number' && Number.isFinite(q[k]) && (q[k] as number) >= 0 && (q[k] as number) <= 400) p[k] = q[k] as number;
    for (const k of ['acc', 'dec'] as const) if (typeof q[k] === 'number' && Number.isFinite(q[k]) && (q[k] as number) >= 0.1 && (q[k] as number) <= 3600) p[k] = q[k] as number;
    if (q.ph1 === true) p.ph1 = true;
    for (const k of ['uf', 'ohm'] as const) if (typeof q[k] === 'number' && Number.isFinite(q[k]) && (q[k] as number) > 0 && (q[k] as number) < 1e6) p[k] = q[k] as number;
    for (const k of ['pb', 'ti', 'td', 'cycle'] as const) if (typeof q[k] === 'number' && Number.isFinite(q[k]) && (q[k] as number) >= 0) p[k] = q[k] as number;
    if (typeof q.zone === 'string' && q.zone.trim()) p.zone = q.zone.slice(0, 40);
    if (typeof q.tLoad === 'string' && q.tLoad.trim()) p.tLoad = q.tLoad.slice(0, 40);
    if (q.tLoadCool === true) p.tLoadCool = true;
    if (temp(q.amb)) p.amb = q.amb as number;
    if (temp(q.t0)) p.t0 = q.t0 as number;
    if (temp(q.tmax)) p.tmax = q.tmax as number;
    if (typeof q.rise === 'number' && q.rise > 0 && q.rise <= 1000) p.rise = q.rise;
    if (typeof q.fall === 'number' && q.fall > 0 && q.fall <= 1000) p.fall = q.fall;
    if (typeof q.lag === 'number' && q.lag > 0 && q.lag <= 3600) p.lag = q.lag;
    if (optStr(q.term)) p.term = str(q.term).slice(0, 24);
    if (typeof q.w === 'number' && q.w >= 2) p.w = Math.min(400, Math.round(q.w));
    if (typeof q.h === 'number' && q.h >= 2) p.h = Math.min(400, Math.round(q.h));
    if (Array.isArray(q.sched)) {
      const day = 86400000;
      const sched = q.sched
        .filter((x): x is [number, number] => Array.isArray(x) && x.length === 2 && typeof x[0] === 'number' && typeof x[1] === 'number' && Number.isFinite(x[0]) && Number.isFinite(x[1]))
        .map((x) => [((x[0] % day) + day) % day, ((x[1] % day) + day) % day] as [number, number])
        .slice(0, 24);
      p.sched = sched;
    }
    if (q.pos0 === -1 || q.pos0 === 1) p.pos0 = q.pos0;
    if (typeof q.idn === 'number' && q.idn > 0 && q.idn <= 3000) p.idn = q.idn;
    if (q.pe === true) p.pe = true;
    if (q.failSafe === true) p.failSafe = true;
    if (q.dark === true) p.dark = true;
    if (typeof q.v1 === 'number' && q.v1 >= 6 && q.v1 <= 1000) p.v1 = q.v1;
    if (typeof q.v2 === 'number' && q.v2 >= 6 && q.v2 <= 1000) p.v2 = q.v2;
    // 수조: 수위 · 전극봉 높이 · 속도 (%, %/s)
    for (const k of ['lv0', 'e1', 'e2', 'e3', 'fillRate', 'drainRate', 'useRate', 'pct'] as const) if (typeof q[k] === 'number' && Number.isFinite(q[k]) && (q[k] as number) >= 0 && (q[k] as number) <= 100) p[k] = q[k] as number;
    for (const k of ['fillTag', 'drainTag'] as const) if (typeof q[k] === 'string' && (q[k] as string).trim()) p[k] = (q[k] as string).slice(0, 40);
    if (Array.isArray(q.hmi)) {
      // HMI 화면 칸: 버튼 · 스위치 · 램프 (최대 12)
      p.hmi = q.hmi
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .filter((x) => x.kind === 'btn' || x.kind === 'sw' || x.kind === 'lamp')
        .slice(0, 12)
        .map((x) => ({ kind: x.kind as 'btn' | 'sw' | 'lamp', label: typeof x.label === 'string' ? x.label.slice(0, 24) : '', dev: typeof x.dev === 'string' ? x.dev.slice(0, 24) : '', ...(COLORS.includes(x.color as LampColor) ? { color: x.color as LampColor } : {}) }));
    }
    parts.push(p);
  }
  const wires: Wire[] = [];
  for (const r of Array.isArray(o.wires) ? o.wires : []) {
    if (!r || typeof r !== 'object') continue;
    const q = r as Record<string, unknown>;
    const a = pt(q.a);
    const b = pt(q.b);
    if (!a || !b || (a[0] === b[0] && a[1] === b[1])) continue;
    const w: Wire = { id: str(q.id) || uid('cw'), a, b };
    if (WIRE_COLORS.includes(q.color as WireColor)) w.color = q.color as WireColor;
    const cable = sanitizeCable(q.cable);
    if (cable) w.cable = cable;
    wires.push(w);
  }
  const ops: OpStep[] = [];
  for (const r of Array.isArray(o.ops) ? o.ops : []) {
    if (!r || typeof r !== 'object') continue;
    const q = r as Record<string, unknown>;
    const action = q.action === 'on' || q.action === 'off' || q.action === 'left' || q.action === 'right' || q.action === 'temp' || q.action === 'leak' || q.action === 'level' || q.action === 'set' ? q.action : 'press';
    const op: OpStep = { id: str(q.id) || uid('op'), wait: Math.max(0, num(q.wait)), tag: str(q.tag), action, hold: Math.max(0, num(q.hold, action === 'temp' || action === 'leak' || action === 'level' || action === 'set' ? 0 : 300)) };
    if (action === 'temp') op.value = Math.min(2000, Math.max(-100, num(q.value, 20)));
    if (action === 'leak') op.value = Math.min(1e8, Math.max(0, num(q.value, 0)));
    if (action === 'level' || action === 'set') op.value = Math.min(100, Math.max(0, num(q.value, 50)));
    if (optStr(q.note)) op.note = str(q.note);
    ops.push(op);
  }
  const c: Circuit = { parts, wires, ops };
  if (typeof o.duration === 'number' && o.duration > 0) c.duration = o.duration;
  if (o.autoChart === false) c.autoChart = false;
  if (typeof o.applied === 'string') c.applied = o.applied;
  if (typeof o.clock === 'number' && o.clock > 0 && o.clock < 86400000) c.clock = o.clock;
  if (o.supply === 'hv') c.supply = 'hv';
  if (typeof o.price === 'number' && o.price >= 0 && o.price < 1e5) c.price = o.price;
  if (typeof o.basePrice === 'number' && o.basePrice >= 0 && o.basePrice < 1e6) c.basePrice = o.basePrice;
  if (typeof o.contractKw === 'number' && o.contractKw > 0 && o.contractKw < 1e6) c.contractKw = o.contractKw;
  // 배선 계획: 있는 부품의 단자만, 단자 둘 이상인 넷만
  if (Array.isArray(o.plan)) {
    const ids = new Set(c.parts.map((p) => p.id));
    const plan = (o.plan as unknown[]).slice(0, 5000).flatMap((n) => {
      const q = n as { pins?: unknown; color?: unknown };
      if (!q || !Array.isArray(q.pins)) return [];
      const pins = (q.pins as unknown[]).filter((x): x is [string, number] => Array.isArray(x) && typeof x[0] === 'string' && ids.has(x[0]) && Number.isInteger(x[1]) && (x[1] as number) >= 0 && (x[1] as number) < 200).map(([id, i]) => [id, i] as [string, number]);
      if (pins.length < 2) return [];
      return [{ pins, ...(typeof q.color === 'string' && WIRE_COLORS.includes(q.color as WireColor) ? { color: q.color as WireColor } : {}) }];
    });
    if (plan.length) c.plan = plan;
  }
  if (typeof o.relayMs === 'number' && o.relayMs > 0 && o.relayMs <= 1000) c.relayMs = o.relayMs;
  if (typeof o.vll === 'number' && o.vll > 0 && o.vll < 1e5) c.vll = o.vll;
  if (o.system === '3p3w' || o.system === '1p3w' || o.system === '1p2w') c.system = o.system;
  if (o.earthing === 'TT') c.earthing = 'TT';
  if (typeof o.ra === 'number' && o.ra > 0 && o.ra < 1e6) c.ra = o.ra;
  if (typeof o.rb === 'number' && o.rb > 0 && o.rb < 1e6) c.rb = o.rb;
  if (Array.isArray(o.wired)) {
    const wired = o.wired.filter((x): x is string => typeof x === 'string' && x.length < 200);
    if (wired.length) c.wired = wired;
  }
  return c;
}
