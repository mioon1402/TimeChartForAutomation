import { describe, expect, it } from 'vitest';
import { sanitizeCircuit } from '../src/circuit/sanitize';
import { wiringList } from '../src/circuit/wiring';
import { analyzePower, breakerAmps, trImpedance } from '../src/circuit/power';
import { CircuitModel, CircuitSim } from '../src/circuit/engine';
import { circuitSig } from '../src/circuit/chart';
import { ratedVoltage } from '../src/circuit/verify';
import { supplyProblems } from '../src/circuit/supply';
import { checkCircuit } from '../src/circuit/bom';
import { pinPositions, RPLC } from '../src/circuit/parts';
import { emptyCircuit, type Circuit, type Part } from '../src/circuit/types';
import { constValue, isConstant, isSpecialDevice, isTimerDevice } from '../src/plc/devices';
import { resolveAliases } from '../src/plc/alias';
import { parseIl } from '../src/plc/il';
import { parseStl } from '../src/plc/stl';
import { tokenizeMnemonic } from '../src/plc/text';
import { isLsMnemonic } from '../src/plc/lsStream';
import { parseProgram } from '../src/plc/program';
import { runSimulation, type SimResult } from '../src/plc/simulator';
import { defaultSimSettings } from '../src/plc/types';
import { parseDeviceComments } from '../src/plc/comments';
import { deleteRow, ilToLadder, type Ladder } from '../src/plc/ladder';
import { importCsvLog } from '../src/io/csv';
import { importWaveDrom, exportWaveDrom } from '../src/io/wavedrom';
import { parseLooseJson } from '../src/io/json5';
import { parseDsl } from '../src/io/dsl';
import { createProject, createSignal, migrateProject } from '../src/model/project';
import { migrateDocument } from '../src/model/book';
import { clockPoints, scaleTime, shiftWave, valueAt } from '../src/model/wave';
import { formatClock, niceStep, parseTime } from '../src/model/format';
import { buildProject, sanitizeSequence } from '../src/model/sequence';
import { duplicateAction, moveItem } from '../src/model/seqEdit';
import { cycleSummary, measureDelays } from '../src/model/analysis';
import { useStore } from '../src/store/store';
import { gradeChart } from '../src/learn/grade';

function part(type: Part['type'], x: number, y: number, extra: Partial<Part> = {}): Part {
  return { id: extra.id ?? `${type}_${x}_${y}`, type, x, y, rot: 0, tag: '', ...extra };
}

function traceOf(res: SimResult, dev: string) {
  return res.traces.find((t) => t.device === dev)!.points;
}

