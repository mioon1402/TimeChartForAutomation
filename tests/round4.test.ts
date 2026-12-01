import { describe, expect, it } from 'vitest';
import type { Circuit, OpStep, Part, Wire } from '../src/circuit/types';
import { CircuitModel, runScenario, type ScenarioResult } from '../src/circuit/engine';
import { circuitExamples } from '../src/circuit/examples';
import { checkCircuit } from '../src/circuit/bom';
import { verifyWiring } from '../src/circuit/verify';
import { toWiring } from '../src/circuit/realize';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { applyCircuit } from '../src/circuit/chart';
import { createProject } from '../src/model/project';

const S = 1000;
const pts = (res: ScenarioResult, key: string) => res.tracks.find((t) => t.key === key)!.points.map((p) => [Math.round(p.t * 1000) / 1000, p.v] as [number, number | string]);
const changes = (res: ScenarioResult, key: string) =>
  res.tracks
    .find((t) => t.key === key)!
    .points.filter((p, i, a) => i === 0 || p.v !== a[i - 1].v)
    .map((p) => [Math.round(p.t), p.v]);
const ex = (id: string) => circuitExamples().find((e) => e.id === id)!.build();

describe('인버터 볼륨 (아날로그 10 · 2 · 5)', () => {
  const c = ex('vfd-pot');
  const res = runScenario(c, new CircuitModel(c));

  it('볼륨 50% → 30 Hz, 100% → 60 Hz, 20% → 12 Hz 로 가 · 감속 (0 ↔ 60 Hz 5초), 운전을 끄면 0 Hz', () => {
    expect(pts(res, 'hz:INV1')).toEqual([
      [0, 0],
      [1000, 0],
      [3500, 30],
      [6000, 30],
      [8500, 60],
      [12000, 60],
      [16000, 12],
      [18000, 12],
      [19000, 0],
    ]);
    expect(changes(res, 'pot:VR1')).toEqual([
      [0, 50],
      [6 * S, 100],
      [12 * S, 20],
    ]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('볼륨 1 · 3 을 바꿔 물리면 돌리는 방향이 거꾸로 (20% → 48 Hz), 다단속 (RH) 이 볼륨보다 먼저', () => {
    const vr = c.parts.find((p) => p.tag === 'VR1')!;
    // VR1 을 180° 돌리면 1 과 3 의 자리가 바뀐다 (선 끝은 그대로) → 단자 1 이 10 에, 3 이 5 에
    const swapped: Circuit = { ...c, parts: c.parts.map((p) => (p.id === vr.id ? { ...p, rot: 180, y: p.y + 4 } : p)), ops: [{ id: 'a', wait: 500, tag: 'VR1', action: 'set', value: 20, hold: 0 }, { id: 'b', wait: 500, tag: 'SS1', action: 'on', hold: 0 }], duration: 12000 };
    const r = runScenario(swapped, new CircuitModel(swapped));
    const hz = pts(r, 'hz:INV1');
    expect(Math.max(...hz.map(([, v]) => v as number))).toBeCloseTo(48, 6);
    // 볼륨 와이퍼가 2 에 안 물리면 기본 주파수 (60 Hz)
    const cut: Circuit = { ...c, wires: c.wires.filter((w) => !(w.a[0] === 34 && w.a[1] === 24) && !(w.b[0] === 34 && w.b[1] === 24)) };
    const rc = runScenario(cut, new CircuitModel(cut));
    expect(Math.max(...pts(rc, 'hz:INV1').map(([, v]) => v as number))).toBe(60);
    expect(verifyWiring(cut, new CircuitModel(cut)).some((i) => i.msg.includes('와이퍼'))).toBe(true);
  });

  it('조작 순서의 [볼륨 →] 은 저장해도 남고, 차트에 볼륨 (%) 아날로그 줄', () => {
    const back = sanitizeCircuit(JSON.parse(JSON.stringify(c)))!;
    expect(back.ops.filter((o) => o.action === 'set').map((o) => o.value)).toEqual([100, 20]);
    expect(back.parts.find((p) => p.tag === 'VR1')!.pct).toBe(50);
    const p = applyCircuit({ ...createProject(), circuit: c });
    const row = p.signals.find((s) => s.address === 'VR1.%')!;
    expect([row.kind, row.analogMax, row.unit]).toEqual(['analog', 100, '%']);
  });
});

describe('소프트 스타터', () => {
  const c = ex('soft-start');
  const res = runScenario(c, new CircuitModel(c));

  it('기동 버튼에 전동기가 바로 돌기 시작하고, 기동 시간 6초 뒤 기동 완료 (13-14) · 정지에 함께 꺼짐', () => {
    expect(changes(res, 'mot:M1')).toEqual([
      [0, '0'],
      [1 * S, 'FWD'],
      [12 * S, '0'],
    ]);
    expect(changes(res, 'tq:SST1')).toEqual([
      [0, 0],
      [7 * S, 1],
      [12 * S, 0],
    ]);
    expect(changes(res, 'load:GL1')).toEqual(changes(res, 'tq:SST1'));
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('타임차트: 운전 신호 · 출력 전압 (40 → 100 %, 6초) · 기동 완료', () => {
    const p = applyCircuit({ ...createProject(), circuit: c });
    const v = p.signals.find((s) => s.address === 'SST1.V')!;
    expect(v.kind).toBe('analog');
    expect(v.points.map((q) => [Math.round(q.t), q.v])).toEqual([
      [0, 0],
      [1000, 40],
      [7000, 100],
      [12000, 0],
    ]);
    expect(p.signals.some((s) => s.address === 'SST1.TOR')).toBe(true);
  });
});

describe('직류 전동기 정 · 역 (릴레이로 극성)', () => {
  const c = ex('dc-motor-rev');
  const res = runScenario(c, new CircuitModel(c));

  it('정회전 1초, 역 버튼은 인터록으로 무시, 5초 정지, 6초 역회전, 9초 정지. [검사] (다이오드 방향 포함) 가 깨끗하다', () => {
    expect(changes(res, 'mot:M1')).toEqual([
      [0, '0'],
      [1 * S, 'FWD'],
      [5 * S, '0'],
      [6 * S, 'REV'],
      [9 * S, '0'],
    ]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('교류에 물리면 돌지 않고 [검사] 가 정격 (DC 24V) 오류', () => {
    const parts: Part[] = [
      { id: 'L', type: 'src', x: 0, y: 0, rot: 0, tag: '', pole: 'L' },
      { id: 'N', type: 'src', x: 0, y: 10, rot: 0, tag: '', pole: 'N' },
      { id: 'M', type: 'r_dcmotor', x: 6, y: 8, rot: 0, tag: 'M1' },
    ];
    const wires: Wire[] = [
      { id: 'w1', a: [0, 0], b: [5, 0] },
      { id: 'w2', a: [5, 0], b: [5, 5] },
      { id: 'w3', a: [0, 10], b: [7, 10] },
      { id: 'w4', a: [7, 10], b: [7, 5] },
    ];
    const ac: Circuit = { parts, wires, ops: [], system: '1p2w' };
    const r = runScenario(ac, new CircuitModel(ac));
    expect(changes(r, 'mot:M1')).toEqual([[0, '0']]);
    expect(verifyWiring(ac, new CircuitModel(ac)).some((i) => i.msg.includes('DC 24V'))).toBe(true);
  });

  it('회로도의 직류 전동기 기호는 [실물 배선도 만들기] 에서 실물 직류 전동기가 되고 같이 돈다', () => {
    const parts: Part[] = [
      { id: 'P', type: 'src', x: 0, y: 0, rot: 0, tag: '', pole: '+24V' },
      { id: 'S1', type: 'sw_no', x: 0, y: 5, rot: 0, tag: 'S1' },
      { id: 'M1', type: 'motor', x: 0, y: 11, rot: 0, tag: 'M1' },
      { id: 'Z', type: 'src', x: 0, y: 17, rot: 0, tag: '', pole: '0V' },
    ];
    const wires: Wire[] = [
      { id: 'a', a: [0, 0], b: [0, 3] },
      { id: 'b', a: [0, 7], b: [0, 9] },
      { id: 'c', a: [0, 13], b: [0, 17] },
    ];
    const ops: OpStep[] = [{ id: 'o', wait: 500, tag: 'S1', action: 'on', hold: 0 }];
    const sym: Circuit = { parts, wires, ops };
    const w = toWiring(sym);
    expect(w.circuit.parts.filter((p) => p.type === 'r_dcmotor').map((p) => p.tag)).toEqual(['M1']);
    expect(changes(runScenario(w.circuit), 'mot:M1')).toEqual(changes(runScenario(sym), 'mot:M1'));
  });
});
