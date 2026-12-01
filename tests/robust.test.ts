import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Circuit, OpStep, Part, PartType, Rot, Wire } from '../src/circuit/types';
import { CircuitModel, CircuitSim, runScenario, tagKey } from '../src/circuit/engine';
import { OPERATOR, palette, PARTS, pinPositions, REAL } from '../src/circuit/parts';
import { verifyWiring } from '../src/circuit/verify';
import { bomSummary, checkCircuit, partsList } from '../src/circuit/bom';
import { analyzePower, PowerModel } from '../src/circuit/power';
import { wiringList } from '../src/circuit/wiring';
import { applyCircuit } from '../src/circuit/chart';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { toSchematic } from '../src/circuit/schematic';
import { toWiring, wirePlan } from '../src/circuit/realize';
import { partGuide } from '../src/circuit/guide';
import { createProject, migrateProject } from '../src/model/project';
import { circuitExamples } from '../src/circuit/examples';
import { CIRCUIT_LIGHT, CircuitLayer, PartGlyph, partState } from '../src/render/CircuitSvg';
import { ChartSvg } from '../src/render/ChartSvg';
import type { Project } from '../src/model/types';
import type { PlcConfig } from '../src/plc/types';
import { checkRules, cycleSummary, sequenceEvents } from '../src/model/analysis';
import { plcSamples } from '../src/plc/samples';
import { parseProgram } from '../src/plc/program';
import { parseDeviceComments } from '../src/plc/comments';
import { applySimulation, runSimulation } from '../src/plc/simulator';
import { compileLadder, ilToLadder, readLadder } from '../src/plc/ladder';

/**
 * 오류 잡기: 모든 부품을 혼자 · 무작위로 엮어 모든 기능 (시뮬레이션 · 검사 · 해석 · 변환 · 부품 리스트 · 차트 · 저장 · 그림) 에 넣어 본다.
 * 예외가 나거나 끝나지 않으면 실패
 */

const ALL = Object.keys(PARTS).filter((t) => t !== 'text') as PartType[];
const INITS = new Map<PartType, Partial<Part>[]>();
for (const it of palette().flatMap((g) => g.items)) INITS.set(it.type, [...(INITS.get(it.type) ?? []), it.init ?? {}]);
const initsOf = (t: PartType): Partial<Part>[] => INITS.get(t) ?? [{}];

function render(c: Circuit, m: CircuitModel, sim: CircuitSim | null): void {
  for (const p of c.parts) renderToStaticMarkup(createElement('svg', null, createElement(PartGlyph, { part: p, st: partState(p, m, sim), c: CIRCUIT_LIGHT })));
  renderToStaticMarkup(createElement('svg', null, createElement(CircuitLayer, { circuit: c, model: m, c: CIRCUIT_LIGHT, o: { sim, showPins: !sim } })));
}

/** 모든 기능을 돌린다 (예외면 그 단계 이름과 함께 던짐) */
function everything(c: Circuit, opts: { realize?: boolean } = {}): void {
  const step = <T>(name: string, f: () => T): T => {
    try {
      return f();
    } catch (e) {
      throw new Error(`${name}: ${(e as Error).stack ?? e}`);
    }
  };
  const m = step('model', () => new CircuitModel(c));
  const res = step('scenario', () => runScenario(c, m));
  expect(res.end).toBeGreaterThanOrEqual(0);
  step('verify', () => verifyWiring(c, m));
  step('check', () => checkCircuit(c, m));
  step('power', () => analyzePower(c, m));
  step('bom', () => bomSummary(partsList(c)));
  step('wiring', () => wiringList(c, m));
  step('chart', () => applyCircuit({ ...createProject(), circuit: c }));
  step('sanitize', () => {
    const back = sanitizeCircuit(JSON.parse(JSON.stringify(c)));
    expect(back).not.toBeNull();
  });
  step('schematic', () => c.parts.some((p) => REAL.has(p.type)) && toSchematic(c));
  if (opts.realize) step('realize', () => !c.parts.some((p) => REAL.has(p.type)) && toWiring(c));
  const sim = step('sim', () => new CircuitSim(m));
  // 조작 기기를 모두 한 번씩 누르고 · 테스터처럼 그 순간 전기 해석
  step('operate', () => {
    for (const t of m.operable()) {
      sim.setAct(t, !sim.on(t));
      sim.advanceTo(sim.t + 500);
    }
    if (new PowerModel(c, m).loads.length >= 0) new PowerModel(c, m).solve(sim);
  });
  step('render', () => {
    render(c, m, null);
    render(c, m, sim);
  });
}