describe('Circuit engine & analysis bug fixes', () => {
  it('rejects prototype keys and deduplicates wire/op IDs in sanitizeCircuit', () => {
    const c = sanitizeCircuit({
      parts: [
        { id: 'p1', type: 'toString', x: 0, y: 0 },
        { id: 'p2', type: 'constructor', x: 1, y: 1 },
        { id: 'p3', type: 'coil', x: 2, y: 2, tag: 'X1', watt: Number.POSITIVE_INFINITY, delay: 999999999 },
      ],
      wires: [
        { id: 'w1', a: [0, 0], b: [2, 0] },
        { id: 'w1', a: [2, 0], b: [4, 0] },
      ],
      ops: [
        { id: 'op1', wait: 100, tag: 'PB1', action: 'press', hold: 200 },
        { id: 'op1', wait: 100, tag: 'PB2', action: 'press', hold: 200 },
      ],
      duration: Number.NaN,
      vll: 0,
    });
    expect(c).toBeDefined();
    expect(c!.parts).toHaveLength(1);
    expect(c!.parts[0].type).toBe('coil');
    expect(c!.parts[0].watt).toBeUndefined();
    expect(c!.wires).toHaveLength(2);
    expect(c!.wires[0].id).not.toBe(c!.wires[1].id);
    expect(c!.ops).toHaveLength(2);
    expect(c!.ops[0].id).not.toBe(c!.ops[1].id);
    expect(c!.vll).toBeUndefined();
  });

  it('splits diagonal wires at interior junctions in wiringList', () => {
    const tb1 = part('r_tb', 0, 0, { id: 'tb1', tag: 'TB1', n: 1 });
    const tb2 = part('r_tb', 4, 4, { id: 'tb2', tag: 'TB2', n: 1 });
    const tb3 = part('r_tb', 2, 2, { id: 'tb3', tag: 'TB3', n: 1 });
    const c: Circuit = {
      ...emptyCircuit(),
      parts: [tb1, tb2, tb3],
      wires: [{ id: 'w1', a: pinPositions(tb1)[0], b: pinPositions(tb2)[0] }],
    };
    const rows = wiringList(c, new CircuitModel(c));
    expect(rows.length).toBeGreaterThanOrEqual(2);
  });

  it('guards zero transformer/breaker parameters against NaN/Infinity', () => {
    expect(breakerAmps(part('r_mcb3', 0, 0, { spec: '0A' }))).toBeNull();
    const tr = part('r_tr3', 0, 0, { kva: 0, z: 0, xr: 0 });
    const util = part('r_kepco', 0, -4, { kv: 0, ka: 0, xr: 0 });
    const imp = trImpedance(tr, 380, util);
    expect(Number.isFinite(imp.tr[0])).toBe(true);
    expect(Number.isFinite(imp.tr[1])).toBe(true);
    expect(Number.isFinite(imp.utility[0])).toBe(true);
    expect(Number.isFinite(imp.utility[1])).toBe(true);
  });

  it('computes finite 3-phase power for r_motor6 and flags 1-phase supply mismatch', () => {
    const c: Circuit = {
      ...emptyCircuit(),
      system: '1p2w',
      parts: [part('r_motor6', 4, 4, { id: 'm1', tag: 'M1', watt: 3700 })],
    };
    expect(supplyProblems(c).some((p) => p.partIds.includes('m1'))).toBe(true);

    // 3-phase delta-connected r_motor6: U1-W2 on L1, V1-U2 on L2, W1-V2 on L3
    const src = part('src3', 10, 0, { id: 's1', tag: 'SRC' });
    const mot = part('r_motor6', 10, 12, { id: 'm1', tag: 'M1', watt: 3700 });
    const sp = pinPositions(src);
    const mp = pinPositions(mot);
    const c3: Circuit = {
      ...emptyCircuit(),
      system: '3p4w',
      parts: [src, mot],
      wires: [
        { id: 'w1', a: sp[0], b: mp[0] },
        { id: 'w2', a: sp[1], b: mp[1] },
        { id: 'w3', a: sp[2], b: mp[2] },
        { id: 'w4', a: mp[0], b: mp[3] },
        { id: 'w5', a: mp[1], b: mp[4] },
        { id: 'w6', a: mp[2], b: mp[5] },
      ],
    };
    const pa = analyzePower(c3);
    const ld = pa.loads.find((l) => l.partId === 'm1');
    expect(ld).toBeDefined();
    expect(ld!.on).toBe(true);
    expect(Number.isFinite(ld!.i)).toBe(true);
    expect(ld!.i).toBeGreaterThan(5);
    expect(ld!.i).toBeLessThan(15);
  });

  it('enforces exact DC polarity (+24V/0V) on r_plc', () => {
    const plc = part('r_plc', 30, 10, { id: 'plc1', tag: 'PLC1' });
    const pp = pinPositions(plc);
    const plusPin = pp[RPLC.plus];
    const minusPin = pp[RPLC.minus];
    const reversed: Circuit = {
      ...emptyCircuit(),
      parts: [
        part('r_term', 0, 0, { id: 'p24', pole: '+24V' }),
        part('r_term', 2, 0, { id: 'p0', pole: '0V' }),
        plc,
      ],
      wires: [
        { id: 'w1', a: [0, 0], b: minusPin },
        { id: 'w2', a: [2, 0], b: plusPin },
      ],
    };
    const simRev = new CircuitSim(new CircuitModel(reversed));
    expect(simRev.energized.has('plc1')).toBe(false);

    const correct: Circuit = {
      ...reversed,
      wires: [
        { id: 'w1', a: [0, 0], b: plusPin },
        { id: 'w2', a: [2, 0], b: minusPin },
      ],
    };
    const simOk = new CircuitSim(new CircuitModel(correct));
    expect(simOk.energized.has('plc1')).toBe(true);
  });

  it('includes vll in circuitSig, avoids 10VA false voltage match, and checks r_tk4 alarm <= sv', () => {
    const a = { ...emptyCircuit(), vll: 380 };
    const b = { ...emptyCircuit(), vll: 440 };
    expect(circuitSig(a)).not.toBe(circuitSig(b));
    expect(ratedVoltage(part('coil', 0, 0, { spec: '10VA' }))).toBeNull();
    expect(ratedVoltage(part('coil', 0, 0, { spec: '24VDC' }))?.lo).toBe(24);
    expect(ratedVoltage(part('coil', 0, 0, { spec: '220VAC' }))?.lo).toBe(220);
    const tk4Circuit: Circuit = {
      ...emptyCircuit(),
      parts: [part('r_tk4', 0, 0, { id: 'tc1', tag: 'TC1', sv: 100, alarm: 80 })],
    };
    expect(checkCircuit(tk4Circuit).some((i) => i.partIds.includes('tc1'))).toBe(true);
  });
});

