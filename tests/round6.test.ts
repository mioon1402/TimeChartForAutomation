import { describe, expect, it } from 'vitest';
import type { Circuit, Part } from '../src/circuit/types';
import { CircuitModel, CircuitSim, runScenario, type ScenarioResult } from '../src/circuit/engine';
import { circuitExamples } from '../src/circuit/examples';
import { checkCircuit, partsList } from '../src/circuit/bom';
import { verifyWiring } from '../src/circuit/verify';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { applyCircuit } from '../src/circuit/chart';
import { createProject } from '../src/model/project';
import { toSchematic } from '../src/circuit/schematic';
import { darkWindow } from '../src/circuit/parts';

const H = 3600000;
const S = 1000;
const changes = (res: ScenarioResult, key: string) =>
  res.tracks
    .find((t) => t.key === key)!
    .points.filter((p, i, a) => i === 0 || p.v !== a[i - 1].v)
    .map((p) => [Math.round(p.t), p.v]);
const ex = (id: string) => circuitExamples().find((e) => e.id === id)!.build();
const withPart = (c: Circuit, tag: string, f: (p: Part) => Part): Circuit => ({ ...c, parts: c.parts.map((p) => (p.tag === tag ? f(p) : p)) });

describe('자동점멸기 (가로등)', () => {
  const c = ex('street-photo');
  const res = runScenario(c, new CircuitModel(c));

  it('12시에 시작해 하루: 14:00 가림 10분, 18:30 ~ 06:30 전야등, 18:30 ~ 24:00 반야등 (격등)', () => {
    expect(res.end).toBe(24 * H);
    expect(changes(res, 'lx:PC1')).toEqual([
      [0, 0],
      [2 * H, 1],
      [2 * H + 10 * 60 * S, 0],
      [6.5 * H, 1],
      [18.5 * H, 0],
    ]);
    expect(changes(res, 'load:EL1')).toEqual(changes(res, 'lx:PC1'));
    expect(changes(res, 'load:EL3')).toEqual([
      [0, 0],
      [6.5 * H, 1],
      [12 * H, 0],
    ]);
    expect(res.warnings).toEqual([]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(verifyWiring(c, new CircuitModel(c))).toEqual([]);
  });

  it('전원이 끊기면 어두워도 끔, 어두운 시간을 바꾸면 그 시각에', () => {
    const x: Circuit = { ...withPart(c, 'PC1', (p) => ({ ...p, sched: [[20 * H, 5 * H]] })), ops: [{ id: 'a', wait: 9 * H, tag: 'MCB1', action: 'off', hold: 0 }, { id: 'b', wait: 1 * H, tag: 'MCB1', action: 'on', hold: 0 }] };
    const r = runScenario(x, new CircuitModel(x));
    expect(changes(r, 'lx:PC1')).toEqual([
      [0, 0],
      [8 * H, 1],
      [9 * H, 0],
      [10 * H, 1],
      [17 * H, 0],
    ]);
  });

  it('차트 · 부품 리스트 · 저장 · 회로도 안내', () => {
    const p = applyCircuit({ ...createProject(), circuit: c });
    expect(p.signals.some((s) => s.address === 'PC1.DK')).toBe(true);
    expect(p.signals.some((s) => s.address === 'PC1.OUT')).toBe(true);
    expect(p.settings.timeUnit).toBe('h');
    expect(partsList(c).find((r) => r.tag === 'PC1')!.spec).toContain('18:30~06:30');
    expect(darkWindow(sanitizeCircuit(JSON.parse(JSON.stringify(withPart(c, 'PC1', (q) => ({ ...q, sched: [[19 * H, 6 * H]] })))))!.parts.find((q) => q.tag === 'PC1')!)).toEqual([19 * H, 6 * H]);
    expect(toSchematic(c).notes.join()).toContain('자동점멸기');
  });
});

describe('인체감지 센서 (현관 센서등)', () => {
  const c = ex('pir-light');
  const res = runScenario(c, new CircuitModel(c));

  it('감지하면 켜고 마지막 감지 뒤 30초에 끔 (다시 감지하면 처음부터), 벽 스위치로도', () => {
    expect(changes(res, 'lx:PIR1')).toEqual([
      [0, 0],
      [5 * S, 1],
      [53 * S, 0],
    ]);
    expect(changes(res, 'load:EL1')).toEqual([
      [0, 0],
      [5 * S, 1],
      [53 * S, 0],
      [60 * S, 1],
      [70 * S, 0],
    ]);
    expect(res.warnings).toEqual([]);
    expect(checkCircuit(c).map((i) => i.msg)).toEqual([]);
    expect(verifyWiring(c, new CircuitModel(c))).toEqual([]);
  });

  it('어두울 때만이면 낮에는 감지해도 꺼져 있고, 끄면 낮에도 켜짐', () => {
    const day = { ...c, clock: 12 * H };
    expect(changes(runScenario(day, new CircuitModel(day)), 'lx:PIR1')).toEqual([[0, 0]]);
    const always = withPart(day, 'PIR1', (p) => ({ ...p, dark: undefined }));
    expect(changes(runScenario(always, new CircuitModel(always)), 'lx:PIR1')).toEqual([
      [0, 0],
      [5 * S, 1],
      [53 * S, 0],
    ]);
  });

  it('사람이 있는 동안 어두워지면 그때 켜짐', () => {
    const dusk: Circuit = { ...c, clock: 18.5 * H - 10 * S, ops: [{ id: 'a', wait: 5 * S, tag: 'PIR1', action: 'press', hold: 20 * S }] };
    expect(changes(runScenario(dusk, new CircuitModel(dusk)), 'lx:PIR1')).toEqual([
      [0, 0],
      [10 * S, 1],
      [55 * S, 0],
    ]);
  });

  it('전원 L · N 이 없으면 동작하지 않고 [검사] 가 알림', () => {
    const m = new CircuitModel(c);
    const sim = new CircuitSim(m);
    sim.applyAll([{ tag: 'MCB1', on: false }]);
    sim.applyAll([{ tag: 'PIR1', on: true }]);
    expect(sim.lux.get('PIR1')!.out).toBe(false);
    const cut: Circuit = { ...c, wires: [] };
    expect(checkCircuit(cut).some((i) => i.msg.includes('PIR1: 전원 L · N'))).toBe(true);
  });

  it('차트 · 부품 리스트 · 저장', () => {
    const p = applyCircuit({ ...createProject(), circuit: c });
    expect(p.signals.find((s) => s.address === 'PIR1.OUT')!.kind).toBe('bit');
    expect(partsList(c).find((r) => r.tag === 'PIR1')!.spec).toContain('어두울 때만');
    const back = sanitizeCircuit(JSON.parse(JSON.stringify(c)))!.parts.find((q) => q.tag === 'PIR1')!;
    expect([back.dark, back.preset]).toEqual([true, 30000]);
  });
});