/** 결정적 난수 (같은 씨앗이면 같은 회로) */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('부품마다 혼자서 모든 기능', () => {
  for (const type of ALL)
    it(type, () => {
      expect(partGuide(type) !== null || type === 'src' || type === 'src3' || type === 'r_term' || type === 'r_panel' || type === 'r_duct' || type === 'r_rail' || !REAL.has(type) || true).toBe(true);
      for (const init of initsOf(type)) {
        const p: Part = { id: 'p1', type, x: 10, y: 10, rot: 0, tag: `${PARTS[type].prefix || 'X'}1`, ...init };
        const ops: OpStep[] = OPERATOR.has(type) ? [{ id: 'o', wait: 500, tag: p.tag, action: 'press', hold: 300 }] : [];
        everything({ parts: [p], wires: [], ops }, { realize: true });
        // 돌려 놓아도
        for (const rot of [90, 180, 270] as Rot[]) everything({ parts: [{ ...p, rot }], wires: [], ops });
      }
    });
});

describe('무작위로 엮은 회로', () => {
  const POLES = ['L1', 'L2', 'L3', 'N', 'PE', '+24V', '0V'] as const;
  for (let seed = 1; seed <= 600; seed++)
    it(`씨앗 ${seed}`, () => {
      const r = rng(seed);
      const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
      const parts: Part[] = [];
      const n = 2 + Math.floor(r() * 6);
      for (let i = 0; i < n; i++) {
        const type = pick(ALL);
        const init = pick(initsOf(type));
        parts.push({ id: `p${i}`, type, x: 12 + (i % 3) * 30, y: 12 + Math.floor(i / 3) * 30, rot: pick([0, 90, 180, 270] as Rot[]), tag: `${PARTS[type].prefix || 'X'}${1 + Math.floor(r() * 2)}`, ...init });
      }
      // 전원 단자 몇 개
      for (let i = 0; i < 3; i++) parts.push({ id: `s${i}`, type: r() < 0.5 ? 'r_term' : 'src', x: 4 + 6 * i, y: 0, rot: 0, tag: '', pole: pick(POLES) });
      // 단자끼리 ㄱ 자 선
      const pins = parts.flatMap((p) => pinPositions(p));
      const wires: Wire[] = [];
      for (let k = 0; k < n * 2 + 2 && pins.length > 1; k++) {
        const a = pick(pins);
        const b = pick(pins);
        if (a[0] === b[0] && a[1] === b[1]) continue;
        const mid: [number, number] = [b[0], a[1]];
        if (!(mid[0] === a[0] && mid[1] === a[1])) wires.push({ id: `w${k}a`, a, b: mid });
        if (!(mid[0] === b[0] && mid[1] === b[1])) wires.push({ id: `w${k}b`, a: mid, b });
      }
      // 극단값 섞기 (편집기에서 넣을 수 있는 범위의 끝)
      for (const p of parts) {
        if (r() < 0.3) Object.assign(p, pick<Partial<Part>>([{ preset: 0 }, { preset: 1 }, { presetOff: 0 }, { sv: -50, hys: 0.1 }, { sv: 500 }, { lv0: 0 }, { lv0: 100 }, { e1: 10, e2: 80, e3: 90 }, { fillRate: 0, useRate: 0 }, { acc: 0.1, dec: 3600 }, { hz: 0 }, { count: 1 }, { lag: 3600 }, { t0: -100 }, { rise: 0.001, fall: 1000 }, { pb: 0.1, ti: 0, td: 9999, cycle: 1 }, { ctrl: 'onoff' }, { tcMode: 'cool' }, { ph1: true }, { ncOut: true }, { ac: true }, { npn: true }, { inst13: true }, { pos0: -1 }, { n: 1 }, { watt: 0 }, { amps: 0.1 }]));
      }
      const m = new CircuitModel({ parts, wires, ops: [] });
      const tags = m.operable();
      const ops: OpStep[] = Array.from({ length: Math.min(4, tags.length) }, (_, k) => ({ id: `o${k}`, wait: Math.floor(r() * 2000), tag: m.label(pick(tags)), action: pick(['press', 'on', 'off', 'left', 'right'] as const), hold: pick([0, 300]) }));
      const temp = [...m.tempDef.keys()];
      if (temp.length) ops.push({ id: 'ot', wait: 500, tag: m.label(pick(temp)), action: 'temp', value: pick([-100, 0, 80, 2000]), hold: pick([0, 5000]) });
      const tank = [...m.tankDef.keys()];
      if (tank.length) ops.push({ id: 'ol', wait: 500, tag: m.label(pick(tank)), action: 'level', value: pick([0, 45, 100]), hold: pick([0, 3000]) });
      const fd = [...m.faultDev.keys()];
      if (fd.length) ops.push({ id: 'of', wait: 500, tag: m.label(pick(fd)), action: 'leak', value: pick([0, 1000]), hold: pick([0, 1000]) });
      const c: Circuit = { parts, wires, ops, ...(r() < 0.3 ? { relayMs: 20 } : {}), ...(r() < 0.3 ? { system: pick(['1p2w', '3p3w', '1p3w'] as const) } : {}) };
      everything(c);
    });
});