describe('PLC engine bug fixes', () => {
  it('validates constants, radix digits, retentive timers, and dialect-aware special devices', () => {
    expect(constValue('+15')?.value).toBe(15);
    expect(constValue('E2.5')?.value).toBe(2.5);
    expect(constValue('16#ZZ')).toBeNull();
    expect(constValue('2#102')).toBeNull();
    expect(constValue('8#89')).toBeNull();
    expect(isConstant('16#ZZ')).toBe(false);
    expect(isConstant('16#FF')).toBe(true);
    expect(isTimerDevice('ST0', 'mitsubishi')).toBe(true);
    expect(isSpecialDevice('SM400', 'mitsubishi')).toBe(true);
    expect(isSpecialDevice('SM400', 'siemens')).toBe(false);
    expect(isSpecialDevice('F00099', 'ls')).toBe(true);
    expect(isSpecialDevice('F00099', 'mitsubishi')).toBe(false);
  });

  it('does not misclassify clock relays as alwaysOn and tolerates cyclic aliases', () => {
    const p1 = parseIl('LD X0\nAND SM412\nOUT M10\nLD X0\nAND SM400\nOUT M11', 'mitsubishi');
    const a1 = resolveAliases(p1.instrs, 'mitsubishi');
    expect(a1.has('M10')).toBe(false);
    expect(a1.get('M11')?.source).toBe('X0');
    const p2 = parseIl('LD M1\nOUT M2\nLD M2\nOUT M1', 'mitsubishi');
    expect(() => resolveAliases(p2.instrs, 'mitsubishi')).not.toThrow();
  });

  it('maps LS arithmetic ops, strips pointer labels before split compares, and rejects missing operands', () => {
    const lsCsv = parseIl('"Step","Instruction","Device"\n"0","LOAD","M0"\n"1","+","D0 10 D1"\n"2","JMP",""', 'ls');
    expect(lsCsv.instrs[1].op).toBe('ADD');
    expect(lsCsv.messages.some((m) => m.severity === 'error')).toBe(true);
    const mitsu = parseIl('P0 LD = D0 K10\nOUT Y0\nADD D0', 'mitsubishi');
    expect(mitsu.instrs[0].op).toBe('LD');
    expect(mitsu.instrs[0].cmp).toBe('=');
    expect(mitsu.instrs[0].args).toEqual(['D0', 'K10']);
    expect(mitsu.messages.some((m) => m.severity === 'error')).toBe(true);
  });

  it('strips comments left-to-right in STL and mnemonic tokenizers and guards prototype keys in lsStream', () => {
    const stl = parseStl('A I0.0 // comment (* not block\n= Q0.0 (* a *) (* b *)');
    expect(stl.messages.filter((m) => m.severity === 'error')).toHaveLength(0);
    expect(stl.instrs).toHaveLength(2);
    const stl2 = parseStl('A I0.0 (*) still comment *)\n= Q0.0');
    expect(stl2.instrs).toHaveLength(2);
    const toks = tokenizeMnemonic('LD X0 // comment (* open\nOUT Y0');
    expect(toks).toHaveLength(2);
    expect(isLsMnemonic('toString')).toBe(false);
    expect(isLsMnemonic('LOAD')).toBe(true);
  });

  it('fixes TMR preset=0 false latch, LS zero-padded ZRST/FMOV, BSET/BRST, and LS N devices', () => {
    // TMR with K0 while X0 is OFF must NOT turn T0 ON
    const tmrProg = parseProgram('LD X0\nOUT T0 K0\nLD T0\nOUT Y0', 'mitsubishi');
    const tmrRes = runSimulation(tmrProg, { ...defaultSimSettings(), duration: 200, scanTime: 20, watch: ['T0', 'Y0'] });
    expect(traceOf(tmrRes, 'Y0').every((p) => p.v === 0)).toBe(true);

    // LS zero-padded ZRST and N word device recognition
    const lsProg = parseProgram('LOAD F00099\nMOV 7 N0\nSET M00001\nSET M00002\nLOAD P00000\nZRST M00001 M00002', 'ls');
    expect(lsProg.devices.some((d) => d.name === 'N0')).toBe(true);
    const lsRes = runSimulation(lsProg, {
      ...defaultSimSettings(),
      duration: 200,
      scanTime: 20,
      watch: ['M00001', 'M00002', 'N0'],
      stimuli: [{ device: 'P00000', mode: 'pulse', pulses: [{ start: 100, end: 160 }] }],
    });
    expect(valueAt(traceOf(lsRes, 'M00001'), 60)).toBe(1);
    expect(valueAt(traceOf(lsRes, 'M00001'), 140)).toBe(0);
    expect(valueAt(traceOf(lsRes, 'M00002'), 140)).toBe(0);
    expect(valueAt(traceOf(lsRes, 'N0'), 60, 'bus')).toBe('7');

    // BSET / BRST
    const bitProg = parseProgram('LD SM400\nBSET D0 K2\nLD X0\nBRST D0 K2', 'mitsubishi');
    const bitRes = runSimulation(bitProg, {
      ...defaultSimSettings(),
      duration: 200,
      scanTime: 20,
      watch: ['D0'],
      stimuli: [{ device: 'X0', mode: 'pulse', pulses: [{ start: 100, end: 180 }] }],
    });
    expect(valueAt(traceOf(bitRes, 'D0'), 40, 'bus')).toBe('4');
    expect(valueAt(traceOf(bitRes, 'D0'), 140, 'bus')).toBe('0');
  });

  it('fixes ST negative CASE constants, %IX0.0 dot addressing, MUX/SQRT guards, and nested loop abort', () => {
    const stSrc = `
      VAR CONSTANT ERR_CODE : INT := 5; END_VAR
      VAR y : REAL; END_VAR
      CASE step OF
        -ERR_CODE: %QX0.0 := TRUE;
      END_CASE;
      %QW0 := MUX(-1, 10, 20);
      %QW2 := MUX(0, 10, 20);
      y := SQRT(-4);
    `;
    const prog = parseProgram(stSrc, 'st');
    expect(prog.messages.filter((m) => m.severity === 'error')).toHaveLength(0);
    expect(prog.devices.some((d) => d.name === '%QX0.0')).toBe(true);
    expect(prog.devices.some((d) => d.name === '%QW0')).toBe(true);
    const res = runSimulation(prog, {
      ...defaultSimSettings(),
      duration: 100,
      scanTime: 50,
      watch: ['%QX0.0', '%QW0', '%QW2', 'y'],
      stimuli: [],
    });
    expect(valueAt(traceOf(res, '%QW0'), 50, 'bus')).toBe('0');
    expect(valueAt(traceOf(res, '%QW2'), 50, 'bus')).toBe('10');
    expect(valueAt(traceOf(res, 'y'), 50, 'bus')).toBe('0');

    // Infinite loop must abort after 1 scan instead of running full scan count
    const infProg = parseProgram('WHILE TRUE DO i := i + 1; END_WHILE;', 'st');
    const infRes = runSimulation(infProg, { ...defaultSimSettings(), duration: 10000, scanTime: 10, watch: ['i'] });
    expect(infRes.scans).toBe(1);
    expect(infRes.warnings.length).toBeGreaterThan(0);
  });

  it('preserves branched MPS/MRD/MPP rungs in ilToLadder and parses comments with prose commas', () => {
    const ld = ilToLadder('LD X0\nMPS\nAND X1\nOUT Y0\nMPP\nAND X2\nOUT Y1', 'mitsubishi');
    expect(ld.ladder.rungs).toHaveLength(1);
    const ladder: Ladder = { cols: 6, rungs: [{ id: 'r1', rows: 2, cells: { '0,0': { k: 'no', dev: 'X0' } }, vl: ['0,1'], outs: {} }] };
    const shrunk = deleteRow(ladder, 0, 1);
    expect(shrunk.rungs[0].vl).toEqual([]);

    const c1 = parseDeviceComments('X0 Start button, front panel\n"Y0","SOL1"', 'mitsubishi');
    expect(c1.get('X0')).toBe('Start button, front panel');
    expect(c1.get('Y0')).toBe('SOL1');
  });
});

