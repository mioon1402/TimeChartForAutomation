import { describe, expect, it } from 'vitest';
import type { Circuit, Part } from '../src/circuit/types';
import { CircuitModel, CircuitSim, runScenario, type ScenarioResult } from '../src/circuit/engine';
import { circuitExamples } from '../src/circuit/examples';
import { checkCircuit, partsList } from '../src/circuit/bom';
import { verifyWiring } from '../src/circuit/verify';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { applyCircuit } from '../src/circuit/chart';
import { energyUse } from '../src/circuit/energy';
import { createProject } from '../src/model/project';

const MIN = 60_000;
const changes = (res: ScenarioResult, key: string) =>
  res.tracks
    .find((t) => t.key === key)!
    .points.filter((p, i, a) => i === 0 || p.v !== a[i - 1].v)
    .map((p) => [Math.round(p.t), p.v]);
const ex = (id: string) => circuitExamples().find((e) => e.id === id)!.build();
const withPart = (c: Circuit, tag: string, f: (p: Part) => Part): Circuit => ({ ...c, parts: c.parts.map((p) => (p.tag === tag ? f(p) : p)) });

describe('EOCR (전자식 과전류 계전기)', () => {
  const c = ex('eocr-motor');
  const res = runScenario(c, new CircuitModel(c));

  it('N 모드 예제: 기동 → 트립하면 펌프 정지 · 트립등, 리셋 뒤 다시 기동', () => {
    expect(changes(res, 'coil:MC1')).toEqual([
      [0, 0],
      [1000, 1],
      [5000, 0],
      [9000, 1],
      [12000, 0],
    ]);
    expect(changes(res, 'mot:M1')).toEqual([
      [0, '0'],
      [1000, 'FWD'],
      [5000, '0'],
      [9000, 'FWD'],
      [12000, '0'],
    ]);
    expect(changes(res, 'load:YL1')).toEqual([
      [0, 0],
      [5000, 1],
      [8000, 0],
    ]);
    // 조작 전원 (A1 · A2) 은 출력 칸을 따로 만들지 않는다
    expect(res.tracks.some((t) => t.key === 'load:EOCR1')).toBe(false);
    expect(res.warnings).toEqual([]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(verifyWiring(c, new CircuitModel(c))).toEqual([]);
  });

  it('접점표: R 모드 = 평소 95-96 닫힘 · 트립 때 바뀜, N 모드 = 전원이 들어오면 바뀌고 트립 · 정전이면 되돌아감', () => {
    for (const failSafe of [false, true]) {
      const x = withPart(c, 'EOCR1', (p) => ({ ...p, failSafe: failSafe || undefined }));
      const m = new CircuitModel(x);
      const sim = new CircuitSim(m);
      const b = m.conductors.find((k) => k.eocr === 'b')!;
      const a = m.conductors.find((k) => k.eocr === 'a')!;
      const st = () => [sim.conductorClosed(b), sim.conductorClosed(a)];
      sim.settle();
      // 조작 전원이 있고 정상
      expect(st()).toEqual(failSafe ? [false, true] : [true, false]);
      // 트립
      sim.applyAll([{ tag: 'EOCR1', on: true }]);
      expect(st()).toEqual(failSafe ? [true, false] : [false, true]);
      // 리셋
      sim.applyAll([{ tag: 'EOCR1', on: false }]);
      expect(st()).toEqual(failSafe ? [false, true] : [true, false]);
      // 조작 전원이 끊기면 두 모드 모두 출력 릴레이가 떨어진 자리 (R 은 트립해도 못 바꿈)
      sim.applyAll([{ tag: 'MCCB', on: false }]);
      expect(st()).toEqual([true, false]);
      sim.applyAll([{ tag: 'EOCR1', on: true }]);
      expect(st()).toEqual([true, false]);
    }
  });

  it('같은 결선에 R 모드로 두면 97-98 이 늘 열려 기동이 안 되고 트립등이 늘 켜짐', () => {
    const x = withPart(c, 'EOCR1', (p) => ({ ...p, failSafe: undefined }));
    const r = runScenario(x, new CircuitModel(x));
    expect(changes(r, 'coil:MC1')).toEqual([[0, 0]]);
    // R 모드의 95-96 은 평소 닫힘 (트립 때만 열림)
    expect(changes(r, 'load:YL1')).toEqual([
      [0, 1],
      [5000, 0],
      [8000, 1],
    ]);
  });

  it('부품 리스트 · 저장', () => {
    const row = partsList(c).find((r) => r.tag === 'EOCR1')!;
    expect(row.spec).toContain('N 모드');
    expect(row.spec).toContain('18A');
    expect(sanitizeCircuit(JSON.parse(JSON.stringify(c)))!.parts.find((p) => p.tag === 'EOCR1')!.failSafe).toBe(true);
    const bad = JSON.parse(JSON.stringify(c));
    bad.parts.find((p: Part) => p.tag === 'EOCR1').failSafe = 'yes';
    expect(sanitizeCircuit(bad)!.parts.find((p) => p.tag === 'EOCR1')!.failSafe).toBeUndefined();
  });
});

describe('전력량계 (단상)', () => {
  const c = ex('kwh-meter');
  const m = new CircuitModel(c);
  const res = runScenario(c, m);

  it('뒤에 이어진 부하만 센다', () => {
    expect(m.kwhMeters.map((k) => k.down.map((p) => p.tag).sort())).toEqual([['EL1', 'LD1', 'LD2']]);
  });

  it('히터 2 kW × 1 h + 전등 0.1 kW × 3 h + 전기 포트 1 kW × 0.5 h = 2.8 kWh, 켜진 동안 기울기로', () => {
    const wh = res.tracks.find((t) => t.kind === 'kwh')!;
    expect(wh.points.map((p) => [p.t, p.v])).toEqual([
      [0, 0],
      [10 * MIN, 0],
      [70 * MIN, 2.1],
      [100 * MIN, 2.15],
      [130 * MIN, 2.7],
      [190 * MIN, 2.8],
    ]);
    // [해석] 의 전력량과 같다
    expect(energyUse(c, res).kwh).toBeCloseTo(2.8, 6);
    expect(res.warnings).toEqual([]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(verifyWiring(c, m)).toEqual([]);
  });

  it('차트에 전력량 (kWh) 아날로그 줄, 시간 단위', () => {
    const p = applyCircuit({ ...createProject(), circuit: c });
    const row = p.signals.find((s) => s.address === 'WH1.kWh')!;
    expect(row.kind).toBe('analog');
    expect(row.unit).toBe('kWh');
    expect(row.analogMax).toBe(5);
    expect(p.settings.timeUnit).toBe('h');
  });

  it('전력량계 앞에 바로 물린 부하는 세지 않는다', () => {
    // 전등 분기 차단기를 전력량계 앞 (인입 L · N) 에서 바로 받게 바꾼다: 전력량계를 빼고도 전원에 닿으면 뒤가 아님
    const x: Circuit = { ...c, parts: c.parts.map((p) => (p.tag === 'WH1' ? { ...p, type: 'r_am' as const } : p)) };
    expect(new CircuitModel(x).kwhMeters).toEqual([]);
  });
});
