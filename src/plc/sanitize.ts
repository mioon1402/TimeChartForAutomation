import type { WavePoint } from '../model/types';
import type { MachineModel, PlcConfig, PlcDialect, SimSettings, Stimulus } from './types';
import { defaultSimSettings } from './types';

/** 저장 파일에서 읽은 PLC 설정을 검사한다: 종류가 틀린 값은 기본값으로, 모양이 틀린 자극 · 설비 모델은 버린다 */

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);
const objs = (x: unknown): Obj[] => (Array.isArray(x) ? x.filter(isObj) : []);
const num = (x: unknown, d: number, lo = -Infinity, hi = Infinity): number => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d);
const str = (x: unknown, d = ''): string => (typeof x === 'string' ? x : d);
const DIALECTS: readonly PlcDialect[] = ['mitsubishi', 'ls', 'siemens', 'st'];

function points(raw: unknown): WavePoint[] {
  const out = objs(raw)
    .filter((p) => typeof p.t === 'number' && Number.isFinite(p.t))
    .map((p) => ({ t: p.t as number, v: Number(p.v) ? 1 : 0 }))
    .sort((a, b) => a.t - b.t);
  return out.length ? out : [{ t: 0, v: 0 }];
}

function stimulus(o: Obj): Stimulus | null {
  const device = str(o.device);
  if (o.mode === 'const') return { device, mode: 'const', value: Number(o.value) ? 1 : 0 };
  if (o.mode === 'pulse') return { device, mode: 'pulse', pulses: objs(o.pulses).map((p) => ({ start: num(p.start, NaN), end: num(p.end, NaN) })).filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end)) };
  if (o.mode === 'wave') return { device, mode: 'wave', points: points(o.points) };
  return null;
}

function model(o: Obj, i: number): MachineModel | null {
  const id = str(o.id) || `m${i}`;
  const name = str(o.name);
  if (o.type === 'cylinder')
    return { id, type: 'cylinder', name, extend: str(o.extend), retract: str(o.retract), extSensor: str(o.extSensor), retSensor: str(o.retSensor), extendTime: num(o.extendTime, 500, 0), retractTime: num(o.retractTime, 500, 0), initial: Number(o.initial) ? 1 : 0 };
  if (o.type === 'delay') return { id, type: 'delay', name, source: str(o.source), target: str(o.target), onDelay: num(o.onDelay, 0, 0), offDelay: num(o.offDelay, 0, 0), invert: o.invert === true };
  if (o.type === 'axis') {
    const min = num(o.min, 0);
    const max = Math.max(min, num(o.max, min + 1000));
    return {
      id,
      type: 'axis',
      name,
      fwd: str(o.fwd),
      rev: str(o.rev),
      speed: num(o.speed, 100, 0),
      speeds: objs(o.speeds).map((s) => ({ device: str(s.device), speed: num(s.speed, 0, 0) })),
      min,
      max,
      initial: num(o.initial, min, min, max),
      counter: str(o.counter),
      sensors: objs(o.sensors).map((s) => ({ device: str(s.device), from: num(s.from, 0), to: num(s.to, 0) })),
      unit: str(o.unit),
    };
  }
  return null;
}

export function sanitizePlc(raw: unknown): PlcConfig | undefined {
  if (!isObj(raw)) return undefined;
  const d = defaultSimSettings();
  const s: Obj = isObj(raw.sim) ? raw.sim : {};
  const sim: SimSettings = {
    ...(s as Partial<SimSettings>),
    scanTime: num(s.scanTime, d.scanTime, 0.1, 10000),
    duration: num(s.duration, d.duration, 1),
    timerBase: num(s.timerBase, d.timerBase, 1, 1000),
    mitsubishiSeries: s.mitsubishiSeries === 'Q' ? 'Q' : 'FX',
    stimuli: objs(s.stimuli)
      .map(stimulus)
      .filter((x): x is Stimulus => !!x),
    models: objs(s.models)
      .map(model)
      .filter((x): x is MachineModel => !!x),
    watch: Array.isArray(s.watch) ? s.watch.filter((w): w is string => typeof w === 'string') : [],
    stepDevice: str(s.stepDevice),
    autoTrim: typeof s.autoTrim === 'boolean' ? s.autoTrim : d.autoTrim,
  };
  const out: PlcConfig = {
    dialect: DIALECTS.includes(raw.dialect as PlcDialect) ? (raw.dialect as PlcDialect) : 'mitsubishi',
    source: str(raw.source),
    comments: str(raw.comments),
    sim,
  };
  if (raw.view === 'ladder' || raw.view === 'text') out.view = raw.view;
  // 래더는 읽을 때 readLadder 가 모양을 본다 (틀리면 니모닉으로)
  if (isObj(raw.ladder)) out.ladder = raw.ladder as unknown as PlcConfig['ladder'];
  return out;
}