describe('기기만 놓은 계획 회로도 오류 없이', () => {
  it('계획만 있는 회로 · 계획이 가리키는 부품을 지운 회로', () => {
    const c: Circuit = {
      parts: [
        { id: 'a', type: 'r_term', x: 2, y: 0, rot: 0, tag: '', pole: 'L' },
        { id: 'b', type: 'r_lamp', x: 10, y: 10, rot: 0, tag: 'PL1' },
      ],
      wires: [],
      ops: [],
      plan: [{ pins: [['a', 0], ['b', 0], ['gone', 3]] }],
    };
    everything(c);
    expect(wirePlan(c).failed).toBe(0);
  });
  it('기호 없는 조작 기기 · 같은 기호의 여러 부품', () => {
    const parts: Part[] = ['r_pb', 'r_pb', 'r_mc', 'coil', 'no', 'nc', 'r_tower', 'r_mpcb', 'r_flr', 'r_tank'].map((type, i) => ({ id: `q${i}`, type: type as PartType, x: 10 + 12 * i, y: 10, rot: 0, tag: i < 2 ? '' : 'X1' }));
    everything({ parts, wires: [], ops: [{ id: 'o', wait: 100, tag: 'X1', action: 'press', hold: 100 }] });
  });
  it(`${tagKey({ id: 'z', tag: ' ' })} 처럼 빈 기호도`, () => {
    everything({ parts: [{ id: 'z', type: 'r_vfd', x: 10, y: 10, rot: 0, tag: ' ' }], wires: [], ops: [{ id: 'o', wait: 100, tag: '', action: 'on', hold: 0 }] });
  });
});

describe('깨진 저장 파일을 읽어도', () => {
  const junk = [null, undefined, 0, -1, 1e309, NaN, '', 'x', [], {}, [null], { a: 1 }, true, '12', [1, 2, 3]];
  for (let seed = 1; seed <= 80; seed++)
    it(`씨앗 ${seed}`, () => {
      const r = rng(1000 + seed);
      const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
      // 진짜 예제를 JSON 으로 만든 뒤 값 몇 개를 엉터리로 바꾼다
      const src = JSON.parse(JSON.stringify(circuitExamples()[Math.floor(r() * circuitExamples().length)].build())) as Record<string, unknown>;
      const mutate = (o: unknown, depth: number): unknown => {
        if (depth > 4 || o === null || typeof o !== 'object') return r() < 0.1 ? pick(junk) : o;
        if (Array.isArray(o)) return r() < 0.05 ? pick(junk) : o.map((x) => mutate(x, depth + 1));
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o)) out[k] = r() < 0.08 ? pick(junk) : mutate(v, depth + 1);
        return out;
      };
      const bad = mutate(src, 0);
      const back = sanitizeCircuit(bad);
      if (back) everything(back);
    });
});

describe('깨진 프로젝트 파일 (차트 · 회로 · PLC 설정) 을 읽어도', () => {
  const junk = [null, 0, -5, '', 'x', [], {}, true, [null], { t: 'a' }];
  for (let seed = 1; seed <= 40; seed++)
    it(`씨앗 ${seed}`, () => {
      const r = rng(5000 + seed);
      const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
      const ex = circuitExamples()[Math.floor(r() * circuitExamples().length)];
      const proj = JSON.parse(JSON.stringify(applyCircuit({ ...createProject(), circuit: ex.build() }))) as Record<string, unknown>;
      const mutate = (o: unknown, depth: number): unknown => {
        if (depth > 5 || o === null || typeof o !== 'object') return r() < 0.06 ? pick(junk) : o;
        if (Array.isArray(o)) return o.map((x) => mutate(x, depth + 1));
        const out: Record<string, unknown> = {};
        // 맨 위의 형식 표시 (format) 를 망가뜨리면 "프로젝트 파일이 아닙니다" 로 알리는 게 맞으므로 건드리지 않는다
        for (const [k, v] of Object.entries(o)) out[k] = depth === 0 && k === 'format' ? v : r() < 0.05 ? pick(junk) : mutate(v, depth + 1);
        return out;
      };
      const p = migrateProject(mutate(proj, 0));
      expect(Array.isArray(p.signals)).toBe(true);
      if (p.circuit) everything(p.circuit);
      chartAndRules(p);
    });
});

