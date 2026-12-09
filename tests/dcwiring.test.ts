import { describe, expect, it } from 'vitest';
import { CircuitModel, CircuitSim, runScenario, type ScenarioResult } from '../src/circuit/engine';
import { circuitExamples } from '../src/circuit/examples';
import { applyCircuit } from '../src/circuit/chart';
import { checkCircuit, partsList } from '../src/circuit/bom';
import { partBox, pinPositions } from '../src/circuit/parts';
import { PowerModel } from '../src/circuit/power';
import { toWiring } from '../src/circuit/realize';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { toSchematic } from '../src/circuit/schematic';
import { verifyWiring } from '../src/circuit/verify';
import { createProject } from '../src/model/project';

function edges(res: ScenarioResult, key: string): { t: number; v: number | string }[] {
  const tr = res.tracks.find((t) => t.key === key);
  if (!tr) throw new Error(`no track ${key}`);
  const out: { t: number; v: number | string }[] = [];
  let last: number | string | null = null;
  for (const p of tr.points) {
    if (p.v !== last) out.push({ t: p.t, v: p.v });
    last = p.v;
  }
  return out;
}

const times = (res: ScenarioResult, key: string) => edges(res, key).map((e) => e.t);

describe('직류 24V 배선 종합 예제 (SMPS · 분배 바 · 퓨즈 · PLC · 센서 · 릴레이 · 다이오드 · HMI)', () => {
  const ex = circuitExamples().find((e) => e.id === 'dc-plc-wiring')!;
  const c = ex.build();
  const plc = ex.plc!();
  const model = new CircuitModel(c, plc);
  const res = runScenario(c, model);

  it('배선 검사 · 회로 검사 · 자동 라우팅 · 래더 변환이 깨끗하고 부품이 겹치지 않는다', () => {
    expect(ex.group).toBe('panel');
    expect(verifyWiring(c, model)).toEqual([]);
    expect(checkCircuit(c, model)).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(plc.dialect).toBe('mitsubishi');
    expect(plc.view).toBe('ladder');
    expect(plc.ladder?.rungs.length).toBeGreaterThan(0);
    expect(plc.ladder?.rungs.some((r) => r.raw)).toBe(false);
    // 자동 라우팅 실패(대각선 대체선) 없음
    expect(c.wires.filter((w) => w.a[0] !== w.b[0] && w.a[1] !== w.b[1])).toEqual([]);
    // 기기끼리 겹치지 않음
    const real = c.parts.filter((p) => p.type !== 'text');
    for (let i = 0; i < real.length; i++) {
      const a = partBox(real[i]);
      for (let j = i + 1; j < real.length; j++) {
        const b = partBox(real[j]);
        const overlap = a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
        expect(overlap, `${real[i].tag || real[i].type} overlaps ${real[j].tag || real[j].type}`).toBe(false);
      }
    }
  });

  it('기동 → PNP 센서 제품 감지(솔밸브 배출) → LS1 완료(컨베이어 재개) → HMI 재기동 → PB0(b접점) 정지', () => {
    expect(edges(res, 'mot:M1')).toEqual([
      { t: 0, v: '0' },
      { t: 1010, v: 'FWD' },
      { t: 2510, v: '0' },
      { t: 3510, v: 'FWD' },
      { t: 5000, v: '0' },
      { t: 9010, v: 'FWD' },
      { t: 10510, v: '0' },
    ]);
    // PX1 이 3100 ms 에 떨어져도 M1 자기유지로 SOL1 이 3510 ms (LS1 완료) 까지 유지된다
    expect(edges(res, 'load:SOL1')).toEqual([
      { t: 0, v: 0 },
      { t: 2510, v: 1 },
      { t: 3510, v: 0 },
    ]);
    expect(times(res, 'coil:RY2')).toEqual([0, 2510, 3510]);
    expect(times(res, 'load:GL1')).toEqual([0, 1010, 5010, 9010, 10510]);
  });

  it('비상정지 EMS: b접점(11-12)이 COM0·RY1·M1 을 즉시(5000 ms) 하드웨어 차단하고, COM1 의 경보등·부저는 유지된다', () => {
    // 하드웨어 차단: PLC 스캔(5010 ms)을 기다리지 않고 5000 ms 에 바로 떨어짐
    expect(times(res, 'coil:RY1')).toContain(5000);
    expect(times(res, 'mot:M1')).toContain(5000);
    // COM1 (F4) 은 살아 있어 5010 ms 에 경보등 RL1 · 부저 BZ1 이 켜짐
    expect(edges(res, 'load:RL1')).toEqual([
      { t: 0, v: 0 },
      { t: 5010, v: 1 },
      { t: 8010, v: 0 },
    ]);
    // 6000 ms 비상정지 중 리셋 → 부저만 먼저 정지, 7000 ms EMS 해제해도 재기동 안 함, 8000 ms 리셋으로 경보등 소등
    expect(edges(res, 'load:BZ1')).toEqual([
      { t: 0, v: 0 },
      { t: 5010, v: 1 },
      { t: 6010, v: 0 },
    ]);
    expect(times(res, 'mot:M1').filter((t) => t > 5000 && t < 9000)).toEqual([]);
  });

  it('전압계 V1 이 DC 24 V 를 읽고, CB1 을 내리면 DC 24 V 와 PLC · HMI 전원이 꺼진다', () => {
    const sim = new CircuitSim(model);
    const pm = new PowerModel(c, model);
    const vm = c.parts.find((p) => p.tag === 'V1')!;
    const plcPart = c.parts.find((p) => p.tag === 'PLC')!;
    const hmiPart = c.parts.find((p) => p.tag === 'HMI1')!;
    const [va, vb] = pinPositions(vm);

    const on = pm.solve(sim);
    expect(on.shorted).toBe(false);
    expect(on.voltBetween(va, vb)).toBeCloseTo(24, 5);
    expect(sim.plcRunning(plcPart.id)).toBe(true);
    expect(sim.energized.has(hmiPart.id)).toBe(true);

    // AC 입력 차단기 CB1 OFF → SMPS 출력 소실 → V1 = 0, PLC · HMI 정지
    sim.setAct('CB1', false);
    sim.advanceTo(50);
    const off = pm.solve(sim);
    expect(off.voltBetween(va, vb) ?? 0).toBe(0);
    expect(sim.plcRunning(plcPart.id)).toBe(false);
    expect(sim.energized.has(hmiPart.id)).toBe(false);
  });

  it('DC 분배 바 (+24V · 0V) · 접지 바 (PE) · 환류 다이오드가 BOM 과 저장 복원에 유지되고 타임차트가 생성된다', () => {
    const rows = partsList(c);
    expect(rows.find((r) => r.tag === 'PB24')).toMatchObject({ kind: '직류 분배 바 (+24V)', spec: '5P' });
    expect(rows.find((r) => r.tag === 'NB0')).toMatchObject({ kind: '직류 공통 바 (0V)', spec: '13P' });
    expect(rows.find((r) => r.tag === 'PEB')).toMatchObject({ kind: '접지 바 (PE)', spec: '4P' });
    expect(rows.filter((r) => r.tag.startsWith('D')).map((r) => r.tag)).toEqual(['D1', 'D2', 'D3']);

    const back = sanitizeCircuit(JSON.parse(JSON.stringify(c)))!;
    expect(back.parts.find((p) => p.tag === 'PB24')?.pole).toBe('+24V');
    expect(back.parts.find((p) => p.tag === 'NB0')?.pole).toBe('0V');
    expect(back.parts.find((p) => p.tag === 'PEB')?.pole).toBe('PE');

    const proj = applyCircuit({ ...createProject(), circuit: c, plc });
    expect(proj.signals.find((s) => s.address === 'Y0')?.name).toBe('RY1 컨베이어');
    expect(proj.signals.find((s) => s.address === 'Y11')?.name).toBe('RL1 비상정지 경보등');
    expect(proj.signals.filter((s) => s.group === 'HMI 조작').map((s) => s.name)).toEqual(['HMI 경보 리셋', 'HMI 기동']);
  });
});