describe('Model, I/O, Store & Learn bug fixes', () => {
  it('hardens CSV, WaveDrom, JSON5, and DSL parsers against malformed inputs', () => {
    expect(() => importCsvLog('time,X0\n')).toThrow();
    const csv = importCsvLog('time,X0\nbad,1\n0,0\n100,1');
    expect(csv.project.signals[0].points).toEqual([{ t: 0, v: 0 }, { t: 100, v: 1 }]);
    const csvProto = importCsvLog('time,S0\n0,constructor\n100,toString');
    expect(csvProto.project.signals[0].kind).toBe('bus');

    const wd = importWaveDrom(JSON.stringify({ signal: [{ name: 123, wave: '01', data: '  A B ' }], config: { hscale: -5 } }), 100);
    expect(wd.project.signals).toHaveLength(1);
    const exp = exportWaveDrom({ ...createProject(), settings: { ...createProject().settings, duration: 1e9, grid: 1 } });
    expect(exp.source.length).toBeGreaterThan(0);

    expect(() => parseLooseJson('"\\uZZZZ"')).toThrow();
    expect(() => parseLooseJson('['.repeat(200) + ']'.repeat(200))).toThrow();

    const dsl = parseDsl('duration 0\nclock CLK period 0 duty 2\nbit Y0\n  100 = 1 ramp -50');
    expect(dsl.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('hardens migrateProject/migrateDocument, wave math, format helpers, sequence edit, and analysis', () => {
    const migrated = migrateProject({
      format: 'timechart-studio',
      version: 1,
      signals: [null, { id: 's1', name: 'A', points: [{ t: 0, v: 0 }] }, { id: 's1', name: 'B', points: [{ t: 0, v: 1 }] }],
      steps: [null, { id: 'st1', start: 0, end: 100 }, { id: 'st1', start: 100, end: 200 }],
    });
    expect(migrated.signals).toHaveLength(2);
    expect(migrated.signals[0].id).not.toBe(migrated.signals[1].id);
    expect(migrated.steps).toHaveLength(2);
    expect(migrated.steps[0].id).not.toBe(migrated.steps[1].id);

    const doc = migrateDocument({
      format: 'timechart-studio-book',
      version: 1,
      active: 1.7,
      sheets: [
        { format: 'timechart-studio', version: 1, id: '', signals: [] },
        { format: 'timechart-studio', version: 1, signals: [] },
      ],
    });
    expect(doc.active).toBe(1);
    expect(doc.sheets[0].id.length).toBeGreaterThan(0);

    // Negative shiftWave samples valueAt(-dt)
    const shifted = shiftWave([{ t: 0, v: 0 }, { t: 100, v: 1 }, { t: 300, v: 0 }], -150, 'bit');
    expect(shifted[0]).toEqual({ t: 0, v: 1 });
    expect(shifted[1]).toEqual({ t: 150, v: 0 });
    expect(clockPoints({ clockPeriod: 100, clockDuty: Number.NaN, clockPhase: -30 }, 200).length).toBeGreaterThan(1);
    expect(scaleTime([{ t: 0, v: 0 }, { t: 100, v: 1 }], Number.NaN, 'bit')).toEqual([{ t: 0, v: 0 }, { t: 100, v: 1 }]);

    expect(formatClock(Number.NaN)).toBe('--:--');
    expect(parseTime('-1s500ms')).toBe(-1500);
    expect(niceStep(Number.NaN, 50)).toBeGreaterThan(0);

    const spec = sanitizeSequence({
      devices: [
        { id: 'c1', kind: 'cyl2', name: 'CYL1', fwdTime: 500, retTime: 500 },
        { id: '', kind: 'cyl2', name: 'BAD' },
      ],
      actions: [
        { id: 'a1', device: 'c1', dir: 'fwd', withPrev: false },
        { id: 'a2', device: 'c1', dir: 'fwd', withPrev: true },
      ],
    })!;
    expect(spec.devices).toHaveLength(1);
    const seqProj = buildProject(spec);
    for (const sig of seqProj.signals) {
      for (let i = 1; i < sig.points.length; i++) expect(sig.points[i].t).toBeGreaterThanOrEqual(sig.points[i - 1].t);
    }
    const dup = duplicateAction(spec, 0);
    expect(dup.actions[0].id).not.toBe(dup.actions[1].id);
    expect(moveItem([1, 2], -1, 1)).toEqual([1, 2]);
    expect(moveItem([1, 2], 2, -1)).toEqual([1, 2]);

    const p = createProject();
    p.settings.duration = 1000;
    p.steps = [{ id: 's1', label: 'Bad', start: 500, end: 200, description: '', color: '#000' }];
    expect(cycleSummary(p).total).toBe(0);
    const sa = createSignal({ id: 'a', points: [{ t: 0, v: 0 }, { t: 200.0000005, v: 1 }] });
    const sb = createSignal({ id: 'b', points: [{ t: 0, v: 0 }, { t: 200, v: 1 }] });
    p.signals = [sa, sb];
    expect(measureDelays(p, 'a', 'rise', 'b', 'rise')[0].delay).toBe(0);
  });

  it('hardens Zustand store sheet/time/zoom operations and gradeChart end-of-chart check', () => {
    const s = useStore.getState();
    const p1 = createProject();
    s.loadProject(p1);
    // Duplicate ID on addSheet gets replaced
    s.addSheet({ ...createProject(), id: p1.id });
    const st1 = useStore.getState();
    expect(st1.sheets).toHaveLength(2);
    expect(st1.sheets[0].id).not.toBe(st1.sheets[1].id);

    // Out-of-bounds moveSheet is ignored
    s.moveSheet(-1, 1);
    s.moveSheet(2, -1);
    expect(useStore.getState().sheets).toHaveLength(2);

    // setZoom ignores NaN
    const zBefore = useStore.getState().zoom;
    s.setZoom(Number.NaN);
    expect(useStore.getState().zoom).toBe(zBefore);

    // removeSheet clears range and cursors
    s.setRange({ t0: 100, t1: 200 });
    s.setCursor('A', 100);
    s.removeSheet(1);
    expect(useStore.getState().range).toBeNull();
    expect(useStore.getState().cursorA).toBeNull();

    // gradeChart rejects a bogus pulse right at duration when answer stays OFF
    const ans = createProject();
    ans.settings.duration = 2000;
    ans.signals = [createSignal({ id: 'y0', address: 'Y0', name: 'Y0', points: [{ t: 0, v: 0 }] })];
    const mine = structuredClone(ans);
    mine.signals[0].points = [{ t: 0, v: 0 }, { t: 1950, v: 1 }, { t: 2000, v: 0 }];
    const g = gradeChart(mine, ans, ['Y0']);
    expect(g.items[0].ok).toBe(false);
  });
});
