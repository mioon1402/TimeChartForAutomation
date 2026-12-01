import { describe, expect, it } from 'vitest';
import type { Circuit, Part, Wire } from '../src/circuit/types';
import { CircuitModel, CircuitSim, runScenario, type ScenarioResult } from '../src/circuit/engine';
import { circuitExamples } from '../src/circuit/examples';
import { checkCircuit, partsList } from '../src/circuit/bom';
import { verifyWiring } from '../src/circuit/verify';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { analyzePower, PowerModel } from '../src/circuit/power';
import { pinPositions } from '../src/circuit/parts';
import { toSchematic } from '../src/circuit/schematic';

const changes = (res: ScenarioResult, key: string) =>
  res.tracks
    .find((t) => t.key === key)!
    .points.filter((p, i, a) => i === 0 || p.v !== a[i - 1].v)
    .map((p) => [Math.round(p.t), p.v]);
const ex = (id: string) => circuitExamples().find((e) => e.id === id)!.build();
const byTag = (c: Circuit, tag: string) => c.parts.find((p) => p.tag === tag)!;
const pinAt = (p: Part, label: string) => {
  const i = (p.type === 'r_lamp' ? ['X1', 'X2'] : []).indexOf(label);
  return pinPositions(p)[i];
};

describe('제어용 변압기 (3상 3선식 380V 공장)', () => {
  const c = ex('ctrl-transformer');
  const m = new CircuitModel(c);
  const res = runScenario(c, m);

  it('2차 220V 로 자기유지: 기동 · 과부하 트립 · 복귀 · 기동, 1차를 끊으면 조작 전원이 없어 정지 (다시 넣어도 정지 그대로)', () => {
    expect(changes(res, 'coil:MC1')).toEqual([
      [0, 0],
      [1000, 1],
      [4000, 0],
      [7000, 1],
      [10000, 0],
    ]);
    expect(changes(res, 'load:YL1')).toEqual([
      [0, 0],
      [4000, 1],
      [6000, 0],
    ]);
    expect(res.warnings).toEqual([]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(verifyWiring(c, m)).toEqual([]);
  });

  it('2차 X2 를 PE 에 이어도 단락이 아니고, 외함은 접지된 것으로 본다', () => {
    const sim = new CircuitSim(m);
    sim.settle();
    expect(sim.shorted).toBe(false);
    expect(sim.x2Earthed).toBe(true);
    const t = m.ctrList[0];
    expect([sim.netPole[t.x[0]], sim.netPole[t.x[1]]]).toEqual(['X1', 'X2']);
    // 3상 3선식이라 N 은 없다
    expect(m.sources.some((s) => s.id === 'N')).toBe(false);
  });

  it('해석: 2차가 쓰는 전력만큼 1차 전류 (MC1 10 W + 운전등 2 W → 1차 12/380 A, 2차 12/220 A)', () => {
    const sim = new CircuitSim(m);
    sim.settle();
    sim.applyAll([{ tag: 'PB1', on: true }]);
    sim.applyAll([{ tag: 'PB1', on: false }]);
    const st = new PowerModel(c, m).solve(sim);
    expect(st.partI.get(byTag(c, 'CB0').id)).toBeCloseTo(12 / 380, 6);
    expect(st.partI.get(byTag(c, 'F1').id)).toBeCloseTo(12 / 220, 6);
    const a = analyzePower(c, m);
    expect(a.loads.find((l) => l.tag === 'MC1')!.vSup).toBe(220);
  });

  it('2차는 주 전원과 절연: X1 과 L1 사이에 단 램프는 켜지지 않고 [검사] 가 알림', () => {
    const tr1 = byTag(c, 'TR1');
    const mccb = byTag(c, 'MCCB');
    const lamp: Part = { id: 'lx', type: 'r_lamp', x: 80, y: 60, rot: 0, tag: 'HL9', color: 'white' };
    const w = (id: string, a: [number, number], b: [number, number]): Wire => ({ id, a, b });
    const x: Circuit = { ...c, parts: [...c.parts, lamp], wires: [...c.wires, w('wx1', pinAt(lamp, 'X1'), pinPositions(tr1)[2]), w('wx2', pinAt(lamp, 'X2'), pinPositions(mccb)[1])] };
    const mx = new CircuitModel(x);
    const sim = new CircuitSim(mx);
    sim.settle();
    expect(sim.energized.has('lx')).toBe(false);
    expect(verifyWiring(x, mx).some((i) => i.msg.includes('HL9') && i.msg.includes('서로 다른 (절연된) 전원'))).toBe(true);
  });

  it('1차 탭이 맞지 않으면 · 2차 퓨즈가 없으면 [검사] 가 알림', () => {
    const wrong = { ...c, parts: c.parts.map((p) => (p.tag === 'TR1' ? { ...p, v1: 220 } : p)) };
    expect(verifyWiring(wrong, new CircuitModel(wrong)).some((i) => i.msg.includes('1차 정격 220V') && i.msg.includes('2차가 380V'))).toBe(true);
    // 퓨즈 F1 을 빼고 그 자리를 선으로 이으면 2차에서 바로 조작 회로로
    const f1 = byTag(c, 'F1');
    const [fa, fb] = pinPositions(f1);
    const bare: Circuit = { ...c, parts: c.parts.filter((p) => p.id !== f1.id), wires: [...c.wires, { id: 'jf', a: fa, b: fb }] };
    const mb = new CircuitModel(bare);
    expect(mb.ctrList.length).toBe(1);
    expect(verifyWiring(bare, mb).some((i) => i.msg.includes('2차 X1 이 퓨즈'))).toBe(true);
  });

  it('부품 리스트 · 저장 · 회로도 안내', () => {
    expect(partsList(c).find((r) => r.tag === 'TR1')!.spec).toBe('380/220V 500VA');
    const back = sanitizeCircuit(JSON.parse(JSON.stringify(c)))!.parts.find((p) => p.tag === 'TR1')!;
    expect([back.v1, back.v2, back.kva]).toEqual([380, 220, 0.5]);
    const bad = JSON.parse(JSON.stringify(c));
    bad.parts.find((p: Part) => p.tag === 'TR1').v2 = -5;
    expect(sanitizeCircuit(bad)!.parts.find((p) => p.tag === 'TR1')!.v2).toBeUndefined();
    expect(toSchematic(c).notes.join()).toContain('제어용 변압기');
  });
});