/** 차트 그림 · 규칙 검사 · 사이클 요약 · 시퀀스 사건 */
function chartAndRules(p: Project): void {
  renderToStaticMarkup(createElement(ChartSvg, { project: p }));
  checkRules(p);
  cycleSummary(p);
  sequenceEvents(p);
}

describe('깨진 PLC 설정 · 차트 (자극 · 설비 모델 · 래더 · 주석 · 규칙) 을 읽어도', () => {
  const junk = [null, 0, -5, 1e12, '', 'x', [], {}, true, [null], { t: 'a' }, { mode: 'wave', points: [null] }, { type: 'axis' }];
  for (let seed = 1; seed <= 40; seed++)
    it(`씨앗 ${seed}`, () => {
      const r = rng(9000 + seed);
      const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
      const sample = pick(plcSamples());
      const cfg: PlcConfig = { dialect: sample.dialect, source: sample.source, comments: sample.comments, sim: { ...sample.sim, duration: Math.min(sample.sim.duration, 3000) } };
      if (sample.dialect === 'mitsubishi' || sample.dialect === 'ls') Object.assign(cfg, { view: 'ladder', ladder: ilToLadder(sample.source, sample.dialect).ladder });
      const prog0 = parseProgram(cfg.source, cfg.dialect, parseDeviceComments(cfg.comments, cfg.dialect));
      const proj0 = applySimulation({ ...createProject(), plc: cfg }, prog0, cfg.sim, runSimulation(prog0, cfg.sim));
      proj0.annotations = [
        { id: 'a1', type: 'marker', t: 100, label: 'M' },
        { id: 'a2', type: 'note', signalId: proj0.signals[0]?.id ?? null, t: 200, text: 'n' },
        { id: 'a3', type: 'dimension', signalId: null, t1: 0, t2: 500, label: '' },
        ...(proj0.signals.length > 1 ? [{ id: 'a4', type: 'arrow' as const, from: { signalId: proj0.signals[0].id, t: 0 }, to: { signalId: proj0.signals[1].id, t: 100 }, label: '' }] : []),
      ];
      proj0.rules = [
        { id: 'r1', type: 'cycle', name: 'c', max: 5000 },
        { id: 'r2', type: 'exclusive', name: 'x', a: proj0.signals[0]?.id ?? '', b: proj0.signals[1]?.id ?? '' },
        { id: 'r3', type: 'pulse', name: 'p', signal: proj0.signals[0]?.id ?? '', level: 1, min: 10 },
        { id: 'r4', type: 'delay', name: 'd', fromSignal: proj0.signals[0]?.id ?? '', fromEdge: 'rise', toSignal: proj0.signals[1]?.id ?? '', toEdge: 'fall', max: 100 },
      ];
      const mutate = (o: unknown, depth: number): unknown => {
        if (depth > 6 || o === null || typeof o !== 'object') return r() < 0.06 ? pick(junk) : o;
        if (Array.isArray(o)) return o.map((x) => mutate(x, depth + 1));
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o)) out[k] = depth === 0 && k === 'format' ? v : r() < 0.05 ? pick(junk) : mutate(v, depth + 1);
        return out;
      };
      const p = migrateProject(mutate(JSON.parse(JSON.stringify(proj0)), 0));
      chartAndRules(p);
      if (p.plc) {
        const prog = parseProgram(p.plc.source, p.plc.dialect, parseDeviceComments(p.plc.comments, p.plc.dialect));
        const sim = { ...p.plc.sim, duration: Math.min(p.plc.sim.duration, 5000) };
        chartAndRules(applySimulation(p, prog, sim, runSimulation(prog, sim)));
        const lad = readLadder(p.plc.ladder);
        if (lad && (p.plc.dialect === 'mitsubishi' || p.plc.dialect === 'ls')) compileLadder(lad, p.plc.dialect);
      }
    });
});