describe('벨트 끝단 센서 자동 정지 예제 (DC 24V 광전 · AC 2선식 · 시퀀스 회로도)', () => {
  const ids = ['belt-dc-sensor', 'belt-ac-sensor', 'belt-sensor-stop'] as const;

  for (const id of ids) {
    it(`${id}: 끝단 감지 즉시 정지 · 감지 중 기동 인터록 · 해제 후 자동 재기동 금지 · 배선 검사 깨끗함`, () => {
      const ex = circuitExamples().find((e) => e.id === id)!;
      const c = ex.build();
      const model = new CircuitModel(c);
      const res = runScenario(c, model);

      expect(verifyWiring(c, model)).toEqual([]);
      expect(checkCircuit(c, model)).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(c.wires.filter((w) => w.a[0] !== w.b[0] && w.a[1] !== w.b[1])).toEqual([]);

      const real = c.parts.filter((p) => p.type !== 'text');
      for (let i = 0; i < real.length; i++) {
        const a = partBox(real[i]);
        for (let j = i + 1; j < real.length; j++) {
          const b = partBox(real[j]);
          expect(a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]).toBe(false);
        }
      }

      // 1 s 기동 → 3 s 끝단 센서 감지 정지 (4.2 s 기동 무시 · 5.2 s 물건 치워도 정지 유지) → 6.2 s 재기동 → 7.7 s 비상정지 → 9.7 s 재기동 → 11.2 s 정지
      expect(edges(res, 'mot:M1')).toEqual([
        { t: 0, v: '0' },
        { t: 1000, v: 'FWD' },
        { t: 3000, v: '0' },
        { t: 6200, v: 'FWD' },
        { t: 7700, v: '0' },
        { t: 9700, v: 'FWD' },
        { t: 11200, v: '0' },
      ]);
      expect(edges(res, 'load:GL1')).toEqual([
        { t: 0, v: 0 },
        { t: 1000, v: 1 },
        { t: 3000, v: 0 },
        { t: 6200, v: 1 },
        { t: 7700, v: 0 },
        { t: 9700, v: 1 },
        { t: 11200, v: 0 },
      ]);
      expect(edges(res, 'load:YL1')).toEqual([
        { t: 0, v: 0 },
        { t: 3000, v: 1 },
        { t: 5200, v: 0 },
      ]);
      expect(times(res, 'coil:X1')).toEqual([0, 3000, 5200]);
    });
  }

  it('시퀀스 회로도 (belt-sensor-stop) → 실물 배선 변환 시 SMPS 2차 릴레이 X1 이 DC 24V 정격으로 변환되고, AC 센서형은 회로도로 바로 변환된다', () => {
    const seq = circuitExamples().find((e) => e.id === 'belt-sensor-stop')!.build();
    const wired = toWiring(seq);
    expect(wired.failed).toBe(0);
    expect(wired.circuit.parts.find((p) => p.tag === 'X1')?.spec).toBe('DC 24V');
    expect(verifyWiring(wired.circuit, new CircuitModel(wired.circuit))).toEqual([]);

    const ac = circuitExamples().find((e) => e.id === 'belt-ac-sensor')!.build();
    expect(toSchematic(ac).notes).toEqual([]);
  });

  for (const [id, expectNpn] of [
    ['belt-1p-npn', true],
    ['belt-1p-pnp', false],
  ] as const) {
    it(`${id}: 단상 AC 220V 벨트 · ${expectNpn ? 'NPN' : 'PNP'} 미러 센서 — 평상시 가동 · 감지 즉시 정지 · 제거 시 바로 재가동`, () => {
      const ex = circuitExamples().find((e) => e.id === id)!;
      const c = ex.build();
      const model = new CircuitModel(c);
      const res = runScenario(c, model);

      expect(c.system).toBe('1p2w');
      expect(verifyWiring(c, model)).toEqual([]);
      expect(checkCircuit(c, model)).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(c.wires.filter((w) => w.a[0] !== w.b[0] && w.a[1] !== w.b[1])).toEqual([]);

      // 좌측 DC 24V / 우측 AC 220V 패널 분리 확인
      const panels = c.parts.filter((p) => p.type === 'r_panel');
      expect(panels.map((p) => p.tag)).toEqual(['DC24', 'AC220']);
      expect(c.parts.find((p) => p.tag === 'PH1')?.npn ?? false).toBe(expectNpn);

      const real = c.parts.filter((p) => p.type !== 'text' && p.type !== 'r_panel');
      for (let i = 0; i < real.length; i++) {
        const a = partBox(real[i]);
        for (let j = i + 1; j < real.length; j++) {
          const b = partBox(real[j]);
          expect(a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]).toBe(false);
        }
      }

      // 0.5 s 가동 → 2 s 감지 정지 → 4 s 제거 바로 재가동 → 5.5 s 재감지 정지 → 7 s 제거 바로 재가동 → 8.5 s 비상정지
      expect(edges(res, 'mot:M1')).toEqual([
        { t: 0, v: '0' },
        { t: 500, v: 'FWD' },
        { t: 2000, v: '0' },
        { t: 4000, v: 'FWD' },
        { t: 5500, v: '0' },
        { t: 7000, v: 'FWD' },
        { t: 8500, v: '0' },
      ]);
      expect(edges(res, 'load:YL1')).toEqual([
        { t: 0, v: 0 },
        { t: 2000, v: 1 },
        { t: 4000, v: 0 },
        { t: 5500, v: 1 },
        { t: 7000, v: 0 },
      ]);
      expect(times(res, 'coil:X1')).toEqual([0, 2000, 4000, 5500, 7000]);
    });
  }
});

