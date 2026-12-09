import type { WavePoint } from '../model/types';
import type { Circuit, OpStep, Part, PartType } from './types';
import { buildNetlist, type Netlist } from './netlist';
import { ALWAYS_ON, counterPreset, darkWindow, loadRating, tankSetting, hmiTag, isLinkedSensor, isPlcPart, isTempCtrl, isTempDevice, pidSetting, rtdElements, rtdInputPins, tempSetting, vfdSetting, OPERATOR, partPins, partPoles, PARTS, plcAddresses, REAL, RPLC, POLE_IDENTITY, POLE_SYSTEM, PROX_TYPES, schedOn, SMPS_TYPES, tswSched, VALVES } from './parts';
import { formatTime } from '../model/format';
import { poleLive } from './supply';
import type { PlcConfig, SimSettings } from '../plc/types';
import { parseProgram, type ParsedProgram } from '../plc/program';
import { parseDeviceComments } from '../plc/comments';
import { normDevice } from '../plc/devices';
import type { PlcRuntime } from '../plc/runtime';
import { conductorGraph, earthFault, earthingOf, FAULTABLE, faultText, feedPath, frameEarthPin, livePins, phaseSources, phaseVolt, type FaultResult } from './earth';

/**
 * 회로 시뮬레이션 (사건 구동)
 *  - 닫힌 접점·퓨즈·차단기로 이어진 넷을 묶고, 묶음마다 닿은 전원 극을 본다.
 *  - 부하(코일·램프·전동기·솔레노이드)는 두 단자가 같은 계통의 서로 다른 극에 닿으면 동작.
 *    (+24V 와 0V, L 과 N, L1 과 L2 …) 부하를 거쳐서만 닿는 단자는 극이 없는 것으로 본다.
 *  - 한 묶음에 서로 다른 극이 둘 이상 닿으면 단락.
 *  - 코일은 한 번에 하나씩 바꾸며 안정될 때까지 반복 (동시에 누른 정역 버튼은 앞 렁이 이김).
 *  - 타이머 만료, 실린더 도착 시각을 다음 사건으로 잡아서 시간을 건너뛴다.
 */

export type TagKind = 'coil' | 'timer' | 'tsw' | 'counter' | 'temp' | 'flr' | 'thr' | 'sensor' | 'operator';

const DAY = 86400000;

/** 부품이 따르는 기호 (대소문자 무시, 기호 없는 조작 기기는 부품마다 따로) */
export function tagKey(p: Pick<Part, 'id' | 'tag'>): string {
  const t = p.tag.trim();
  return t ? t.toUpperCase() : `#${p.id}`;
}

export function normTag(tag: string): string {
  return tag.trim().toUpperCase();
}

export interface Conductor {
  part: Part;
  a: number;
  b: number;
  /** 두 단자의 번호 (부품의 단자 목록에서) */
  ia: number;
  ib: number;
  tag: string;
  nc: boolean;
  always: boolean;
  /** PLC 릴레이 출력 번호 (공통 C ↔ Qn) */
  plcOut?: number;
  /** 3선식 센서: 이 부품에 전원이 있어야 닫힌다 */
  power?: string;
  /** 타이머의 순시 접점: 한시 출력이 아니라 코일을 따른다 */
  inst?: boolean;
  /** 수조의 전극봉 두 개: 수위가 이 높이 (%) 이상이면 물로 통한다 (tag = 수조 기호) */
  wet?: number;
  /** EOCR 출력 접점: a = 97-98 (출력 릴레이가 붙으면 닫힘), b = 95-96 (떨어져 있으면 닫힘) */
  eocr?: 'a' | 'b';
  /** 자동점멸기 · 인체감지 센서의 출력 (L → LOAD): 센서 상태 (`CircuitSim.lux`) 를 따른다 */
  lux?: boolean;
  /** 3단 셀렉터: 이 자리 (-1 왼쪽, 1 오른쪽) 에서 닫힌다 */
  sel?: -1 | 1;
  /** 직류 2선식 센서: a = 갈색, b = 파랑. 파랑이 + 쪽이거나 갈색이 0V 쪽이면 (거꾸로 이으면) 켜지지 않는다 */
  dc2?: boolean;
  /** 온도 조절기의 경보 출력 (AL) */
  al?: boolean;
}

/** 온도 기기 하나: 묶음 (같은 온도를 재는 기기끼리), 설정 · 히스테리시스 · 경보, 온도 조절기면 출력 동작 */
export interface TempDef {
  part: Part;
  zone: string;
  /** 온도 조절기 (전원 A1 · A2, 출력 OUT · AL) */
  tc: boolean;
  sv: number;
  hys: number;
  alarm: number | null;
  /** 냉각 동작: 설정 이상이면 OUT */
  cool: boolean;
  /** 센서가 제대로 이어졌는가 (8핀 · PID 조절기의 측온저항체 A · B · B'). 끊기면 출력을 끈다 (번아웃) */
  sensorOk: boolean;
  /** 이어진 측온저항체 소자 ("부품 id:소자 번호", 더블은 0 · 1). 한 소자를 두 기기가 같이 쓰는지 [검사] 가 본다 */
  rtdEl?: string | null;
  /** PID 조절기 (TK4S 꼴): 비례대 ℃ · 적분 · 미분 시간 s · 제어 주기 s. 없으면 ON/OFF (히스테리시스) */
  pid: { pb: number; ti: number; td: number; cycle: number } | null;
}

/** 수조 하나: 처음 수위, 전극봉 높이 (E1 · E2 · E3, %), 급수 · 배수 기기 기호, 속도 (%/s) */
export interface TankDef {
  part: Part;
  label: string;
  lv0: number;
  e: [number, number, number];
  fill: string;
  drain: string;
  fillRate: number;
  drainRate: number;
  useRate: number;
}

/** 온도 묶음: 처음 · 주위 온도, 최고 온도, 오르는 · 내리는 속도 (℃/s), 온도를 바꾸는 부하 */
export interface TempZone {
  label: string;
  amb: number;
  tmax: number;
  rise: number;
  fall: number;
  load: string;
  loadCool: boolean;
  /** 처음 온도 (없으면 amb) */
  t0: number;
  /** 지연 시간 (ms): 부하를 켜고 끈 효과가 이만큼 늦게 온도에 나타난다 */
  lag: number;
}

export interface TempView {
  pv: number;
  sv: number;
  hot: boolean;
  out: boolean;
  al: boolean;
  /** 온도가 바뀌는 중: 1 오름, -1 내림, 0 그대로 */
  dir: -1 | 0 | 1;
  /** PID 조절기의 조작량 (%, 제어 주기 중 켜 두는 비율) */
  mv?: number;
}

/** 온도 기기 하나의 시뮬레이션 상태 (PID 는 제어 주기 · 적분 값도) */
export interface TempState {
  hot: boolean;
  alHot: boolean;
  out: boolean;
  al: boolean;
  pidOn: boolean;
  /** 다음 제어 주기 시작 · 이번 주기에 출력을 끄는 시각 (ms) */
  cycleAt: number | null;
  offAt: number | null;
  /** 편차의 적분 (℃·s) */
  integ: number;
  /** 지난 주기 시작의 온도 */
  lastPv: number | null;
  mv: number;
}

/** 공압 포트 상태: P = 압력, E = 배기(대기), X = 막힘 */
export type AirState = 'P' | 'E' | 'X';

/** 두 극 사이에 전압이 걸리는가 (같은 계통의 다른 극, 직류는 +24V 쪽이 a) */
function powerBetween(a: string | null, b: string | null, dcPolarity = false): boolean {
  if (!a || !b || a === b || a === 'short' || b === 'short' || POLE_SYSTEM[a] !== POLE_SYSTEM[b]) return false;
  return !dcPolarity || POLE_SYSTEM[a] !== 'dc' || a === '+24V';
}

/**
 * 온도 조절기의 센서 단자 A · B · B' 가 측온저항체 소자 하나의 A · B · B' 와 이어졌는가 (B · B' 는 바뀌어도 됨).
 * 더블 (소자 두 개) 은 어느 한 소자와 맞으면 된다
 */
export function rtdWired(circuit: Circuit, net: Netlist, tc: Part, conductors: Conductor[] = []): boolean {
  return rtdElementOf(circuit, net, tc, conductors) !== null;
}

/** 조절기에 이어진 측온저항체 소자 ("부품 id:소자 번호"), 맞게 이어진 것이 없으면 null */
export function rtdElementOf(circuit: Circuit, net: Netlist, tc: Part, conductors: Conductor[] = []): string | null {
  // 단자대 · 바처럼 늘 통하는 것은 한 가닥으로 본다 (현장 센서는 단자대를 거쳐 들어온다)
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    while (parent.has(x) && parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const k of conductors) if (k.always) parent.set(find(k.a), find(k.b));
  const at = (p: Part, i: number) => {
    const n = net.pinNet.get(`${p.id}:${i}`);
    return n === undefined ? undefined : find(n);
  };
  const ins = rtdInputPins(tc);
  if (!ins) return null;
  const [a, b, b2] = ins.map((i) => at(tc, i));
  if (a === undefined) return null;
  for (const r of circuit.parts)
    for (const [k, el] of rtdElements(r).entries()) {
      const [ra, rb, rb2] = el.map((i) => at(r, i));
      if (ra === a && ((rb === b && rb2 === b2) || (rb === b2 && rb2 === b)) && rb !== rb2) return `${r.id}:${k}`;
    }
  return null;
}

/** 회로 안의 PLC: 입력 단자 넷과 프로그램 디바이스 */
export interface PlcBlock {
  part: Part;
  inNets: number[];
  /** 런타임에 쓰는 디바이스 이름 */
  inDev: string[];
  outDev: string[];
  /** 화면에 보이는 주소 */
  inAddr: string[];
  outAddr: string[];
  /** 디바이스 설명 (코멘트) */
  inName: string[];
  outName: string[];
  /** 실물 PLC: 입력 공통 COM 넷, 전원 + · − 넷 (기호 PLC 는 없음 = 늘 켜짐, 입력은 +24V · L 이 닿으면 ON) */
  com?: number;
  power?: [number, number];
}

/** HMI 버튼 · 스위치 하나 */
export interface HmiButton {
  part: Part;
  n: number;
  label: string;
  /** 런타임 디바이스 */
  dev: string;
  /** 스위치 (누를 때마다 바뀜) */
  toggle: boolean;
}

export type TrackKind = 'operator' | 'selector' | 'sensor' | 'coil' | 'impOut' | 'vfdHz' | 'timerCoil' | 'timerOut' | 'tsw' | 'counterVal' | 'counterOut' | 'tempVal' | 'tempOut' | 'tempAlarm' | 'tempSw' | 'load' | 'motor' | 'cyl' | 'plcIn' | 'plcOut' | 'leak' | 'earthA' | 'level' | 'flrOut' | 'tower' | 'pot' | 'kwh' | 'luxDark' | 'luxOut';

export interface Track {
  key: string;
  /** 화면에 쓰는 기호 */
  tag: string;
  kind: TrackKind;
  /** 대표 부품 */
  part: Part;
  points: WavePoint[];
  last: number | string | null;
  /** PLC 입출력 번호 */
  idx?: number;
}

/** 회로에서 바뀌지 않는 정보 (기호 연결, 넷) */
export class CircuitModel {
  readonly net: Netlist;
  readonly tagKind = new Map<string, TagKind>();
  /** 기호 → 화면용 기호 */
  readonly tagLabel = new Map<string, string>();
  readonly coilParts = new Map<string, string[]>();
  readonly timerParts = new Map<string, string[]>();
  /** preset = 설정 시간 (플리커는 켜짐 시간), off = 플리커의 꺼짐 시간 */
  readonly timerDef = new Map<string, { mode: 'on' | 'off' | 'flicker' | 'interval'; preset: number; off: number }>();
  /**
   * 자동점멸기 (photo: 어두운 시간 · 손으로 가리면 켬) · 인체감지 센서 (pir: 감지하면 켜고 마지막 감지 뒤 hold ms 유지, dark 면 어두울 때만).
   * 전원 넷 L · N, 어두운 시간 [시작, 끝] (하루 안의 ms)
   */
  readonly luxDef = new Map<string, { part: Part; kind: 'photo' | 'pir'; l: number; n: number; dark: [number, number] | null; hold: number }>();
  /** 24시간 타임 스위치: 시계 전원 넷 (L · N) 과 켜지는 구간 */
  readonly tswDef = new Map<string, { part: Part; l: number; n: number; sched: [number, number][] }>();
  /** 프리셋 카운터: 입력 CP · RST · COM 넷 (무전압 접점 입력: COM 과 이어지면 들어온 것) */
  readonly counterDef = new Map<string, { part: Part; cp: number; rst: number; com: number; preset: number }>();
  /** 3단 셀렉터 기호 */
  readonly sel3 = new Set<string>();
  /** 온도 기기 (온도 조절기 · 서모스탯 · 온도 스위치) 와 온도 묶음 */
  readonly tempDef = new Map<string, TempDef>();
  readonly tempZones = new Map<string, TempZone>();
  /** 릴레이 · 타이머 코일이 붙고 떨어지는 데 걸리는 시간 (ms, 0 = 바로) */
  readonly relayMs: number;
  readonly cylDef = new Map<string, Part>();
  readonly sensorDef = new Map<string, { cyl: string; end: '+' | '-' }>();
  readonly operatorDefault = new Map<string, boolean>();
  readonly loads: Part[] = [];
  readonly loadParts = new Map<string, string[]>();
  readonly conductors: Conductor[] = [];
  readonly sources: { net: number; id: string }[] = [];
  /** 대표 부품 (기호마다 처음 나온 것, 코일이 있으면 코일) */
  readonly mainPart = new Map<string, Part>();
  readonly plcs: PlcBlock[] = [];
  /** HMI: 기기와 버튼 · 스위치 (조작 기호 → 정의), 램프 디바이스 */
  readonly hmis: { part: Part; plus: number; minus: number }[] = [];
  readonly hmiDef = new Map<string, HmiButton>();
  /** 누전이 날 수 있는 기기 (기호 → 부품, 충전부 넷, 외함 접지 단자 넷) */
  readonly faultDev = new Map<string, { part: Part; live: number[]; pe: number | null }>();
  /** HMI 칸마다 PLC 디바이스 (런타임 이름, 부품 id → 칸 차례) */
  readonly hmiDevs = new Map<string, string[]>();
  /** PLC 탭의 프로그램 (회로에 PLC 가 있을 때만) */
  readonly prog: ParsedProgram | null = null;
  readonly plcSim: SimSettings | null = null;
  readonly plcIssues: string[] = [];
  /** 3선식 센서: 갈색(+) · 검정(출력) · 파랑(0V) 넷 */
  readonly proxs: { part: Part; bn: number; bu: number }[] = [];
  /** SMPS: 입력 L·N, 출력 +V·-V 넷 */
  readonly smpsList: { part: Part; inL: number; inN: number; outP: number; outM: number }[] = [];
  /** 3상 변압기: 1차 (H1 H2 H3) 에 특고압 세 상이 다 닿으면 2차 (X1 X2 X3 = L1 L2 L3, X0 = N) 가 전원이 된다 */
  readonly trList: { part: Part; h: number[]; x: number[]; x0: number }[] = [];
  /** 제어용 변압기: 1차 H1 · H2, 2차 X1 · X2 넷 */
  readonly ctrList: { part: Part; h: [number, number]; x: [number, number] }[] = [];
  /** 인버터: 전원 R S T, 출력 U V W, 입력 STF STR RH RM RL 과 공통 SD (단자 넷) */
  readonly vfdList: { part: Part; tag: string; rst: number[]; uvw: number[]; ins: number[]; sd: number; ana: [number, number, number] }[] = [];
  /** 임펄스 (래칭) 릴레이 기호: 코일 펄스마다 접점이 바뀌어 유지된다 */
  readonly impTags = new Set<string>();
  /** 수조: 전극봉 높이 · 급수 · 배수 기기 · 속도 (%/s) */
  readonly tankDef = new Map<string, TankDef>();
  /** EOCR (조작 전원 A1 · A2 를 부하로 등록) */
  readonly eocrs: Part[] = [];
  /** 전력량계: 이것을 지나야만 전원에 닿는 부하 (뒤에 이어진 부하) */
  readonly kwhMeters: { part: Part; tag: string; down: Part[] }[] = [];
  /** 볼륨: 양 끝 (1 · 3) 과 와이퍼 (2) 넷, 처음 손잡이 자리 (%) */
  readonly potDef = new Map<string, { part: Part; ends: [number, number]; wiper: number; pct0: number }>();
  /** 경광등: 공통 COM 넷과 단마다 (R · Y · G · BZ) 넷 */
  readonly towers: { part: Part; tag: string; com: number; tiers: number[] }[] = [];
  /** 플로트리스 릴레이: 전극 단자 E1 · E2 · E3 넷 */
  readonly flrDef = new Map<string, { part: Part; e: [number, number, number] }>();
  /** 공압: 공압원 넷, 늘 통하는 쌍(FRL·속도 제어), 속도 제어, 밸브, 실린더 포트 */
  readonly airNets = new Set<number>();
  readonly airSrc: number[] = [];
  readonly airAlways: [number, number][] = [];
  readonly flowCtrls: { part: Part; net: number; speed: number }[] = [];
  readonly valves: { part: Part; ports: number[]; solA: string; solB: string }[] = [];
  readonly cylPorts = new Map<string, { cap: number; rod: number; capTubed: boolean; rodTubed: boolean }>();

  constructor(
    readonly circuit: Circuit,
    plc?: PlcConfig,
  ) {
    this.net = buildNetlist(circuit);
    this.relayMs = Math.min(1000, Math.max(0, circuit.relayMs ?? 0));
    const rank: Record<TagKind, number> = { coil: 5, timer: 5, tsw: 5, counter: 5, temp: 5, flr: 5, thr: 4, sensor: 3, operator: 2 };
    const zoneParts = new Map<string, Part[]>();
    const setKind = (tag: string, k: TagKind, p: Part) => {
      const cur = this.tagKind.get(tag);
      if (!cur || rank[k] > rank[cur]) {
        this.tagKind.set(tag, k);
        this.mainPart.set(tag, p);
      }
    };
    const push = (m: Map<string, string[]>, k: string, v: string) => m.set(k, [...(m.get(k) ?? []), v]);
    for (const p of circuit.parts) {
      const tag = tagKey(p);
      if (!this.tagLabel.has(tag)) this.tagLabel.set(tag, p.tag.trim() || PARTS[p.type].prefix || '?');
      if (!this.mainPart.has(tag)) this.mainPart.set(tag, p);
      const def = PARTS[p.type];
      if (p.type === 'timer' || p.type === 'r_timer8' || p.type === 'r_soft') {
        // 소프트 스타터도 타이머처럼: 운전 신호 (A1-A2) = 코일, 기동 시간 = 설정 시간, 기동 완료 (TOR 13-14) = 한시 접점
        setKind(tag, 'timer', p);
        push(this.timerParts, tag, p.id);
        if (!this.timerDef.has(tag)) {
          const soft = p.type === 'r_soft';
          const preset = Math.max(0, p.preset ?? (soft ? 5000 : 3000));
          const mode = soft ? 'on' : (p.timerMode ?? 'on');
          this.timerDef.set(tag, { mode, preset, off: mode === 'flicker' && p.presetOff && p.presetOff > 0 ? p.presetOff : preset });
        }
      } else if (p.type === 'r_counter') {
        setKind(tag, 'counter', p);
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        if (!this.counterDef.has(tag)) this.counterDef.set(tag, { part: p, cp: pn(2), rst: pn(3), com: pn(4), preset: counterPreset(p) });
      } else if (isTempDevice(p)) {
        setKind(tag, 'temp', p);
        if (!this.tempDef.has(tag)) {
          const s = tempSetting(p);
          const zone = normTag(p.zone ?? '') || tag;
          this.tempDef.set(tag, { part: p, zone, tc: isTempCtrl(p), sv: s.sv, hys: s.hys, alarm: (p.type === 'r_tc' || p.type === 'r_tk4') && typeof p.alarm === 'number' ? p.alarm : null, cool: p.tcMode === 'cool', sensorOk: true, pid: pidSetting(p) });
          zoneParts.set(zone, [...(zoneParts.get(zone) ?? []), p]);
        }
      } else if (p.type === 'r_flr') {
        // 플로트리스 릴레이: 전원 S1 · S2 (부하), 전극 E1 · E2 · E3 은 무전압 (물로 E3 과 이어지는지만 본다)
        setKind(tag, 'flr', p);
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        if (!this.flrDef.has(tag)) this.flrDef.set(tag, { part: p, e: [pn(2), pn(3), pn(4)] });
      } else if (p.type === 'r_tank') {
        if (!this.tankDef.has(tag)) {
          const s = tankSetting(p);
          this.tankDef.set(tag, { part: p, label: p.tag.trim() || 'TANK', lv0: s.lv0, e: s.e, fill: normTag(p.fillTag ?? ''), drain: normTag(p.drainTag ?? ''), fillRate: s.fill, drainRate: s.drain, useRate: s.use });
        }
      } else if (p.type === 'r_photo' || p.type === 'r_pir') {
        // 손으로 가림 (자동점멸기) · 사람 지나감 (인체감지) 을 조작으로 다룬다
        setKind(tag, 'operator', p);
        if (!this.luxDef.has(tag)) {
          const photo = p.type === 'r_photo';
          this.luxDef.set(tag, { part: p, kind: photo ? 'photo' : 'pir', l: this.net.pinNet.get(`${p.id}:0`)!, n: this.net.pinNet.get(`${p.id}:1`)!, dark: photo || p.dark ? darkWindow(p) : null, hold: photo ? 0 : Math.max(100, p.preset ?? 30000) });
        }
      } else if (p.type === 'r_tsw') {
        setKind(tag, 'tsw', p);
        if (!this.tswDef.has(tag)) this.tswDef.set(tag, { part: p, l: this.net.pinNet.get(`${p.id}:0`)!, n: this.net.pinNet.get(`${p.id}:1`)!, sched: tswSched(p) });
      } else if (p.type === 'coil' || p.type === 'imp' || def.selfCoil) {
        setKind(tag, 'coil', p);
        push(this.coilParts, tag, p.id);
        if (p.type === 'imp' || p.type === 'r_imp') this.impTags.add(tag);
      } else if (p.type === 'ol3' || p.type === 'r_thr' || p.type === 'r_vfd' || p.type === 'r_eocr') {
        setKind(tag, 'thr', p);
        if (p.type === 'r_eocr') this.eocrs.push(p);
      }
      else if (isLinkedSensor(p)) {
        setKind(tag, 'sensor', p);
        if (!this.sensorDef.has(tag)) this.sensorDef.set(tag, { cyl: normTag(p.cyl!), end: p.end ?? '+' });
      } else if (OPERATOR.has(p.type)) {
        setKind(tag, 'operator', p);
        if (p.type === 'r_ss3' || (p.type === 'sw_no' && p.sel)) this.sel3.add(tag);
        if (def.defaultOn) this.operatorDefault.set(tag, true);
      } else if (p.type === 'cyl') {
        if (p.tag.trim() && !this.cylDef.has(tag)) this.cylDef.set(tag, p);
      } else if (p.type === 'r_hmi') {
        // 화면 버튼 · 스위치마다 조작 기호 (HMI1-1, HMI1-2 …). 디바이스 이름은 PLC 종류를 안 뒤에 정한다
        (p.hmi ?? []).forEach((it, n) => {
          if (it.kind === 'lamp' || !it.dev.trim()) return;
          const t = hmiTag(p, n);
          if (this.tagKind.has(t)) return;
          setKind(t, 'operator', p);
          this.tagLabel.set(t, `${p.tag.trim() || 'HMI'}-${n + 1}`);
          this.hmiDef.set(t, { part: p, n, label: it.label, dev: it.dev.trim().toUpperCase(), toggle: it.kind === 'sw' });
        });
      }
      if (def.load) {
        this.loads.push(p);
        push(this.loadParts, tag, p.id);
      }
      const poles = partPoles(p);
      if (poles) {
        // 단자대는 늘 통한다. 8핀 타이머의 1-3 · 1-4 는 순시로 고를 수 있다
        poles.forEach(([i, j], k) => {
          // EOCR 의 관통 주회로는 늘 통한다 (전동기 선이 구멍을 지나갈 뿐)
          const always = ALWAYS_ON.has(p.type) || (p.type === 'r_eocr' && k < 3);
          const a = this.net.pinNet.get(`${p.id}:${i}`)!;
          const b = this.net.pinNet.get(`${p.id}:${j}`)!;
          if ((p.type === 'r_tc' || p.type === 'r_tk4') && k === 1) {
            this.conductors.push({ part: p, a, b, ia: i, ib: j, tag, nc: false, always: false, al: true });
            return;
          }
          if (p.type === 'r_photo' || p.type === 'r_pir') {
            this.conductors.push({ part: p, a, b, ia: i, ib: j, tag, nc: false, always: false, lux: true });
            return;
          }
          if (p.type === 'r_eocr' && k >= 3) {
            this.conductors.push({ part: p, a, b, ia: i, ib: j, tag, nc: false, always: false, eocr: k === 3 ? 'b' : 'a' });
            return;
          }
          this.conductors.push({ part: p, a, b, ia: i, ib: j, tag, nc: p.type === 'r_thermo' ? !!p.ncOut : def.polesNc?.[k] ?? !!def.nc, always, inst: (p.type === 'r_timer8' && !!p.inst13 && k < 2) || ((p.type === 'no' || p.type === 'nc') && !!p.inst13) || (p.type === 'r_soft' && k < 3), ...(p.type === 'r_ss3' ? { sel: k === 0 ? (-1 as const) : (1 as const) } : p.type === 'sw_no' && p.sel ? { sel: p.sel } : {}) });
        });
      }
      // 전원 계통에 없는 극 (3상 3선식의 N, 단상의 L3 …) 은 전압이 없다
      if ((p.type === 'src' || p.type === 'r_term') && poleLive(circuit, POLE_IDENTITY[p.pole ?? 'L'])) this.sources.push({ net: this.net.pinNet.get(`${p.id}:0`)!, id: POLE_IDENTITY[p.pole ?? 'L'] });
      if (p.type === 'src3') ['L1', 'L2', 'L3'].forEach((id, i) => poleLive(circuit, id) && this.sources.push({ net: this.net.pinNet.get(`${p.id}:${i}`)!, id }));
      // 한전 수전점: 특고압 세 상 (H1 H2 H3, 저압과는 다른 계통)
      if (p.type === 'r_kepco') ['H1', 'H2', 'H3'].forEach((id, i) => this.sources.push({ net: this.net.pinNet.get(`${p.id}:${i}`)!, id }));
      if (p.type === 'r_tr3') {
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        this.trList.push({ part: p, h: [pn(0), pn(1), pn(2)], x: [pn(3), pn(4), pn(5)], x0: pn(6) });
      }
      if (p.type === 'r_ctr') {
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        this.ctrList.push({ part: p, h: [pn(0), pn(1)], x: [pn(2), pn(3)] });
      }
      if (p.type === 'r_tower') {
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        this.towers.push({ part: p, tag, com: pn(0), tiers: [1, 2, 3, 4].map(pn) });
      }
      if (p.type === 'r_vfd') {
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        this.vfdList.push({ part: p, tag, rst: [pn(0), pn(1), pn(2)], uvw: [pn(7), pn(8), pn(9)], ins: [10, 11, 12, 13, 14].map(pn), sd: pn(15), ana: [pn(16), pn(17), pn(18)] });
      }
      if (p.type === 'r_pot' && !this.potDef.has(tag)) {
        const pn = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
        this.potDef.set(tag, { part: p, ends: [pn(0), pn(2)], wiper: pn(1), pct0: Math.min(100, Math.max(0, p.pct ?? 50)) });
        if (!this.tagLabel.has(tag)) this.tagLabel.set(tag, p.tag.trim() || 'VR');
      }
      const pin = (i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
      partPins(p).forEach((pd, i) => pd.air && this.airNets.add(pin(i)));
      // 수조의 전극봉: 두 전극이 다 잠기면 (수위 ≥ 둘 중 높은 쪽 끝) 물로 통한다
      if (p.type === 'r_tank') {
        const e = tankSetting(p).e;
        for (const [i, j] of [
          [0, 1],
          [0, 2],
          [1, 2],
        ])
          this.conductors.push({ part: p, a: pin(i), b: pin(j), ia: i, ib: j, tag, nc: false, always: false, wet: Math.max(e[i], e[j]) });
      }
      const tubed = (n: number) => this.net.pinCount[n] > 1 || this.net.hasWire[n];
      if (PROX_TYPES.has(p.type)) {
        // PNP: 감지하면 출력이 + 에, NPN: 출력이 0V 에 이어진다
        this.proxs.push({ part: p, bn: pin(0), bu: pin(2) });
        this.conductors.push({ part: p, a: p.npn ? pin(1) : pin(0), b: p.npn ? pin(2) : pin(1), ia: p.npn ? 1 : 0, ib: p.npn ? 2 : 1, tag, nc: false, always: false, power: p.id });
      } else if (p.type === 'r_prox2') {
        // 2선식: 갈색 · 파랑이 부하와 직렬인 접점 (전원은 부하를 거쳐 받는다)
        this.conductors.push({ part: p, a: pin(0), b: pin(1), ia: 0, ib: 1, tag, nc: !!p.ncOut, always: false, ...(p.ac ? {} : { dc2: true }) });
      } else if (SMPS_TYPES.has(p.type)) this.smpsList.push({ part: p, inL: pin(0), inN: pin(1), outP: pin(2), outM: pin(3) });
      else if (p.type === 'air') this.airSrc.push(pin(0));
      else if (p.type === 'frl' || p.type === 'fc') {
        this.airAlways.push([pin(0), pin(1)]);
        if (p.type === 'fc') this.flowCtrls.push({ part: p, net: pin(0), speed: Math.min(100, Math.max(5, p.speed ?? 50)) });
      } else if (VALVES.has(p.type)) this.valves.push({ part: p, ports: def.pins.map((_, i) => pin(i)), solA: normTag(p.solA ?? ''), solB: normTag(p.solB ?? '') });
      else if (p.type === 'cyl' && p.tag.trim() && !this.cylPorts.has(tag)) this.cylPorts.set(tag, { cap: pin(0), rod: pin(1), capTubed: tubed(pin(0)), rodTubed: tubed(pin(1)) });
      if (p.type === 'r_hmi') this.hmis.push({ part: p, plus: pin(0), minus: pin(1) });
      if (FAULTABLE.has(p.type) && p.tag.trim() && !this.faultDev.has(tag)) {
        const pe = frameEarthPin(p);
        this.faultDev.set(tag, { part: p, live: livePins(p).map(pin), pe: pe >= 0 ? pin(pe) : null });
        if (!this.tagLabel.has(tag)) this.tagLabel.set(tag, p.tag.trim());
      }
    }
    // 전력량계: 이것의 극을 빼고 모든 접점을 닫아도 전원 상 (L · +24V) 에 닿지 못하는 부하 = 뒤에 이어진 부하
    for (const p of circuit.parts) {
      if (p.type !== 'r_kwh') continue;
      const groups = (skip: boolean) => {
        const parent = Array.from({ length: this.net.count }, (_, i) => i);
        const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
        for (const k of this.conductors) if (!(skip && k.part.id === p.id)) parent[find(k.a)] = find(k.b);
        const hot = new Set(this.sources.filter((x) => x.id === 'L1' || x.id === 'L2' || x.id === 'L3' || x.id === '+24V').map((x) => find(x.net)));
        return (n: number) => hot.has(find(n));
      };
      const withM = groups(false);
      const without = groups(true);
      const pinsOf = (q: Part) => (PARTS[q.type].selfCoil ?? PARTS[q.type].loadPins ?? partPins(q).map((_, i) => i)).map((i) => this.net.pinNet.get(`${q.id}:${i}`)!).filter((n) => n !== undefined);
      const down = this.loads.filter((q) => q.id !== p.id && pinsOf(q).some(withM) && !pinsOf(q).some(without));
      this.kwhMeters.push({ part: p, tag: tagKey(p), down });
    }
    // 8핀 · PID 조절기: 측온저항체가 A · B · B' 에 제대로 이어졌는가 (접점 · 단자대가 다 만들어진 뒤에)
    for (const d of this.tempDef.values())
      if (rtdInputPins(d.part)) {
        d.rtdEl = rtdElementOf(circuit, this.net, d.part, this.conductors);
        d.sensorOk = d.rtdEl !== null;
      }
    // 온도 묶음: 값마다 그 값을 처음 적은 기기의 것을 쓴다 (부하 · 속도 · 주위 온도)
    for (const [zone, ps] of zoneParts) {
      const first = <K extends keyof Part>(k: K) => ps.find((q) => q[k] !== undefined && q[k] !== '')?.[k];
      const amb = (first('amb') as number | undefined) ?? 20;
      const defs = [...this.tempDef.values()].filter((d) => d.zone === zone);
      const top = Math.max(amb + 10, ...defs.map((d) => d.sv + 20), ...defs.map((d) => (d.alarm ?? -Infinity) + 10));
      const owner = ps.find((q) => q.tLoad?.trim()) ?? ps[0];
      this.tempZones.set(zone, {
        label: ps[0].zone?.trim() || this.tagLabel.get(zone) || zone,
        amb,
        tmax: Math.max(amb, (first('tmax') as number | undefined) ?? top),
        rise: Math.max(0.001, (first('rise') as number | undefined) ?? 1),
        fall: Math.max(0.001, (first('fall') as number | undefined) ?? 0.5),
        load: normTag(owner.tLoad ?? ''),
        loadCool: !!owner.tLoadCool,
        t0: (first('t0') as number | undefined) ?? amb,
        lag: Math.min(3600, Math.max(0, (first('lag') as number | undefined) ?? 0)) * 1000,
      });
    }
    // PLC: 입력은 단자 넷의 극으로 읽고, 출력은 공통 C ↔ Qn 접점
    const blocks = circuit.parts.filter(isPlcPart);
    if (blocks.length) {
      const dialect = plc?.dialect ?? 'mitsubishi';
      if (plc?.source.trim()) {
        try {
          this.prog = parseProgram(plc.source, plc.dialect, parseDeviceComments(plc.comments, plc.dialect));
          this.plcSim = plc.sim;
          const errs = this.prog.messages.filter((m) => m.severity === 'error');
          if (errs.length) this.plcIssues.push(`PLC 프로그램 오류 ${errs.length}개 (줄 ${errs[0].line}: ${errs[0].message})`);
        } catch (e) {
          this.plcIssues.push(`PLC 프로그램을 읽지 못했습니다: ${(e as Error).message}`);
        }
      } else this.plcIssues.push('PLC 프로그램이 없습니다. PLC 시뮬레이션 탭에서 넣으세요');
      const byAddr = new Map((this.prog?.devices ?? []).filter((d) => d.address).map((d) => [d.address!.toUpperCase(), d.name]));
      const info = new Map((this.prog?.devices ?? []).map((d) => [d.name, d]));
      const dev = (a: string) => (dialect === 'st' ? byAddr.get(a.toUpperCase()) ?? a : normDevice(a, dialect));
      const net = (p: Part, i: number) => this.net.pinNet.get(`${p.id}:${i}`)!;
      for (const p of blocks) {
        const { ins, outs } = plcAddresses(p);
        const inDev = ins.map(dev);
        const outDev = outs.map(dev);
        const real = p.type === 'r_plc';
        this.plcs.push({
          part: p,
          inNets: ins.map((_, n) => net(p, n)),
          inDev,
          outDev,
          inAddr: ins,
          outAddr: outs,
          inName: inDev.map((d) => info.get(d)?.comment ?? ''),
          outName: outDev.map((d) => info.get(d)?.comment ?? ''),
          ...(real ? { com: net(p, RPLC.com), power: [net(p, RPLC.plus), net(p, RPLC.minus)] as [number, number] } : {}),
        });
        outs.forEach((_, n) => {
          // 기호 PLC: 공통 C (8) ↔ Q (9~). 실물 PLC: 출력 0~7 은 COM0, 8~15 는 COM1
          const ia = real ? (n < 8 ? RPLC.com0 : RPLC.com1) : ins.length;
          const ib = real ? RPLC.out0 + n : ins.length + 1 + n;
          this.conductors.push({ part: p, a: net(p, ia), b: net(p, ib), ia, ib, tag: tagKey(p), nc: false, always: false, plcOut: n });
        });
      }
      for (const b of this.hmiDef.values()) b.dev = dev(b.dev);
      for (const h of this.hmis) this.hmiDevs.set(h.part.id, (h.part.hmi ?? []).map((it) => (it.dev.trim() ? dev(it.dev.trim().toUpperCase()) : '')));
    } else if (this.hmiDef.size) this.plcIssues.push('HMI 가 있지만 회로에 PLC 가 없습니다. HMI 버튼은 PLC 와 통신해야 동작합니다');
    // 실린더 기호가 없는 리밋 스위치 연결은 조작 기기로
    for (const [tag, s] of this.sensorDef) {
      if (!this.cylDef.has(s.cyl)) {
        this.sensorDef.delete(tag);
        this.tagKind.set(tag, 'operator');
      }
    }
  }

  /** 사람이 조작하는 기호 (조작 순서에서 고를 수 있는 것) */
  /** 조작 순서에 쓸 수 있는 기호 (버튼 · 스위치 · THR, 온도 기기는 온도를 바꾼다) */
  /** 누르는 동안만 (버튼) 인가 — HMI 스위치는 누를 때마다 바뀜 */
  momentary(tag: string): boolean {
    const h = this.hmiDef.get(tag);
    if (h) return !h.toggle;
    const p = this.mainPart.get(tag);
    return !!p && PARTS[p.type].operate === 'momentary';
  }

  operable(): string[] {
    return [...this.tagKind].filter(([, k]) => k === 'operator' || k === 'thr' || k === 'temp').map(([t]) => t);
  }

  label(tag: string): string {
    return this.tagLabel.get(tag) ?? tag;
  }
}

/** 배관으로 움직이는 실린더인가 (포트에 배관이 하나라도 있음) */
export function airDriven(m: CircuitModel, tag: string): boolean {
  const c = m.cylPorts.get(tag);
  return !!c && (c.capTubed || c.rodTubed);
}

export interface TimerView {
  coil: boolean;
  out: boolean;
  /** 진행 중이면 지난 시간 (ms) */
  elapsed: number | null;
  preset: number;
}

const EPS = 1e-6;
/** 끝 센서가 꺼지기까지 실린더가 움직이는 거리 (스트로크의 3%) */
export const SENSOR_BAND = 0.03;

interface CylState {
  pos: number;
  target: 0 | 1;
  atPlus: boolean;
  atMinus: boolean;
  /** 배관이 막혀(5/3 가운데 등) 그 자리에 멈춤 */
  hold: boolean;
}

export class CircuitSim {
  t = 0;
  readonly act = new Map<string, boolean>();
  readonly coilOn = new Map<string, boolean>();
  readonly timers = new Map<string, { coil: boolean; out: boolean; since: number }>();
  /** 타임 스위치: 다이얼이 가리키는 시각 (하루 안의 ms), 접점, 시계가 도는 중 (전원이 있을 때만 돈다) */
  readonly tsw = new Map<string, { dial: number; out: boolean; run: boolean }>();
  /** 자동점멸기 · 인체감지 센서: 전원, 출력, (인체감지) 출력이 꺼질 시각 */
  readonly lux = new Map<string, { run: boolean; out: boolean; offAt: number | null }>();
  /** 3단 셀렉터 자리: -1 왼쪽, 0 가운데, 1 오른쪽 */
  readonly sel = new Map<string, -1 | 0 | 1>();
  /** 카운터: 센 수, 출력, 입력 (CP · RST) 이 들어와 있나 */
  readonly counters = new Map<string, { n: number; out: boolean; cp: boolean; rst: boolean }>();
  /**
   * 온도 묶음: since 시각의 온도, 바뀌는 속도 (℃/ms), 향하는 온도 (닿으면 멈춤),
   * forced = 조작 순서로 바꾸는 중 (부하와 상관없이 goal 까지)
   */
  readonly zones = new Map<string, { pv: number; since: number; rate: number; goal: number; forced: boolean; heat: boolean; cmd: boolean; queue: { at: number; heat: boolean }[] }>();
  /** 온도 기기: 설정 온도 이상 (hot, 히스테리시스), 경보 온도 이상, 제어 출력 · 경보 출력 */
  readonly temps = new Map<string, TempState>();
  /** 넷마다 이어진 묶음 (닫힌 접점까지 따라간 것) */
  private root: Int32Array = new Int32Array(0);
  /** 릴레이 동작 시간이 있을 때: 코일 · 타이머가 바뀔 예정 (c:태그 · t:태그) */
  private readonly pending = new Map<string, { want: boolean; at: number }>();
  /** 채터링 검사: 코일마다 최근 1초 동안 바뀐 시각 */
  private readonly flipLog = new Map<string, number[]>();
  /** 시작할 때 자리 잡는 동안은 릴레이 동작 시간을 두지 않는다 */
  private boot = false;
  readonly cyl = new Map<string, CylState>();
  /** 넷마다 닿은 극 ('short' = 단락, null = 전압 없음) */
  netPole: (string | null)[] = [];
  readonly energized = new Set<string>();
  readonly motorDir = new Map<string, 1 | -1>();
  /** 인버터 출력 주파수: since 시각의 값 pv 에서 rate (Hz/ms) 로 target 까지, 방향 dir (1 정 · -1 역 · 0 정지) */
  readonly vfd = new Map<string, { pv: number; since: number; rate: number; target: number; dir: 1 | -1 | 0 }>();
  /** 임펄스 릴레이의 접점 상태 (코일이 붙는 순간마다 뒤집힘, 전원이 끊겨도 유지) */
  readonly latch = new Map<string, boolean>();
  /** 수조 수위: since 시각의 값 pv (%) 에서 rate (%/ms) 로 goal 까지 (닿으면 멈춤), forced = 조작 순서로 바꾸는 중 */
  readonly tanks = new Map<string, { pv: number; since: number; rate: number; goal: number; forced: boolean }>();
  /** 플로트리스 릴레이 내부 릴레이 (켜지면 Tc-Ta 닫힘 · Tc-Tb 열림) */
  readonly flr = new Map<string, boolean>();
  /** 볼륨 손잡이 자리 (%) */
  readonly pot = new Map<string, number>();
  /** 전력량계: 센 전력량 (kWh, 부품 id 마다) */
  readonly kwh = new Map<string, number>();
  readonly openPhase = new Set<string>();
  shorted = false;
  /** 제어용 변압기 2차 X2 가 PE 와 이어져 있다 (2차 접지) */
  x2Earthed = false;
  readonly plcIn = new Map<string, boolean[]>();
  readonly plcOut = new Map<string, boolean[]>();
  /** 3선식 센서·SMPS 에 전원이 들어와 있는가 */
  readonly powered = new Map<string, boolean>();
  /** 6단자 전동기의 결선: Y (기동) · D (Δ 운전) */
  /** 전동기 결선 · 속도: Y (기동) · D (Δ 운전) — 6단자, L (저속) · H (고속) — 2단 속도 */
  readonly motorMode = new Map<string, 'Y' | 'D' | 'L' | 'H'>();
  /** 경광등: 단마다 (R · Y · G · BZ) 켜졌나 */
  readonly towerOn = new Map<string, boolean[]>();
  /** 전동기 결선 문제 (자리를 다 잡은 뒤에만 알린다: 코일이 하나씩 붙는 사이의 중간 상태는 빼고) */
  private motorIssues: [string, string][] = [];
  /** 밸브 위치: a = 14쪽 솔레노이드, b = 12쪽(또는 스프링), c = 가운데 */
  readonly valvePos = new Map<string, 'a' | 'b' | 'c'>();
  /** 공압 넷마다 상태 (공압이 아닌 넷은 null) */
  airState: (AirState | null)[] = [];
  /** 속도 제어 밸브로 느려진 비율 (1 = 그대로) */
  readonly cylFactor = new Map<string, { ext: number; ret: number }>();
  private rt: PlcRuntime | null = null;
  /** PLC 전원이 꺼져 있었다 (다시 들어오면 처음부터 돈다: 유지하지 않는 M · 타이머가 지워짐) */
  private plcDown = false;
  /** 누전 (절연 불량) 중인 기기: 기호 → 절연 저항 (Ω) */
  readonly faults = new Map<string, number>();
  /** 누전 중인 기기의 지금 지락 계산 */
  readonly faultView = new Map<string, FaultResult>();
  /** 누전 사건 기록 (시각 · 글) — 화면 알림용 */
  readonly faultLog: { t: number; tag: string; text: string; level: FaultResult['level'] }[] = [];
  private faultAdj: ReturnType<typeof conductorGraph> | null = null;
  /** 지락으로 끊을 차단기: 기호 → 끊는 시각 (누전차단기 0.03 s, 순시 0.01 s 뒤) */
  private readonly tripAt = new Map<string, number>();
  /** HMI 버튼이 PLC 에 마지막으로 쓴 값 (바뀔 때만 쓴다) */
  private readonly hmiSent = new Map<string, boolean>();
  private nextScan: number | null = null;
  private scanK = 0;
  /** 기록이 마지막으로 바뀐 시각 */
  lastChangeT = 0;
  readonly warnings: string[] = [];
  private readonly warned = new Set<string>();
  readonly tracks: Track[] = [];
  /** 상태를 기록할 때마다 불린다 (전기 해석이 그때의 전류를 계산) */
  onRecord?: () => void;

  constructor(readonly m: CircuitModel) {
    for (const [tag, k] of m.tagKind) if (k === 'operator' || k === 'thr') this.act.set(tag, m.operatorDefault.get(tag) ?? false);
    for (const tag of m.coilParts.keys()) this.coilOn.set(tag, false);
    for (const v of m.vfdList) this.vfd.set(v.part.id, { pv: 0, since: 0, rate: 0, target: 0, dir: 0 });
    for (const tag of m.timerParts.keys()) this.timers.set(tag, { coil: false, out: false, since: 0 });
    for (const [tag, d] of m.tswDef) this.tsw.set(tag, { dial: this.clock0, out: schedOn(d.sched, this.clock0), run: false });
    for (const tag of m.luxDef.keys()) this.lux.set(tag, { run: false, out: false, offAt: null });
    // 3단 셀렉터: 그림에 둔 자리 (pos0) 에서 시작
    for (const tag of m.sel3) {
      const p = m.mainPart.get(tag);
      const at = p?.type === 'r_ss3' ? (p.pos0 ?? 0) : 0;
      this.sel.set(tag, at);
      if (at) this.act.set(tag, true);
    }
    for (const tag of m.counterDef.keys()) this.counters.set(tag, { n: 0, out: false, cp: false, rst: false });
    // heat = 지금 온도에 나타나는 가열 여부, cmd = 부하가 지금 하는 것 (지연 시간이 있으면 queue 로 늦게 heat 이 된다)
    for (const [z, d] of m.tempZones) this.zones.set(z, { pv: d.t0, since: 0, rate: 0, goal: d.t0, forced: false, heat: d.loadCool, cmd: d.loadCool, queue: [] });
    for (const [tag, d] of m.tankDef) this.tanks.set(tag, { pv: d.lv0, since: 0, rate: 0, goal: d.lv0, forced: false });
    for (const tag of m.flrDef.keys()) this.flr.set(tag, false);
    for (const [tag, d] of m.potDef) this.pot.set(tag, d.pct0);
    for (const k of m.kwhMeters) this.kwh.set(k.part.id, 0);
    for (const tag of m.tempDef.keys()) this.temps.set(tag, { hot: false, alHot: false, out: false, al: false, pidOn: false, cycleAt: null, offAt: null, integ: 0, lastPv: null, mv: 0 });
    for (const tag of m.cylDef.keys()) this.cyl.set(tag, { pos: 0, target: 0, atPlus: false, atMinus: true, hold: false });
    for (const v of m.valves) this.valvePos.set(v.part.id, v.part.type === 'v53' ? 'c' : 'b');
    for (const b of m.plcs) {
      this.plcIn.set(b.part.id, new Array<boolean>(b.inDev.length).fill(false));
      this.plcOut.set(b.part.id, new Array<boolean>(b.outDev.length).fill(false));
    }
    m.plcIssues.forEach((w) => this.warn(w));
    if (m.prog && m.plcSim && m.plcs.length) {
      try {
        this.rt = m.prog.createRuntime(m.plcSim);
        this.nextScan = 0;
      } catch (e) {
        this.warn(`PLC 를 시작하지 못했습니다: ${(e as Error).message}`);
      }
    }
    this.buildTracks();
    // 시작 상태는 전원이 들어와 자리 잡은 상태로 (릴레이 동작 시간 없이)
    this.boot = true;
    this.settle();
    if (this.rt) {
      this.scanPlc();
      this.settle();
    }
    this.boot = false;
    this.record();
  }

  /** 시뮬레이션을 시작한 시각 (하루 안의 ms) */
  get clock0(): number {
    const c = this.m.circuit.clock ?? 0;
    return ((c % DAY) + DAY) % DAY;
  }

  /** 지금 시각 (하루 안의 ms) */
  get clock(): number {
    return (this.clock0 + this.t) % DAY;
  }

  get hasPlc(): boolean {
    return this.rt !== null;
  }

  get scanTime(): number {
    return Math.max(0.1, this.m.plcSim?.scanTime ?? 10);
  }

  /** PLC 가 돌고 있는가 (실물 PLC 는 + · − 에 DC 24V, 기호 PLC 는 늘) */
  plcRunning(id: string): boolean {
    const b = this.m.plcs.find((x) => x.part.id === id);
    return !!b && (!b.power || !!this.powered.get(id));
  }

  /** HMI 화면: 전원 · 통신, 칸마다 눌림 · 디바이스 값 */
  hmiView(p: Part): { powered: boolean; online: boolean; pressed: boolean[]; bits: boolean[] } {
    const online = this.hmiOnline(p.id);
    const devs = this.m.hmiDevs.get(p.id) ?? [];
    return {
      powered: !!this.powered.get(p.id),
      online,
      pressed: (p.hmi ?? []).map((_, n) => !!this.act.get(hmiTag(p, n))),
      bits: devs.map((d) => (online && d ? !!this.plcBit(d) : false)),
    };
  }

  /** HMI 가 켜져 있고 PLC 와 통신하는가 */
  hmiOnline(id: string): boolean {
    return !!this.powered.get(id) && this.rt !== null && this.m.plcs.some((b) => this.plcRunning(b.part.id));
  }

  /** PLC 한 스캔: 입력 단자 전압 → 프로그램 → 출력 접점 */
  private scanPlc(): void {
    const up = this.m.plcs.filter((b) => this.plcRunning(b.part.id));
    if (!up.length) {
      // 전원이 없으면 멈춘다 (출력 모두 꺼짐)
      for (const b of this.m.plcs) this.plcOut.set(b.part.id, b.outDev.map(() => false));
      this.plcDown = true;
      this.nextScan = this.t + this.scanTime;
      return;
    }
    if (this.plcDown && this.m.prog && this.m.plcSim) {
      // 전원이 다시 들어오면 처음부터 (STOP → RUN)
      this.rt = this.m.prog.createRuntime(this.m.plcSim);
      this.hmiSent.clear();
      this.plcDown = false;
    }
    const rt = this.rt!;
    for (const b of up) {
      const com = b.com !== undefined ? this.netPole[b.com] : null;
      const ins = b.inNets.map((n) => {
        const p = this.netPole[n];
        // 실물: COM 과 반대 극 (싱크 = COM 0V · 입력 +24V, 소스 = COM +24V · 입력 0V). 기호: +24V · L 이 닿으면
        if (b.com !== undefined) return (p === '+24V' && com === '0V') || (p === '0V' && com === '+24V');
        return p === '+24V' || p === 'L1' || p === 'L2' || p === 'L3';
      });
      this.plcIn.set(b.part.id, ins);
      ins.forEach((v, i) => rt.writeBit(b.inDev[i], v));
    }
    // HMI 버튼: 바뀔 때만 디바이스에 쓴다 (프로그램이 같은 비트를 지워도 덮어쓰지 않게)
    for (const [tag, h] of this.m.hmiDef) {
      const v = !!this.act.get(tag) && this.hmiOnline(h.part.id);
      if (this.hmiSent.get(tag) === v) continue;
      this.hmiSent.set(tag, v);
      try {
        rt.writeBit(h.dev, v);
      } catch {
        this.warn(`HMI 버튼 ${this.m.label(tag)} 의 디바이스 ${h.dev} 를 PLC 에 쓸 수 없습니다`);
      }
    }
    rt.scan(this.t, this.scanK++);
    for (const b of this.m.plcs) this.plcOut.set(b.part.id, b.outDev.map((d) => this.plcRunning(b.part.id) && rt.readBit(d)));
    this.nextScan = this.t + this.scanTime;
  }

  // ───────────── 상태 읽기 ─────────────

  /** 기호가 동작 중인가 (코일 여자, 타이머 출력, 스위치 눌림, 센서 감지) */
  on(tag: string): boolean {
    switch (this.m.tagKind.get(tag)) {
      case 'coil':
        return this.m.impTags.has(tag) ? (this.latch.get(tag) ?? false) : (this.coilOn.get(tag) ?? false);
      case 'timer':
        return this.timers.get(tag)?.out ?? false;
      case 'tsw':
        return this.tsw.get(tag)?.out ?? false;
      case 'counter':
        return this.counters.get(tag)?.out ?? false;
      case 'flr':
        return this.flr.get(tag) ?? false;
      case 'temp': {
        const st = this.temps.get(tag);
        return !!st && (this.m.tempDef.get(tag)!.tc ? st.out : st.hot);
      }
      case 'thr':
      case 'operator':
        return this.act.get(tag) ?? false;
      case 'sensor': {
        const s = this.m.sensorDef.get(tag)!;
        const c = this.cyl.get(s.cyl);
        if (!c) return false;
        return s.end === '+' ? c.atPlus : c.atMinus;
      }
      default:
        return false;
    }
  }

  /** 접점 (부품) 이 닫혀 있는가 */
  closed(p: Part): boolean {
    if (ALWAYS_ON.has(p.type)) return true;
    if (p.type === 'sw_no' && p.sel) return this.selPos(tagKey(p)) === p.sel;
    if (p.type === 'r_prox2' || p.type === 'r_thermo') return this.on(tagKey(p)) !== !!p.ncOut;
    if ((p.type === 'no' || p.type === 'nc') && p.inst13) return !!this.timers.get(tagKey(p))?.coil !== (p.type === 'nc');
    const v = this.on(tagKey(p));
    return PARTS[p.type].nc ? !v : v;
  }

  loadOn(tag: string): boolean {
    return (this.m.loadParts.get(tag) ?? []).some((id) => this.energized.has(id));
  }

  /**
   * EOCR 출력 릴레이가 붙어 있나: R 모드는 조작 전원이 있을 때 트립하면 붙음 (95-96 열림 · 97-98 닫힘),
   * N 모드 (Fail-safe) 는 조작 전원이 있고 정상이면 붙음 (트립 · 정전이면 떨어짐)
   */
  eocrOut(p: Part, tag: string): boolean {
    const pw = !!this.powered.get(p.id);
    const trip = !!this.act.get(tag);
    return p.failSafe ? pw && !trip : pw && trip;
  }

  /** 자동점멸기 · 인체감지 센서: 지금 어두운가 (어두울 때만 쓰지 않는 인체감지 센서는 늘 그렇다고 본다) */
  isDark(tag: string): boolean {
    const d = this.m.luxDef.get(tag);
    return !d?.dark || schedOn([d.dark], this.clock);
  }

  /** 전력량계 뒤에 지금 켜진 부하의 전력 합 (W, 정격으로) */
  kwhPower(id: string): number {
    const k = this.m.kwhMeters.find((x) => x.part.id === id);
    if (!k) return 0;
    return k.down.reduce((w, q) => w + (this.energized.has(q.id) ? loadRating(q)?.w ?? 0 : 0), 0);
  }

  /** 볼륨을 돌린다 (%, 0~100) */
  private setPot(tag: string, pct: number): boolean {
    if (!this.m.potDef.has(tag)) return false;
    const v = Math.min(100, Math.max(0, pct));
    if (this.pot.get(tag) === v) return false;
    this.pot.set(tag, v);
    return true;
  }

  /** 시뮬레이션 중 볼륨을 돌린다 */
  changePot(tag: string, pct: number): boolean {
    if (!this.setPot(tag, pct)) return false;
    this.settle();
    this.record();
    return true;
  }

  /** 인버터 아날로그 입력: 10 · 5 에 볼륨 양 끝, 2 에 와이퍼가 이어졌으면 그 비율 (0~1), 아니면 null */
  private vfdAnalog(v: CircuitModel['vfdList'][number]): number | null {
    const [a10, a2, a5] = v.ana;
    const same = (x: number, y: number) => this.root[x] === this.root[y];
    for (const [tag, d] of this.m.potDef) {
      if (!same(d.wiper, a2)) continue;
      const pct = (this.pot.get(tag) ?? d.pct0) / 100;
      if (same(d.ends[1], a10) && same(d.ends[0], a5)) return pct;
      if (same(d.ends[0], a10) && same(d.ends[1], a5)) return 1 - pct;
    }
    return null;
  }

  /** 수조의 지금 수위 (%) */
  tankLevel(tag: string): number {
    const s = this.tanks.get(tag);
    if (!s) return 0;
    if (!s.rate) return s.pv;
    const v = s.pv + s.rate * (this.t - s.since);
    return s.rate > 0 ? Math.min(s.goal, v) : Math.max(s.goal, v);
  }

  /** 수조 수위를 value (%) 로 바꾼다 (ramp ms 동안 일정하게, 0 이면 바로) */
  private setLevel(tag: string, value: number, ramp: number): boolean {
    const s = this.tanks.get(tag);
    if (!s) return false;
    value = Math.min(100, Math.max(0, value));
    s.pv = this.tankLevel(tag);
    s.since = this.t;
    if (ramp > 0 && Math.abs(value - s.pv) > 1e-6) {
      Object.assign(s, { forced: true, goal: value, rate: (value - s.pv) / ramp });
      return true;
    }
    // 바로 바꾸면 차트에 수직선이 되도록 바로 앞 (0.001 ms) 에 지금 수위를 찍어 둔다
    const tr = this.tracks.find((x) => x.key === `lv:${tag}`);
    const t0 = Math.round((this.t - 0.001) * 1000) / 1000;
    if (tr && Math.abs(value - s.pv) > 1e-6 && t0 > (tr.points[tr.points.length - 1]?.t ?? 0)) tr.points.push({ t: t0, v: Math.round(s.pv * 100) / 100 });
    Object.assign(s, { pv: value, goal: value, rate: 0, forced: false });
    return true;
  }

  /** 시뮬레이션 중 수위를 바꾼다 (수조를 눌러서) */
  changeLevel(tag: string, value: number, ramp = 0): boolean {
    if (!this.setLevel(tag, value, ramp)) return false;
    this.settle();
    this.record();
    return true;
  }

  /** 기호가 켜져 있는가 (부하면 전원이 들어옴, 아니면 동작 중) — 수조의 급수 · 배수 기기 */
  private active(tag: string): boolean {
    return this.m.loadParts.has(tag) ? this.loadOn(tag) : this.on(tag);
  }

  /** 온도 묶음의 지금 온도 (℃) */
  zoneTemp(zone: string): number {
    const s = this.zones.get(zone);
    if (!s) return 0;
    if (!s.rate) return s.pv;
    const v = s.pv + s.rate * (this.t - s.since);
    return s.rate > 0 ? Math.min(s.goal, v) : Math.max(s.goal, v);
  }

  tempView(tag: string): TempView | null {
    const d = this.m.tempDef.get(tag);
    const st = this.temps.get(tag);
    const z = d && this.zones.get(d.zone);
    if (!d || !st || !z) return null;
    return { pv: this.zoneTemp(d.zone), sv: d.sv, hot: st.hot, out: st.out, al: st.al, dir: z.rate > 0 ? 1 : z.rate < 0 ? -1 : 0, ...(d.pid ? { mv: st.mv } : {}) };
  }

  /** 온도 기기가 재는 온도를 value 로 바꾼다 (ramp ms 동안 일정하게, 0 이면 바로) */
  private setTemp(tag: string, value: number, ramp: number): boolean {
    const d = this.m.tempDef.get(tag);
    const s = d && this.zones.get(d.zone);
    if (!d || !s) return false;
    s.pv = this.zoneTemp(d.zone);
    s.since = this.t;
    if (ramp > 0 && Math.abs(value - s.pv) > 1e-6) {
      s.forced = true;
      s.goal = value;
      s.rate = (value - s.pv) / ramp;
    } else {
      // 바로 바꾸면 차트에 수직선이 되도록 바로 앞 (0.001 ms) 에 지금 온도를 찍어 둔다
      const tr = this.tracks.find((x) => x.key === `tv:${d.zone}`);
      const t0 = Math.round((this.t - 0.001) * 1000) / 1000;
      if (tr && Math.abs(value - s.pv) > 1e-6 && t0 > (tr.points[tr.points.length - 1]?.t ?? 0)) tr.points.push({ t: t0, v: Math.round(s.pv * 100) / 100 });
      s.pv = value;
      s.goal = value;
      s.rate = 0;
      s.forced = false;
    }
    return true;
  }

  /** 시뮬레이션 중 온도를 바꾼다 (온도 기기를 눌러서) */
  changeTemp(tag: string, value: number, ramp = 0): boolean {
    if (!this.setTemp(tag, value, ramp)) return false;
    this.settle();
    this.record();
    return true;
  }

  /**
   * PID 제어 주기 하나 시작: 조작량 MV = 100 / P × (편차 + 적분 / I + D × 편차 변화율), 0~100 %.
   * 주기 T 중 MV % 만큼 출력을 켜 둔다 (릴레이 · SSR 시간 비례). 적분은 MV 가 0~100 % 를 넘거나 편차가 비례대 밖일 때 더하지 않는다 (와인드업 방지)
   */
  private pidCycle(d: TempDef, st: TempState, pv: number): void {
    const P = d.pid!;
    const cyc = P.cycle * 1000;
    const e = d.cool ? pv - d.sv : d.sv - pv;
    // 편차 변화율 (℃/s): 지난 주기 동안의 평균 기울기 (주기 안의 켜짐 · 꺼짐 기울기에 흔들리지 않게)
    const slope = st.lastPv === null ? 0 : (pv - st.lastPv) / P.cycle;
    const de = d.cool ? slope : -slope;
    const mvOf = (integ: number) => (100 / P.pb) * (e + (P.ti > 0 ? integ / P.ti : 0) + P.td * de);
    let integ = P.ti > 0 ? Math.max(0, Math.min(P.pb * P.ti, st.integ + e * P.cycle)) : 0;
    const raw = mvOf(integ);
    // 와인드업 방지: 출력이 0~100 % 를 넘거나, 편차가 비례대 밖 (아직 멀리 떨어짐) 이면 적분을 쌓지 않는다
    if ((raw > 100 && e > 0) || (raw < 0 && e < 0) || Math.abs(e) > P.pb) integ = Math.min(st.integ, P.ti > 0 ? P.pb * P.ti : 0);
    const mv = Math.max(0, Math.min(100, mvOf(integ)));
    let on = (mv / 100) * cyc;
    if (on < 1) on = 0;
    if (on > cyc - 1) on = cyc;
    Object.assign(st, { integ, lastPv: pv, mv: Math.round(mv * 10) / 10, pidOn: on > 0, cycleAt: this.t + cyc, offAt: on > 0 && on < cyc ? this.t + on : null });
  }

  /** 급수 · 배수 기기 상태에 따라 수위가 향하는 곳과 속도를 다시 정한다. 넘치거나 · 물 없이 배수하면 알린다 */
  private retargetTanks(): void {
    for (const [tag, s] of this.tanks) {
      const d = this.m.tankDef.get(tag)!;
      const fill = !!d.fill && this.active(d.fill);
      const drain = !!d.drain && this.active(d.drain);
      const pv = this.tankLevel(tag);
      if (fill && pv >= 100 - 1e-6) this.warn(`${formatTime(this.t, 's')}: ${d.label} 이(가) 가득 찼는데 급수 (${this.m.label(d.fill)}) 가 계속됩니다 (넘침). 상한 전극 E1 · 플로트리스 릴레이 결선을 확인하세요`, `overflow:${tag}`);
      if (drain && pv <= 1e-6) this.warn(`${formatTime(this.t, 's')}: ${d.label} 이(가) 비었는데 배수 (${this.m.label(d.drain)}) 가 계속됩니다 (펌프 공운전)`, `dry:${tag}`);
      if (s.forced) continue;
      s.pv = pv;
      s.since = this.t;
      const r = ((fill ? d.fillRate : 0) - (drain ? d.drainRate : 0) - d.useRate) / 1000;
      s.goal = r > 0 ? 100 : r < 0 ? 0 : pv;
      s.rate = Math.abs(s.goal - pv) > 1e-6 ? r : 0;
    }
  }

  /** 부하 (히터 · 팬) 상태에 따라 온도가 향하는 곳과 속도를 다시 정한다 */
  private retarget(): void {
    this.retargetTanks();
    for (const [z, s] of this.zones) {
      const d = this.m.tempZones.get(z)!;
      // 가열 부하가 켜졌거나, 식히는 부하 (팬) 가 꺼졌으면 최고 온도 쪽으로. 지연 시간이 있으면 그만큼 늦게
      // (조작 순서로 온도를 바꾸는 중에도 부하가 켜고 꺼진 것은 기록해 둔다)
      if (d.load) {
        const want = this.loadOn(d.load) !== d.loadCool;
        if (want !== s.cmd) {
          s.cmd = want;
          if (d.lag > 0) s.queue.push({ at: this.t + d.lag, heat: want });
        }
        if (d.lag <= 0) s.heat = want;
      }
      if (s.forced) continue;
      s.pv = this.zoneTemp(z);
      s.since = this.t;
      if (!d.load) {
        s.rate = 0;
        s.goal = s.pv;
        continue;
      }
      const heating = s.heat;
      s.goal = heating ? d.tmax : d.amb;
      s.rate = s.pv < s.goal - 1e-6 ? d.rise / 1000 : s.pv > s.goal + 1e-6 ? -d.fall / 1000 : 0;
    }
  }

  /** PLC 디바이스 값 (래더 모니터): PLC 가 없으면 null */
  plcBit(dev: string): boolean | null {
    if (!this.rt) return null;
    try {
      return this.rt.readBit(dev);
    } catch {
      return null;
    }
  }

  timerView(tag: string): TimerView | null {
    const st = this.timers.get(tag);
    const def = this.m.timerDef.get(tag);
    if (!st || !def) return null;
    const pending = def.mode === 'on' ? st.coil && !st.out : def.mode === 'flicker' ? st.coil : def.mode === 'interval' ? st.coil && st.out : !st.coil && st.out;
    return { coil: st.coil, out: st.out, elapsed: pending ? this.t - st.since : null, preset: timerSpan(def, st.out) };
  }

  cylPos(tag: string): number {
    return this.cyl.get(tag)?.pos ?? 0;
  }

  // ───────────── 조작 ─────────────

  setAct(tag: string, on: boolean): boolean {
    const k = this.m.tagKind.get(tag);
    if (k !== 'operator' && k !== 'thr') return false;
    if (this.m.sel3.has(tag)) return this.setPos(tag, on ? 1 : 0);
    if ((this.act.get(tag) ?? false) === on) return false;
    this.act.set(tag, on);
    this.settle();
    this.record();
    return true;
  }

  /** 3단 셀렉터를 돌린다 (-1 왼쪽, 0 가운데, 1 오른쪽) */
  setPos(tag: string, pos: -1 | 0 | 1): boolean {
    if (!this.m.sel3.has(tag)) return pos === 0 ? this.setAct(tag, false) : this.setAct(tag, true);
    if ((this.sel.get(tag) ?? 0) === pos) return false;
    this.sel.set(tag, pos);
    this.act.set(tag, pos !== 0);
    this.settle();
    this.record();
    return true;
  }

  /** 같은 순간의 조작을 한꺼번에 바꾸고 한 번만 자리 잡는다 (두 버튼을 동시에 누름 · 뗌) */
  applyAll(list: { tag: string; on: boolean; pos?: -1 | 0 | 1; temp?: number; level?: number; set?: number; ramp?: number; leak?: number | null }[]): void {
    let changed = false;
    for (const e of list) {
      if (e.set !== undefined) {
        changed = this.setPot(e.tag, e.set) || changed;
        continue;
      }
      if (e.level !== undefined) {
        changed = this.setLevel(e.tag, e.level, e.ramp ?? 0) || changed;
        continue;
      }
      if (e.leak !== undefined) {
        if (!this.m.faultDev.has(e.tag)) continue;
        if (e.leak === null) {
          if (!this.faults.delete(e.tag)) continue;
          this.faultView.delete(e.tag);
        } else if (this.faults.get(e.tag) === e.leak) continue;
        else this.faults.set(e.tag, Math.max(0, e.leak));
        changed = true;
        continue;
      }
      if (e.temp !== undefined) {
        changed = this.setTemp(e.tag, e.temp, e.ramp ?? 0) || changed;
        continue;
      }
      if (this.m.sel3.has(e.tag)) {
        const pos = e.pos ?? (e.on ? 1 : 0);
        if ((this.sel.get(e.tag) ?? 0) === pos) continue;
        this.sel.set(e.tag, pos);
        this.act.set(e.tag, pos !== 0);
        changed = true;
      } else {
        const on = e.pos !== undefined ? e.pos !== 0 : e.on;
        if ((this.act.get(e.tag) ?? false) === on) continue;
        this.act.set(e.tag, on);
        changed = true;
      }
    }
    if (!changed) return;
    this.settle();
    this.record();
  }

  /** 기기에 누전을 일으키거나 (절연 저항 Ω, 0 = 완전 지락) 없앤다 (null) */
  setLeak(tag: string, rf: number | null): boolean {
    if (!this.m.faultDev.has(tag)) return false;
    if (rf === null ? !this.faults.has(tag) : this.faults.get(tag) === rf) return false;
    if (rf === null) {
      this.faults.delete(tag);
      this.faultView.delete(tag);
    } else this.faults.set(tag, Math.max(0, rf));
    this.settle();
    this.record();
    return true;
  }

  /** 누전 중인 기기마다 지락 전류를 계산하고, 끊는 차단기가 있으면 끊는다 (끊었으면 true) */
  private faultStep(): boolean {
    const cfg = earthingOf(this.m.circuit);
    this.faultAdj ??= conductorGraph(this.m.conductors);
    const src = phaseSources(this.m);
    let tripped = false;
    const activeTrips = new Set<string>();
    for (const [tag, rf] of this.faults) {
      const d = this.m.faultDev.get(tag)!;
      const earthed = d.pe === null ? !REAL.has(d.part.type) : this.netPole[d.pe] === 'PE' || (this.x2Earthed && this.netPole[d.pe] === 'X2');
      // 전압이 걸린 충전부에서 전원 쪽으로 (지금 닫힌 접점만)
      const live = d.live.filter((n) => {
        const p = this.netPole[n];
        return p === 'L1' || p === 'L2' || p === 'L3';
      });
      const path = live.length ? feedPath(this.faultAdj, live, src, (k) => this.conductorClosed(k)) : null;
      const r = earthFault(path ? phaseVolt(this.m.circuit, path.phase) : 0, earthed, rf, cfg, path?.protectors ?? []);
      this.faultView.set(tag, r);
      if (r.u0 <= 0) continue;
      const key = `fault:${tag}:${rf}:${r.trip?.part.id ?? ''}:${earthed}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        const text = faultText(this.m.label(tag), r, cfg);
        this.faultLog.push({ t: this.t, tag, text, level: r.level });
        this.warnings.push(`${formatTime(this.t, 's')}: ${text}`);
      }
      if (r.trip) {
        const bt = tagKey(r.trip.part);
        activeTrips.add(bt);
        // 끊는 데 걸리는 시간 동안은 지락 전류가 흐른다 (차트에 보이게). 시작할 때 (boot) 는 바로
        if (this.act.get(bt) !== false && !this.tripAt.has(bt)) {
          if (this.boot) {
            this.act.set(bt, false);
            tripped = true;
          } else this.tripAt.set(bt, this.t + (r.trip.why === 'rcd' ? 30 : 10));
        }
      }
    }
    for (const bt of [...this.tripAt.keys()]) {
      if (!activeTrips.has(bt)) this.tripAt.delete(bt);
    }
    return tripped;
  }

  selPos(tag: string): -1 | 0 | 1 {
    return this.sel.get(tag) ?? 0;
  }

  // ───────────── 계산 ─────────────

  private warn(msg: string, key = msg): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warnings.push(msg);
  }

  /** 이 접점 (극) 이 지금 통하는가 */
  conductorClosed(c: Conductor): boolean {
    if (c.sel !== undefined) return (this.sel.get(c.tag) ?? 0) === c.sel;
    if (c.al) return !!this.temps.get(c.tag)?.al;
    if (c.lux) return !!this.lux.get(c.tag)?.out;
    if (c.eocr) {
      const on = this.eocrOut(c.part, c.tag);
      return c.eocr === 'a' ? on : !on;
    }
    if (c.wet !== undefined) {
      // 전극 끝에 딱 닿은 순간: 오르는 중이면 잠김, 내리는 중이면 떨어짐 (그 순간이 사건이 되게)
      const lv = this.tankLevel(c.tag);
      return (this.tanks.get(c.tag)?.rate ?? 0) < 0 ? lv > c.wet + 1e-6 : lv >= c.wet - 1e-6;
    }
    const closed = c.plcOut !== undefined ? !!this.plcOut.get(c.part.id)?.[c.plcOut] && this.plcRunning(c.part.id) : c.always || (c.inst ? !!this.timers.get(c.tag)?.coil : this.on(c.tag)) !== c.nc;
    return closed && !(c.power && !this.powered.get(c.power));
  }

  private evaluate(): void {
    const n = this.m.net.count;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const sources = [...this.m.sources];
    for (const s of this.m.smpsList) {
      if (!this.powered.get(s.part.id)) continue;
      sources.push({ net: s.outP, id: '+24V' }, { net: s.outM, id: '0V' });
    }
    for (const t of this.m.trList) {
      if (!this.powered.get(t.part.id)) continue;
      ['L1', 'L2', 'L3'].forEach((id, k) => poleLive(this.m.circuit, id) && sources.push({ net: t.x[k], id }));
      if (poleLive(this.m.circuit, 'N')) sources.push({ net: t.x0, id: 'N' });
    }
    // 제어용 변압기: 1차에 전압이 걸리면 2차 X1 · X2 가 따로인 계통의 전원
    for (const t of this.m.ctrList) {
      if (!this.powered.get(t.part.id)) continue;
      sources.push({ net: t.x[0], id: 'X1' }, { net: t.x[1], id: 'X2' });
    }
    // 인버터가 돌고 있으면 출력 U V W 가 3상 (역회전은 V · W 가 바뀜). 입력이 단상이어도 출력은 3상
    for (const v of this.m.vfdList) {
      const st = this.vfd.get(v.part.id)!;
      if (!this.vfdRunning(v.part.id)) continue;
      const ph = st.dir > 0 ? ['L1', 'L2', 'L3'] : ['L1', 'L3', 'L2'];
      v.uvw.forEach((net, k) => sources.push({ net, id: ph[k] }));
    }
    const join = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    const dc2: Conductor[] = [];
    for (const c of this.m.conductors) {
      if (!this.conductorClosed(c)) continue;
      if (c.dc2) dc2.push(c);
      else join(c.a, c.b);
    }
    // 직류 2선식 센서: 나머지를 다 이은 뒤 극성을 보고 (갈색이 0V 쪽 · 파랑이 + 쪽이면 거꾸로라 켜지지 않음) 잇는다
    for (let changed = dc2.length > 0; changed; ) {
      changed = false;
      const at = new Map<number, Set<string>>();
      for (const s of sources) at.set(find(s.net), (at.get(find(s.net)) ?? new Set<string>()).add(s.id));
      for (let i = dc2.length - 1; i >= 0; i--) {
        const c = dc2[i];
        const bn = at.get(find(c.a)) ?? new Set<string>();
        const bu = at.get(find(c.b)) ?? new Set<string>();
        if ((bu.has('+24V') && !bn.has('+24V')) || (bn.has('0V') && !bu.has('0V'))) continue;
        join(c.a, c.b);
        dc2.splice(i, 1);
        changed = true;
      }
    }
    const poles = new Map<number, Set<string>>();
    for (const s of sources) {
      const r = find(s.net);
      const set = poles.get(r) ?? new Set<string>();
      set.add(s.id);
      poles.set(r, set);
    }
    this.shorted = false;
    this.x2Earthed = false;
    const groupPole = new Map<number, string>();
    for (const [r, set] of poles) {
      // 제어용 변압기 2차 한쪽 (X2) 접지: PE 와 이어도 단락이 아니다 (그 묶음은 X2, 외함 접지로도 본다)
      if (set.size === 2 && set.has('X2') && set.has('PE')) {
        groupPole.set(r, 'X2');
        this.x2Earthed = true;
        continue;
      }
      if (set.size > 1) {
        groupPole.set(r, 'short');
        this.shorted = true;
        this.warn(`${formatTime(this.t, 's')}: 단락 - ${[...set].join(', ')} 이(가) 바로 이어졌습니다`, `short:${[...set].sort().join()}`);
      } else groupPole.set(r, [...set][0]);
    }
    this.netPole = Array.from({ length: n }, (_, i) => groupPole.get(find(i)) ?? null);
    this.root = Int32Array.from({ length: n }, (_, i) => find(i));

    this.energized.clear();
    this.motorIssues = [];
    this.motorMode.clear();
    this.motorDir.clear();
    this.openPhase.clear();
    const live = (net: number | undefined) => {
      const p = net === undefined ? null : this.netPole[net];
      return p && p !== 'short' ? p : null;
    };
    for (const p of this.m.loads) {
      const def = PARTS[p.type];
      let nets = def.pins.map((_, i) => this.m.net.pinNet.get(`${p.id}:${i}`));
      const lp = def.selfCoil ?? def.loadPins;
      if (lp) nets = lp.map((i) => nets[i]);
      if (p.type === 'r_motor6') {
        // 6단자 전동기: 권선 U1-U2 · V1-V2 · W1-W2. 한쪽 끝 (U1 V1 W1) 에 세 상이 닿고,
        // 반대쪽 끝이 한데 묶이면 Y 결선, 저마다 다른 상에 닿으면 Δ 결선으로 돈다
        const idx = nets.slice(0, 3).map((x) => ['L1', 'L2', 'L3'].indexOf(live(x) ?? ''));
        if (new Set(idx.filter((i) => i >= 0)).size === 3) {
          const far = [nets[4], nets[5], nets[3]]; // U2 V2 W2
          const star = far.every((x) => x !== undefined) && find(far[0]!) === find(far[1]!) && find(far[1]!) === find(far[2]!) && !live(far[0]);
          const delta = far.every((x, k) => {
            const f = ['L1', 'L2', 'L3'].indexOf(live(x) ?? '');
            return f >= 0 && f !== idx[k];
          });
          if (star || delta) {
            this.energized.add(p.id);
            this.motorDir.set(p.id, (idx[1] - idx[0] + 3) % 3 === 1 ? 1 : -1);
            this.motorMode.set(p.id, star ? 'Y' : 'D');
          }
        } else if (new Set(idx.filter((i) => i >= 0)).size === 2) {
          this.openPhase.add(p.id);
          this.warn(`${p.tag || 'M'}: 결상 - 두 상만 이어져서 돌지 않습니다`, `open:${p.id}`);
        }
        continue;
      }
      if (p.type === 'r_motor2s') {
        // 2단 속도 (다알란더): 1U 1V 1W 에 세 상 (2U 2V 2W 는 떠 있음) = 저속, 2U 2V 2W 에 세 상 + 1U 1V 1W 를 한데 묶음 = 고속
        const ph = (x: number | undefined) => ['L1', 'L2', 'L3'].indexOf(live(x) ?? '');
        const lo = nets.slice(0, 3).map(ph);
        const hi = nets.slice(3, 6).map(ph);
        const three = (a: number[]) => new Set(a.filter((i) => i >= 0)).size === 3;
        const none = (a: number[]) => a.every((i) => i < 0);
        const tied = (ns: (number | undefined)[]) => ns.every((x) => x !== undefined) && find(ns[0]!) === find(ns[1]!) && find(ns[1]!) === find(ns[2]!) && !live(ns[0]);
        const dirOf = (a: number[]) => ((a[1] - a[0] + 3) % 3 === 1 ? 1 : -1) as 1 | -1;
        const tag = p.tag || 'M';
        if (three(lo) && none(hi)) {
          this.energized.add(p.id);
          this.motorDir.set(p.id, dirOf(lo));
          this.motorMode.set(p.id, 'L');
        } else if (three(hi) && none(lo) && tied(nets.slice(0, 3))) {
          this.energized.add(p.id);
          this.motorDir.set(p.id, dirOf(hi));
          this.motorMode.set(p.id, 'H');
        } else if (three(hi) && none(lo)) this.motorIssues.push([`${formatTime(this.t, 's')}: ${tag}: 고속 (2U 2V 2W) 에 전원이 들어왔는데 1U 1V 1W 가 한데 묶이지 않아 돌지 않습니다 (고속은 YY 결선)`, `dahl1:${p.id}`]);
        else if (!none(lo) && !none(hi)) this.motorIssues.push([`${formatTime(this.t, 's')}: ${tag}: 저속 (1U 1V 1W) 과 고속 (2U 2V 2W) 에 함께 전원이 들어갔습니다 (권선 단락). 저속 · 고속 접촉기 인터록을 확인하세요`, `dahl2:${p.id}`]);
        else if (new Set(lo.filter((i) => i >= 0)).size === 2 || new Set(hi.filter((i) => i >= 0)).size === 2) {
          this.openPhase.add(p.id);
          this.warn(`${tag}: 결상 - 두 상만 이어져서 돌지 않습니다`, `open:${p.id}`);
        }
        continue;
      }
      if (p.type === 'r_motor1') {
        // 단상 가역 모터: C-A 에 전원이면 정회전, C-B 면 역회전 (콘덴서가 다른 쪽 권선을 돌림). A · B 에 함께 전원이면 돌지 않음
        const [c0, a0, b0] = nets.slice(0, 3).map(live);
        const pair = (x: string | null, y: string | null) => !!x && !!y && x !== y && POLE_SYSTEM[x] === POLE_SYSTEM[y];
        if (pair(c0, a0) && !b0) {
          this.energized.add(p.id);
          this.motorDir.set(p.id, 1);
        } else if (pair(c0, b0) && !a0) {
          this.energized.add(p.id);
          this.motorDir.set(p.id, -1);
        } else if (pair(c0, a0) && pair(c0, b0)) this.motorIssues.push([`${formatTime(this.t, 's')}: ${p.tag || 'M'}: A · B 에 함께 전원이 들어가 돌지 않습니다 (정 · 역 동시, 콘덴서 단락). 정 · 역 인터록을 확인하세요`, `rev1:${p.id}`]);
        continue;
      }
      if (p.type === 'motor3' || p.type === 'r_motor3' || p.type === 'r_load3') {
        const ph = nets.slice(0, 3).map(live);
        const idx = ph.map((x) => (x === 'L1' ? 0 : x === 'L2' ? 1 : x === 'L3' ? 2 : -1));
        const distinct = new Set(idx.filter((i) => i >= 0));
        if (distinct.size === 3) {
          this.energized.add(p.id);
          const [u, v] = idx;
          this.motorDir.set(p.id, (v - u + 3) % 3 === 1 ? 1 : -1);
        } else if (distinct.size === 2) {
          this.openPhase.add(p.id);
          this.warn(p.type === 'r_load3' ? `${p.tag || 'LD'}: 결상 - 두 상만 이어졌습니다` : `${p.tag || 'M'}: 결상 - 두 상만 이어져서 돌지 않습니다`, `open:${p.id}`);
        }
        continue;
      }
      const a = live(nets[0]);
      const b = live(nets[1]);
      // SSR 입력 · 실물 PLC · HMI 는 직류 극성이 있다 (+24V / 0V)
      if ((p.type === 'r_ssr' || p.type === 'r_plc' || p.type === 'r_hmi') && !(a === '+24V' && b === '0V')) continue;
      // 직류 전동기는 직류에서만 돈다 (극성으로 방향)
      if (p.type === 'r_dcmotor' && (POLE_SYSTEM[a ?? ''] !== 'dc' || POLE_SYSTEM[b ?? ''] !== 'dc')) continue;
      if (a && b && a !== b && POLE_SYSTEM[a] === POLE_SYSTEM[b]) {
        this.energized.add(p.id);
        // 직류 전동기만 극성으로 방향이 바뀐다
        if (p.type === 'motor' || p.type === 'r_dcmotor') this.motorDir.set(p.id, a === '0V' ? -1 : 1);
      }
    }
    // 경광등: 공통과 그 단 사이에 같은 계통의 서로 다른 극이 걸리면 켜진다
    for (const tw of this.m.towers) {
      const c0 = live(tw.com);
      this.towerOn.set(
        tw.part.id,
        tw.tiers.map((n) => {
          const x = live(n);
          return !!c0 && !!x && c0 !== x && POLE_SYSTEM[c0] === POLE_SYSTEM[x];
        }),
      );
    }
  }

  /** 코일·타이머·실린더 하나를 바꾸면 true */
  /** 릴레이 동작 시간이 있으면 바로 바꾸지 않고 예약한다. 바꿨으면 true */
  /** 1초 안에 10번 넘게 붙었다 떨어지면 채터링으로 알린다 (자기 b접점으로 자기를 끊는 회로 등) */
  private chatterCheck(key: string): boolean {
    if (this.warned.has(`chatter:${key}`)) return false;
    const list = this.flipLog.get(key) ?? [];
    list.push(this.t);
    while (list.length && list[0] < this.t - 1000 - EPS) list.shift();
    this.flipLog.set(key, list);
    if (list.length < 10) return false;
    this.warned.add(`chatter:${key}`);
    this.flipLog.delete(key);
    return true;
  }

  private delayed(key: string, want: boolean, cur: boolean): boolean {
    if (this.m.relayMs <= 0 || this.boot) return false;
    const pd = this.pending.get(key);
    if (want === cur) this.pending.delete(key);
    else if (!pd || pd.want !== want) this.pending.set(key, { want, at: this.t + this.m.relayMs });
    return true;
  }

  private setTimerCoil(tag: string, want: boolean): void {
    const st = this.timers.get(tag)!;
    const def = this.m.timerDef.get(tag)!;
    st.coil = want;
    st.since = this.t;
    if (def.mode === 'on') {
      if (!want) st.out = false;
      else if (def.preset <= 0) st.out = true;
    } else if (def.mode === 'flicker') st.out = want;
    // 인터벌 (원샷): 코일이 들어오면 바로 ON, 설정 시간 뒤 OFF (코일이 들어와 있어도). 코일이 빠지면 OFF
    else if (def.mode === 'interval') st.out = want && def.preset > 0;
    else if (want) st.out = true;
    else if (def.preset <= 0) st.out = false;
  }

  /** 인버터 출력 주파수 (Hz) 지금 */
  vfdHz(id: string): number {
    const s = this.vfd.get(id);
    if (!s) return 0;
    if (!s.rate) return s.pv;
    const v = s.pv + s.rate * (this.t - s.since);
    return s.rate > 0 ? Math.min(s.target, v) : Math.max(s.target, v);
  }

  /** 인버터가 출력을 내는가 (방향이 있고 주파수가 0 보다 크거나 오르는 중) */
  vfdRunning(id: string): boolean {
    const s = this.vfd.get(id);
    return !!s && s.dir !== 0 && (this.vfdHz(id) > 1e-9 || s.rate > 0);
  }

  /** 그림에 쓸 인버터 상태 */
  vfdView(id: string): { hz: number; dir: 1 | -1 | 0; run: boolean; trip: boolean; powered: boolean } | null {
    const v = this.m.vfdList.find((x) => x.part.id === id);
    const s = this.vfd.get(id);
    if (!v || !s) return null;
    return { hz: Math.round(this.vfdHz(id) * 10) / 10, dir: s.dir, run: this.vfdRunning(id), trip: !!this.act.get(v.tag), powered: !!this.powered.get(id) };
  }

  /** 코일 상태를 바꾼다. 임펄스 릴레이는 붙는 순간마다 접점을 뒤집는다 */
  private setCoil(tag: string, want: boolean): void {
    if (want && !this.coilOn.get(tag) && this.m.impTags.has(tag)) this.latch.set(tag, !this.latch.get(tag));
    this.coilOn.set(tag, want);
  }

  private stepOnce(): boolean {
    for (const [tag, ids] of this.m.coilParts) {
      const want = ids.some((id) => this.energized.has(id));
      const cur = this.coilOn.get(tag) ?? false;
      if (this.delayed(`c:${tag}`, want, cur)) continue;
      if (want !== cur) {
        this.setCoil(tag, want);
        return true;
      }
    }
    for (const [tag, ids] of this.m.timerParts) {
      const want = ids.some((id) => this.energized.has(id));
      const st = this.timers.get(tag)!;
      if (this.delayed(`t:${tag}`, want, st.coil)) continue;
      if (want === st.coil) continue;
      this.setTimerCoil(tag, want);
      return true;
    }
    // 타임 스위치: 시계 전원, 다이얼 위치에 따른 접점
    for (const [tag, d] of this.m.tswDef) {
      const st = this.tsw.get(tag)!;
      const run = powerBetween(this.netPole[d.l], this.netPole[d.n]);
      if (run !== st.run) {
        st.run = run;
        return true;
      }
      const out = schedOn(d.sched, st.dial);
      if (out !== st.out) {
        st.out = out;
        return true;
      }
    }
    // 자동점멸기: 전원이 있고 어둡거나 (설정한 어두운 시간) 손으로 가리면 L → LOAD.
    // 인체감지 센서: 전원이 있고 감지하면 (어두울 때만이면 어두운 시간에) 켜고, 감지가 끝난 뒤 유지 시간이 지나면 끔 (다시 감지하면 처음부터)
    for (const [tag, d] of this.m.luxDef) {
      const st = this.lux.get(tag)!;
      const run = powerBetween(this.netPole[d.l], this.netPole[d.n]);
      if (run !== st.run) {
        st.run = run;
        return true;
      }
      const dark = this.isDark(tag);
      const act = !!this.act.get(tag);
      let want = st.out;
      if (!run) {
        want = false;
        st.offAt = null;
      } else if (d.kind === 'photo') want = dark || act;
      else if (act && dark) {
        want = true;
        st.offAt = null;
      } else if (st.out) {
        if (st.offAt === null) st.offAt = this.t + d.hold;
        if (this.t >= st.offAt - 1e-6) {
          want = false;
          st.offAt = null;
        }
      }
      if (want !== st.out) {
        st.out = want;
        return true;
      }
    }
    // 온도 기기: 설정 온도에 닿으면 동작, 히스테리시스만큼 내려가야 되돌아감. 온도 조절기는 전원 (A1 · A2) 이 있어야 출력
    for (const [tag, d] of this.m.tempDef) {
      const st = this.temps.get(tag)!;
      const pv = this.zoneTemp(d.zone);
      const hot = st.hot ? pv > d.sv - d.hys + 1e-6 : pv >= d.sv - 1e-6;
      const alHot = d.alarm !== null && (st.alHot ? pv > d.alarm - d.hys + 1e-6 : pv >= d.alarm - 1e-6);
      const pw = !d.tc || this.energized.has(d.part.id);
      let out: boolean;
      if (d.pid) {
        // PID (시간 비례): 제어 주기마다 조작량을 계산해 그 비율만큼 켜 둔다. 전원 · 센서가 없으면 처음부터
        const run = pw && d.sensorOk;
        if (!run) Object.assign(st, { pidOn: false, cycleAt: null, offAt: null, integ: 0, lastPv: null, mv: 0 });
        else if (st.cycleAt === null || this.t >= st.cycleAt - EPS) this.pidCycle(d, st, pv);
        else if (st.offAt !== null && this.t >= st.offAt - EPS) Object.assign(st, { pidOn: false, offAt: null });
        out = run && st.pidOn;
      } else out = d.tc ? pw && d.sensorOk && (d.cool ? hot : !hot) : hot;
      const al = d.tc && pw && alHot;
      if (hot !== st.hot || alHot !== st.alHot || out !== st.out || al !== st.al) {
        Object.assign(st, { hot, alHot, out, al });
        return true;
      }
    }
    // 카운터: 전원 (A1 · A2) 이 있을 때 CP 가 COM 과 이어지는 순간마다 하나씩 센다. RST 가 이어지면 0 으로
    for (const [tag, d] of this.m.counterDef) {
      const st = this.counters.get(tag)!;
      const pw = this.energized.has(d.part.id);
      const cp = this.root[d.cp] === this.root[d.com];
      const rst = this.root[d.rst] === this.root[d.com];
      if (rst !== st.rst) {
        st.rst = rst;
        if (rst && pw) st.n = 0;
        return true;
      }
      if (cp !== st.cp) {
        st.cp = cp;
        if (cp && pw && !rst) st.n = Math.min(999999, st.n + 1);
        return true;
      }
      if (rst && pw && st.n !== 0) {
        st.n = 0;
        return true;
      }
      const out = pw && st.n >= d.preset;
      if (out !== st.out) {
        st.out = out;
        return true;
      }
    }
    // 플로트리스 릴레이: 전원 (S1 · S2) 이 있을 때 E1 이 E3 과 물로 통하면 켜지고, E2 가 E3 과 통하는 동안 유지
    for (const [tag, d] of this.m.flrDef) {
      const cur = this.flr.get(tag) ?? false;
      const pw = this.energized.has(d.part.id);
      const wet = (n: number) => this.root[n] === this.root[d.e[2]];
      const want = pw && (wet(d.e[0]) || (cur && wet(d.e[1])));
      if (want !== cur) {
        this.flr.set(tag, want);
        return true;
      }
    }
    // EOCR 조작 전원 (A1 · A2)
    for (const p of this.m.eocrs) {
      const want = this.energized.has(p.id);
      if (want !== (this.powered.get(p.id) ?? false)) {
        this.powered.set(p.id, want);
        return true;
      }
    }
    // 제어용 변압기: 1차 H1 · H2 에 같은 계통의 서로 다른 두 극 (L-L · L-N)
    for (const t of this.m.ctrList) {
      const want = powerBetween(this.netPole[t.h[0]], this.netPole[t.h[1]]);
      if (want !== (this.powered.get(t.part.id) ?? false)) {
        this.powered.set(t.part.id, want);
        return true;
      }
    }
    // 3선식 센서·SMPS 전원
    for (const s of this.m.proxs) {
      const want = powerBetween(this.netPole[s.bn], this.netPole[s.bu], true);
      if (want !== (this.powered.get(s.part.id) ?? false)) {
        this.powered.set(s.part.id, want);
        return true;
      }
    }
    for (const s of this.m.smpsList) {
      const want = powerBetween(this.netPole[s.inL], this.netPole[s.inN]);
      if (want !== (this.powered.get(s.part.id) ?? false)) {
        this.powered.set(s.part.id, want);
        return true;
      }
    }
    // 실물 PLC · HMI: + 에 +24V, − 에 0V (거꾸로면 안 켜짐)
    for (const b of this.m.plcs) {
      if (!b.power) continue;
      const want = this.netPole[b.power[0]] === '+24V' && this.netPole[b.power[1]] === '0V';
      if (want !== (this.powered.get(b.part.id) ?? false)) {
        this.powered.set(b.part.id, want);
        if (!want) this.plcOut.set(b.part.id, b.outDev.map(() => false));
        return true;
      }
    }
    for (const h of this.m.hmis) {
      const want = this.netPole[h.plus] === '+24V' && this.netPole[h.minus] === '0V';
      if (want !== (this.powered.get(h.part.id) ?? false)) {
        this.powered.set(h.part.id, want);
        return true;
      }
    }
    // 변압기: 1차에 특고압 세 상이 서로 다르게 닿아야 2차에 전압이 나온다
    for (const t of this.m.trList) {
      const ph = t.h.map((n) => this.netPole[n]);
      const want = ph.every((x) => x === 'H1' || x === 'H2' || x === 'H3') && new Set(ph).size === 3;
      if (want !== (this.powered.get(t.part.id) ?? false)) {
        this.powered.set(t.part.id, want);
        return true;
      }
    }
    // 인버터: 전원 (R S T 세 상, 단상은 R S) · 고장 · 운전 입력 (STF / STR 이 SD 와 이어짐) 으로 목표 주파수와 방향을 정하고 가 · 감속
    for (const v of this.m.vfdList) {
      const id = v.part.id;
      const ph = v.rst.map((n) => this.netPole[n]);
      const pw = v.part.ph1 ? powerBetween(ph[0], ph[1]) : ph.every((x) => x === 'L1' || x === 'L2' || x === 'L3') && new Set(ph).size === 3;
      if (pw !== (this.powered.get(id) ?? false)) {
        this.powered.set(id, pw);
        return true;
      }
      const st = this.vfd.get(id)!;
      const f = this.vfdHz(id);
      const trip = !!this.act.get(v.tag);
      // 전원이 끊기거나 고장이면 출력을 바로 끊는다 (전동기는 관성으로 멈춤)
      if (!pw || trip) {
        if (st.dir !== 0 || f > 1e-9 || st.rate) {
          // 차트에 수직으로 떨어지게 바로 앞 (0.001 ms) 에 지금 주파수를 찍어 둔다
          const tr = this.tracks.find((x) => x.key === `hz:${v.tag}`);
          const t0 = Math.round((this.t - 0.001) * 1000) / 1000;
          if (tr && f > 1e-9 && t0 > (tr.points[tr.points.length - 1]?.t ?? 0)) tr.points.push({ t: t0, v: Math.round(f * 10) / 10 });
          Object.assign(st, { pv: 0, since: this.t, rate: 0, target: 0, dir: 0 });
          return true;
        }
        continue;
      }
      const on = (n: number) => this.root[n] === this.root[v.sd];
      const [stf, str, rh, rm, rl] = v.ins.map(on);
      const cmd: 1 | -1 | 0 = stf && !str ? 1 : str && !stf ? -1 : 0;
      const s = vfdSetting(v.part);
      // 다단속 (RH · RM · RL) 이 먼저, 없으면 볼륨 (10 · 2 · 5: 0 ~ 기본 주파수), 그것도 없으면 기본 주파수
      const ana = rh || rm || rl ? null : this.vfdAnalog(v);
      const preset = rh ? s.hzH : rm ? s.hzM : rl ? s.hzL : ana !== null ? Math.round(ana * s.hz * 100) / 100 : s.hz;
      let dir = st.dir;
      let target = 0;
      if (f <= 1e-9 && !(st.rate > 0)) {
        // 멈춰 있으면 바로 새 방향으로
        dir = cmd;
        target = cmd ? preset : 0;
      } else if (cmd !== 0 && cmd === dir) target = preset;
      // (cmd 가 0 이거나 반대 방향이면 먼저 0 까지 감속)
      const rate = target > f + 1e-9 ? s.up : target < f - 1e-9 ? -s.down : 0;
      if (dir !== st.dir || Math.abs(target - st.target) > 1e-9 || Math.sign(rate) !== Math.sign(st.rate)) {
        Object.assign(st, { pv: f, since: this.t, rate, target, dir });
        return true;
      }
    }
    // 밸브 위치 (양솔은 마지막 위치 유지, 5/3 은 둘 다 꺼지면 가운데)
    for (const v of this.m.valves) {
      const a = !!v.solA && this.loadOn(v.solA);
      const b = !!v.solB && this.loadOn(v.solB);
      const cur = this.valvePos.get(v.part.id)!;
      let pos = cur;
      if (v.part.type === 'v32' || v.part.type === 'v52') pos = a ? 'a' : 'b';
      else if (a && !b) pos = 'a';
      else if (b && !a) pos = 'b';
      else if (v.part.type === 'v53' && !a && !b) pos = 'c';
      this.valvePos.set(v.part.id, pos);
    }
    const groupOf = this.evaluateAir();
    let jumped = false;
    for (const [tag, def] of this.m.cylDef) {
      const st = this.cyl.get(tag)!;
      let target = st.target;
      const ports = this.m.cylPorts.get(tag);
      if (ports && (ports.capTubed || ports.rodTubed)) {
        // 배관: 헤드 쪽 압력 → 전진, 로드 쪽 압력 → 후진. 로드 쪽 배관이 없으면 단동(스프링 복귀)
        const cap = ports.capTubed ? this.airState[ports.cap] : 'E';
        const rod = ports.rodTubed ? this.airState[ports.rod] : 'E';
        let drive: 0 | 1 | null = null;
        if (!ports.rodTubed) drive = cap === 'P' ? 1 : cap === 'E' ? 0 : null;
        else if (cap === 'P' && rod !== 'P') drive = 1;
        else if (rod === 'P' && cap !== 'P') drive = 0;
        // 양쪽이 막혔거나 양쪽에 압력: 그 자리에 멈춤
        st.hold = drive === null && st.pos !== st.target;
        if (drive !== null) target = drive;
        // 속도 제어(미터 아웃): 배기되는 쪽 배관에 있으면 그 방향이 느려진다
        const slow = (net: number, tubed: boolean) => {
          if (!tubed) return 1;
          const g = groupOf(net);
          return Math.min(1, ...this.m.flowCtrls.filter((f) => groupOf(f.net) === g).map((f) => f.speed / 100));
        };
        this.cylFactor.set(tag, { ext: rod !== 'P' ? slow(ports.rod, ports.rodTubed) : 1, ret: cap !== 'P' ? slow(ports.cap, ports.capTubed) : 1 });
      } else {
        const plus = def.solPlus ? this.loadOn(normTag(def.solPlus)) : false;
        const minus = def.solMinus ? this.loadOn(normTag(def.solMinus)) : false;
        if (def.solMinus?.trim()) {
          if (plus && !minus) target = 1;
          else if (minus && !plus) target = 0;
        } else target = plus ? 1 : 0;
      }
      if (target === st.target) continue;
      st.target = target;
      if (this.strokeTime(def, target) <= 0) {
        st.pos = target;
        st.atPlus = target === 1;
        st.atMinus = target === 0;
        jumped = true;
      }
    }
    return jumped;
  }

  private strokeTime(def: Part, target: 0 | 1): number {
    const base = Math.max(0, target ? def.stroke ?? 1000 : def.strokeBack ?? def.stroke ?? 1000);
    const f = this.cylFactor.get(tagKey(def));
    return f ? base / Math.max(0.05, target ? f.ext : f.ret) : base;
  }

  /** 공압: 공압원에서 밸브 통로를 따라 압력이 닿는 곳, 밸브 배기구로 빠지는 곳 */
  private evaluateAir(): (net: number) => number {
    const m = this.m;
    const n = m.net.count;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    for (const [a, b] of m.airAlways) union(a, b);
    const vents: number[] = [];
    for (const v of m.valves) {
      const pos = this.valvePos.get(v.part.id)!;
      if (v.part.type === 'v32') {
        // 2 = A, 1 = P: 켜지면 P→A, 꺼지면 A→배기
        if (pos === 'a') union(v.ports[1], v.ports[0]);
        else vents.push(v.ports[0]);
      } else {
        // 4 = A, 2 = B, 1 = P: a 위치 1→4 · 2 배기, b 위치 1→2 · 4 배기, c 모두 막힘
        if (pos === 'a') {
          union(v.ports[2], v.ports[0]);
          vents.push(v.ports[1]);
        } else if (pos === 'b') {
          union(v.ports[2], v.ports[1]);
          vents.push(v.ports[0]);
        }
      }
    }
    const press = new Set(m.airSrc.map(find));
    const vent = new Set(vents.map(find));
    this.airState = Array.from({ length: n }, (_, i) => {
      if (!m.airNets.has(i)) return null;
      const r = find(i);
      if (press.has(r)) {
        if (vent.has(r)) this.warn(`${formatTime(this.t, 's')}: 공압이 밸브 배기구로 새고 있습니다 (배관 확인)`, 'airleak');
        return 'P';
      }
      return vent.has(r) ? 'E' : 'X';
    });
    return find;
  }

  settle(): void {
    // 같은 순간에 붙었다 떨어지는 코일 (0초 펄스) 을 찾으려고 바뀐 횟수를 센다
    const snap = () => new Map<string, boolean>([...[...this.coilOn].map(([t, v]) => [`c:${t}`, v] as [string, boolean]), ...[...this.timers].map(([t, v]) => [`t:${t}`, v.coil] as [string, boolean])]);
    let last = snap();
    const flips = new Map<string, number>();
    for (let i = 0; i < 400; i++) {
      this.evaluate();
      if (!this.stepOnce()) {
        // 누전: 지락 전류로 차단기가 끊으면 다시 자리 잡는다
        if (this.faults.size && this.faultStep()) continue;
        for (const [msg, key] of this.motorIssues) this.warn(msg, key);
        this.retarget();
        // 한 번에 한 줄로: 아직 알리지 않은 코일만 모아서
        const keys = [...flips].filter(([key, k]) => k >= 2 && !this.warned.has(`pulse:${key}`)).map(([key]) => key);
        if (keys.length) {
          for (const key of keys) this.warned.add(`pulse:${key}`);
          const tags = [...new Set(keys.map((key) => this.m.label(key.slice(2))))].join(' · ');
          this.warnings.push(
            `${formatTime(this.t, 's')}: ${tags} 이(가) 같은 순간에 붙었다 떨어집니다 (0초 펄스). 자기 접점 (또는 그 뒤의 접점) 이 자기 회로를 끊는 구성이라, 실제로는 릴레이가 붙는 수십 ms 동안만 동작해서 그 사이 다른 출력이 잠깐 끊기거나 타이머가 다시 시작합니다. 조작 순서 탭의 [릴레이 동작 시간] 을 넣으면 실제처럼 볼 수 있습니다`,
          );
        }
        return;
      }
      const now = snap();
      for (const [key, v] of now) if (last.get(key) !== v) flips.set(key, (flips.get(key) ?? 0) + 1);
      last = now;
    }
    this.retarget();
    this.warn(`${formatTime(this.t, 's')}: 릴레이가 계속 켜졌다 꺼졌다 합니다 (발진)`, 'osc');
  }

  /** 다음 사건 시각 (타이머 만료, 실린더 도착·끝 센서 벗어남, PLC 스캔) */
  nextEvent(withScan = true): number | null {
    let best = withScan && this.nextScan !== null ? this.nextScan : Infinity;
    for (const pd of this.pending.values()) best = Math.min(best, pd.at);
    for (const at of this.tripAt.values()) best = Math.min(best, at);
    // 온도: 향하는 온도, 설정 · 경보 온도 (오를 때) 와 되돌아가는 온도 (내릴 때) 에 닿는 시각
    for (const [z, s] of this.zones) {
      if (!s.rate) continue;
      const pv = this.zoneTemp(z);
      const marks = [s.goal];
      for (const d of this.m.tempDef.values()) {
        if (d.zone !== z) continue;
        // PID 는 설정 온도가 아니라 제어 주기로 움직인다 (경보만 온도로)
        if (s.rate > 0) marks.push(...(d.pid ? [] : [d.sv]), ...(d.alarm !== null ? [d.alarm] : []));
        else marks.push(...(d.pid ? [] : [d.sv - d.hys]), ...(d.alarm !== null ? [d.alarm - d.hys] : []));
      }
      for (const m of marks) if (s.rate > 0 ? m > pv + 1e-6 : m < pv - 1e-6) best = Math.min(best, this.t + (m - pv) / s.rate);
    }
    // 수조: 향하는 수위 · 전극봉 끝에 닿는 시각
    for (const [tag, s] of this.tanks) {
      if (!s.rate) continue;
      const pv = this.tankLevel(tag);
      for (const m of [s.goal, ...this.m.tankDef.get(tag)!.e]) if (s.rate > 0 ? m > pv + 1e-6 : m < pv - 1e-6) best = Math.min(best, this.t + (m - pv) / s.rate);
    }
    // 온도 지연: 부하를 켜고 끈 효과가 온도에 나타나는 시각
    for (const s of this.zones.values()) if (s.queue.length) best = Math.min(best, s.queue[0].at);
    // PID 조절기: 다음 제어 주기 · 켜 둔 시간이 끝나는 시각
    for (const st of this.temps.values()) {
      if (st.cycleAt !== null) best = Math.min(best, st.cycleAt);
      if (st.offAt !== null) best = Math.min(best, st.offAt);
    }
    // 인버터: 가 · 감속이 끝나는 시각
    for (const [id, s] of this.vfd) {
      if (!s.rate) continue;
      const f = this.vfdHz(id);
      best = Math.min(best, this.t + Math.max(0, (s.target - f) / s.rate));
    }
    for (const [tag, st] of this.timers) {
      const def = this.m.timerDef.get(tag)!;
      if ((def.mode === 'on' && st.coil && !st.out) || (def.mode === 'off' && !st.coil && st.out) || (def.mode === 'flicker' && st.coil && def.preset > 0) || (def.mode === 'interval' && st.coil && st.out)) best = Math.min(best, st.since + timerSpan(def, st.out));
    }
    for (const [tag, st] of this.cyl) {
      if (st.pos === st.target || st.hold) continue;
      const time = this.strokeTime(this.m.cylDef.get(tag)!, st.target);
      best = Math.min(best, this.t + Math.abs(st.target - st.pos) * time);
      if (st.atPlus && st.target === 0) best = Math.min(best, this.t + Math.max(0, st.pos - (1 - SENSOR_BAND)) * time);
      if (st.atMinus && st.target === 1) best = Math.min(best, this.t + Math.max(0, SENSOR_BAND - st.pos) * time);
    }
    // 자동점멸기 · 인체감지 센서: 어두워지는 · 밝아지는 시각, 유지 시간이 끝나는 시각
    for (const [tag, d] of this.m.luxDef) {
      const st = this.lux.get(tag)!;
      if (st.offAt !== null) best = Math.min(best, Math.max(this.t, st.offAt));
      if (!st.run || !d.dark) continue;
      for (const b of d.dark) {
        const dt = (b - this.clock + DAY) % DAY;
        if (dt > 1e-3) best = Math.min(best, this.t + dt);
      }
    }
    // 타임 스위치: 다이얼이 다음 켜짐·꺼짐 시각에 닿을 때
    for (const [tag, st] of this.tsw) {
      if (!st.run) continue;
      for (const b of this.m.tswDef.get(tag)!.sched.flat()) {
        const d = (b - st.dial + DAY) % DAY;
        if (d > 1e-3) best = Math.min(best, this.t + d);
      }
    }
    return best === Infinity ? null : Math.max(best, this.t);
  }

  private moveTo(t2: number): void {
    const dt = t2 - this.t;
    // 전력량: 지금 켜진 부하의 정격 전력 × 시간 (W · ms → kWh)
    if (dt > 0) for (const k of this.m.kwhMeters) this.kwh.set(k.part.id, (this.kwh.get(k.part.id) ?? 0) + (this.kwhPower(k.part.id) * dt) / 3.6e9);
    for (const [tag, st] of this.cyl) {
      if (st.pos === st.target || st.hold) continue;
      if (dt > 0) {
        const time = this.strokeTime(this.m.cylDef.get(tag)!, st.target);
        const step = time > 0 ? dt / time : 1;
        st.pos = st.target === 1 ? Math.min(1, st.pos + step) : Math.max(0, st.pos - step);
        if (Math.abs(st.pos - st.target) < EPS) st.pos = st.target;
      }
      if (st.pos >= 1 - EPS) st.atPlus = true;
      else if (st.pos <= 1 - SENSOR_BAND + EPS) st.atPlus = false;
      if (st.pos <= EPS) st.atMinus = true;
      else if (st.pos >= SENSOR_BAND - EPS) st.atMinus = false;
    }
    for (const s of this.vfd.values()) {
      if (!s.rate) {
        s.since = Math.max(s.since, t2);
        continue;
      }
      const v = s.pv + s.rate * (t2 - s.since);
      s.pv = s.rate > 0 ? Math.min(s.target, v) : Math.max(s.target, v);
      s.since = t2;
      if (Math.abs(s.pv - s.target) < 1e-9) {
        s.pv = s.target;
        s.rate = 0;
      }
    }
    for (const s of [...this.zones.values(), ...this.tanks.values()]) {
      if (!s.rate) {
        s.since = Math.max(s.since, t2);
        continue;
      }
      const v = s.pv + s.rate * (t2 - s.since);
      s.pv = s.rate > 0 ? Math.min(s.goal, v) : Math.max(s.goal, v);
      s.since = t2;
      if (Math.abs(s.pv - s.goal) < 1e-6) {
        s.pv = s.goal;
        s.rate = 0;
        s.forced = false;
      }
    }
    if (dt > 0) {
      for (const [tag, st] of this.tsw) {
        if (!st.run) continue;
        st.dial = (st.dial + dt) % DAY;
        // 켜짐·꺼짐 시각에 딱 맞춘다 (소수 오차로 한 사건을 놓치지 않게)
        for (const b of this.m.tswDef.get(tag)!.sched.flat()) if (Math.abs(st.dial - b) < 1e-3 || Math.abs(st.dial - b - DAY) < 1e-3) st.dial = b;
      }
    }
    this.t = Math.max(this.t, t2);
  }

  /** to 까지 시간을 진행 (사이의 사건을 차례로 처리) */
  advanceTo(to: number): void {
    for (let guard = 0; guard < 200000; guard++) {
      const next = this.nextEvent();
      if (next === null || next > to + EPS) {
        this.moveTo(to);
        return;
      }
      this.moveTo(next);
      // 지락으로 차단기가 끊는 시각
      for (const [bt, at] of [...this.tripAt]) {
        if (at > this.t + EPS) continue;
        this.tripAt.delete(bt);
        this.act.set(bt, false);
      }
      // 온도 지연: 이제 온도에 나타나는 가열 · 식힘 (settle 끝의 retarget 이 속도를 다시 정한다)
      for (const s of this.zones.values()) while (s.queue.length && s.queue[0].at <= this.t + EPS) s.heat = s.queue.shift()!.heat;
      // 릴레이 동작 시간이 지난 코일 · 타이머
      const chatter: string[] = [];
      for (const [key, pd] of [...this.pending]) {
        if (pd.at > this.t + EPS) continue;
        this.pending.delete(key);
        const tag = key.slice(2);
        if (this.chatterCheck(key)) chatter.push(this.m.label(tag));
        if (key[0] === 'c') this.setCoil(tag, pd.want);
        else if (this.timers.get(tag)!.coil !== pd.want) this.setTimerCoil(tag, pd.want);
      }
      if (chatter.length)
        this.warnings.push(
          `${formatTime(this.t, 's')}: ${[...new Set(chatter)].join(' · ')} 이(가) 계속 붙었다 떨어집니다 (채터링, 약 ${Math.round(this.m.relayMs * 2)} ms 주기). 자기 b접점이 자기 코일을 끊거나, 인터록 없이 서로 끊는 회로입니다. 실제로는 접점이 타고 소리가 납니다`,
        );
      for (const [tag, st] of this.timers) {
        const def = this.m.timerDef.get(tag)!;
        const span = timerSpan(def, st.out);
        if (st.since + span > this.t + EPS) continue;
        if (def.mode === 'on' && st.coil && !st.out) st.out = true;
        else if (def.mode === 'off' && !st.coil && st.out) st.out = false;
        else if (def.mode === 'interval' && st.coil && st.out) st.out = false;
        else if (def.mode === 'flicker' && st.coil && def.preset > 0) {
          st.out = !st.out;
          st.since += span;
        }
      }
      if (this.nextScan !== null && this.nextScan <= this.t + EPS) {
        this.settle();
        this.scanPlc();
      }
      this.settle();
      this.record();
    }
    this.warn('사건이 너무 많아 시뮬레이션을 멈췄습니다', 'guard');
    this.moveTo(to);
  }

  // ───────────── 기록 (타임차트) ─────────────

  private buildTracks(): void {
    const m = this.m;
    const add = (key: string, tag: string, kind: TrackKind) => this.tracks.push({ key, tag: m.label(tag), kind, part: m.mainPart.get(tag)!, points: [], last: null });
    // 인버터 출력 주파수 (아날로그, Hz)
    for (const v of m.vfdList) this.tracks.push({ key: `hz:${v.tag}`, tag: m.label(v.tag), kind: 'vfdHz', part: v.part, points: [], last: null });
    for (const [tag, k] of m.tagKind) {
      const lux = m.luxDef.get(tag);
      if (lux) {
        // 자동점멸기는 어두움 (어두운 시간 · 가림), 인체감지는 감지 (조작) 와 출력
        if (lux.kind === 'photo') add(`dk:${tag}`, tag, 'luxDark');
        else add(`op:${tag}`, tag, 'operator');
        add(`lx:${tag}`, tag, 'luxOut');
        continue;
      }
      if ((k === 'operator' || k === 'thr') && m.sel3.has(tag)) add(`sel:${tag}`, tag, 'selector');
      else if (k === 'operator' || k === 'thr') add(`op:${tag}`, tag, 'operator');
      else if (k === 'sensor') add(`sen:${tag}`, tag, 'sensor');
      else if (k === 'coil') {
        add(`coil:${tag}`, tag, 'coil');
        if (m.impTags.has(tag)) add(`lr:${tag}`, tag, 'impOut');
      }
      else if (k === 'timer') {
        add(`tc:${tag}`, tag, 'timerCoil');
        add(`tq:${tag}`, tag, 'timerOut');
      } else if (k === 'tsw') add(`ts:${tag}`, tag, 'tsw');
      else if (k === 'counter') {
        add(`cv:${tag}`, tag, 'counterVal');
        add(`cq:${tag}`, tag, 'counterOut');
      } else if (k === 'flr') add(`fr:${tag}`, tag, 'flrOut');
      else if (k === 'temp') {
        const d = m.tempDef.get(tag)!;
        if (d.tc) {
          add(`to:${tag}`, tag, 'tempOut');
          if (d.alarm !== null) add(`ta:${tag}`, tag, 'tempAlarm');
        } else add(`tt:${tag}`, tag, 'tempSw');
      }
    }
    // 온도 묶음마다 온도 (아날로그)
    for (const [z, d] of m.tempZones) {
      const first = [...m.tempDef.values()].find((x) => x.zone === z)!;
      this.tracks.push({ key: `tv:${z}`, tag: d.label, kind: 'tempVal', part: first.part, points: [], last: null });
    }
    // 수조마다 수위 (아날로그, %)
    for (const [tag, d] of m.tankDef) this.tracks.push({ key: `lv:${tag}`, tag: d.label, kind: 'level', part: d.part, points: [], last: null });
    for (const [tag, ids] of m.loadParts) {
      const k = m.tagKind.get(tag);
      if (k === 'coil' || k === 'timer' || k === 'counter' || k === 'temp' || k === 'flr') continue;
      // EOCR 의 조작 전원은 출력 칸을 따로 만들지 않는다 (트립 칸만)
      if (ids.every((id) => m.circuit.parts.find((p) => p.id === id)?.type === 'r_eocr')) continue;
      const types = new Set(ids.map((id) => m.circuit.parts.find((p) => p.id === id)!.type));
      const motor = types.has('motor3') || types.has('motor') || types.has('r_motor3') || types.has('r_motor2s') || types.has('r_motor1') || types.has('r_dcmotor');
      const t = this.tracks.length;
      add(`${motor ? 'mot' : 'load'}:${tag}`, tag, motor ? 'motor' : 'load');
      this.tracks[t].part = m.circuit.parts.find((p) => p.id === ids[0])!;
    }
    for (const [tag, p] of m.cylDef) {
      this.tracks.push({ key: `cyl:${tag}`, tag: m.label(tag), kind: 'cyl', part: p, points: [], last: null });
    }
    // 전력량계 (아날로그 kWh)
    for (const k of m.kwhMeters) this.tracks.push({ key: `kwh:${k.tag}`, tag: k.part.tag.trim() || 'WH', kind: 'kwh', part: k.part, points: [], last: null });
    // 볼륨 손잡이 자리 (아날로그 %)
    for (const [tag, d] of m.potDef) this.tracks.push({ key: `pot:${tag}`, tag: m.label(tag), kind: 'pot', part: d.part, points: [], last: null });
    // 경광등: 선이 이어진 단만 (R · Y · G · BZ)
    for (const tw of m.towers)
      tw.tiers.forEach((n, k) => (m.net.pinCount[n] > 1 || m.net.hasWire[n]) && this.tracks.push({ key: `tw:${tw.tag}:${k}`, tag: m.label(tw.tag), kind: 'tower', part: tw.part, points: [], last: null, idx: k }));
    // 누전: 기기마다 누전 여부 · 접지로 흐르는 전류 (차트에는 바뀐 것만)
    for (const [tag, d] of m.faultDev) {
      this.tracks.push({ key: `leak:${tag}`, tag: m.label(tag), kind: 'leak', part: d.part, points: [], last: null });
      this.tracks.push({ key: `ie:${tag}`, tag: m.label(tag), kind: 'earthA', part: d.part, points: [], last: null });
    }
    // PLC: 선이 이어진 입출력 단자만
    const wired = (p: Part, i: number) => {
      const n = m.net.pinNet.get(`${p.id}:${i}`)!;
      return m.net.pinCount[n] > 1 || m.net.hasWire[n];
    };
    for (const b of m.plcs) {
      b.inAddr.forEach((a, n) => wired(b.part, n) && this.tracks.push({ key: `plcIn:${b.part.id}:${n}`, tag: a, kind: 'plcIn', part: b.part, points: [], last: null, idx: n }));
      b.outAddr.forEach((a, n) => wired(b.part, b.power ? RPLC.out0 + n : b.inDev.length + 1 + n) && this.tracks.push({ key: `plcOut:${b.part.id}:${n}`, tag: a, kind: 'plcOut', part: b.part, points: [], last: null, idx: n }));
    }
  }

  private trackValue(tr: Track): number | string {
    const tag = tr.key.slice(tr.key.indexOf(':') + 1);
    switch (tr.kind) {
      case 'operator':
      case 'sensor':
      case 'coil':
        return (this.m.impTags.has(tag) ? this.coilOn.get(tag) : this.on(tag)) ? 1 : 0;
      case 'impOut':
        return this.latch.get(tag) ? 1 : 0;
      case 'vfdHz':
        return Math.round(this.vfdHz(tr.part.id) * 10) / 10;
      case 'timerCoil':
        return this.timers.get(tag)?.coil ? 1 : 0;
      case 'timerOut':
        return this.timers.get(tag)?.out ? 1 : 0;
      case 'tsw':
        return this.tsw.get(tag)?.out ? 1 : 0;
      case 'luxDark':
        return this.isDark(tag) || !!this.act.get(tag) ? 1 : 0;
      case 'luxOut':
        return this.lux.get(tag)?.out ? 1 : 0;
      case 'selector': {
        const v = this.sel.get(tag) ?? 0;
        return v < 0 ? 'L' : v > 0 ? 'R' : '0';
      }
      case 'counterVal':
        return String(this.counters.get(tag)?.n ?? 0);
      case 'counterOut':
        return this.counters.get(tag)?.out ? 1 : 0;
      case 'tempVal':
        return Math.round(this.zoneTemp(tag) * 100) / 100;
      case 'level':
        return Math.round(this.tankLevel(tag) * 100) / 100;
      case 'flrOut':
        return this.flr.get(tag) ? 1 : 0;
      case 'leak':
        return this.faults.has(tag) ? 1 : 0;
      case 'earthA': {
        const f = this.faultView.get(tag);
        return f && this.faults.has(tag) ? Math.round(f.ifA * 1000) / 1000 : 0;
      }
      case 'tempOut':
        return this.temps.get(tag)?.out ? 1 : 0;
      case 'tempAlarm':
        return this.temps.get(tag)?.al ? 1 : 0;
      case 'tempSw': {
        // 서모스탯 · 온도 스위치: 접점이 닫혀 있나 (NC 는 차가울 때 닫힘)
        const p = tr.part;
        const nc = p.type === 'r_thermo' ? !!p.ncOut : p.type === 'ls_nc';
        return this.on(tag) !== nc ? 1 : 0;
      }
      case 'load':
        return this.loadOn(tag) ? 1 : 0;
      case 'motor': {
        const ids = this.m.loadParts.get(tag) ?? [];
        const id = ids.find((x) => this.motorDir.get(x) !== undefined);
        if (id === undefined) return '0';
        // 2단 속도 전동기는 저속 · 고속
        const mode = this.motorMode.get(id);
        if (mode === 'L' || mode === 'H') return mode === 'L' ? 'LOW' : 'HIGH';
        return this.motorDir.get(id)! > 0 ? 'FWD' : 'REV';
      }
      case 'tower':
        return this.towerOn.get(tr.part.id)?.[tr.idx!] ? 1 : 0;
      case 'pot':
        return this.pot.get(tag) ?? 0;
      case 'kwh':
        return Math.round((this.kwh.get(tr.part.id) ?? 0) * 1e5) / 1e5;
      case 'cyl':
        return this.cyl.get(tag)?.target ?? 0;
      case 'plcIn':
        return this.plcIn.get(tr.part.id)?.[tr.idx!] ? 1 : 0;
      case 'plcOut':
        return this.plcOut.get(tr.part.id)?.[tr.idx!] ? 1 : 0;
    }
  }

  record(): void {
    const t = Math.round(this.t * 1000) / 1000;
    for (const tr of this.tracks) {
      const v = this.trackValue(tr);
      // 온도는 값이 같아도 바뀌는 속도가 달라지면 점을 찍는다 (그래야 차트의 선이 그 자리에서 꺾인다)
      const key = tr.kind === 'tempVal' ? `${v}|${this.zones.get(tr.key.slice(3))?.rate ?? 0}` : tr.kind === 'level' ? `${v}|${this.tanks.get(tr.key.slice(3))?.rate ?? 0}` : tr.kind === 'kwh' ? `${v}|${this.kwhPower(tr.part.id)}` : tr.kind === 'vfdHz' ? `${v}|${this.vfd.get(tr.part.id)?.rate ?? 0}` : v;
      if (tr.last !== null && tr.last === key) continue;
      const pt: WavePoint = { t, v };
      if (tr.kind === 'cyl') {
        const tag = tr.key.slice(4);
        const st = this.cyl.get(tag)!;
        const remain = Math.abs(st.target - st.pos) * this.strokeTime(this.m.cylDef.get(tag)!, st.target);
        if (remain > 0) pt.ramp = Math.round(remain * 1000) / 1000;
      }
      // 지락 전류는 계단으로 바뀐다 (아날로그 선이 비스듬히 이어지지 않게 바로 앞에 이전 값)
      if (tr.kind === 'earthA' && tr.last !== null && t > 0.001) {
        const t0 = Math.round((t - 0.001) * 1000) / 1000;
        if (t0 > (tr.points[tr.points.length - 1]?.t ?? -1)) tr.points.push({ t: t0, v: tr.last as number });
      }
      tr.points.push(pt);
      if (tr.last !== null) this.lastChangeT = Math.max(this.lastChangeT, t);
      tr.last = key;
    }
    this.onRecord?.();
  }
}

// ───────────────────────── 조작 순서 → 시뮬레이션 ─────────────────────────

export interface OpEvent {
  t: number;
  tag: string;
  on: boolean;
  /** 3단 셀렉터 자리 (-1 왼쪽, 0 가운데, 1 오른쪽) */
  pos?: -1 | 0 | 1;
  /** 온도 기기: 바꿀 온도 (℃) 와 걸리는 시간 (ms) */
  temp?: number;
  /** 수조: 바꿀 수위 (%) */
  level?: number;
  /** 볼륨: 손잡이 자리 (%) */
  set?: number;
  ramp?: number;
  /** 누전: 절연 저항 (Ω) 으로 시작, null = 끝 */
  leak?: number | null;
}

/** 조작 순서의 각 줄 시각 (앞 줄 조작 시각 + 대기) */
export function opTimes(ops: OpStep[]): number[] {
  let t = 0;
  return ops.map((o) => (t += Math.max(0, o.wait)));
}

export function opsToEvents(ops: OpStep[]): OpEvent[] {
  const times = opTimes(ops);
  const ev: OpEvent[] = [];
  ops.forEach((o, i) => {
    const tag = normTag(o.tag);
    if (!tag) return;
    const t = times[i];
    if (o.action === 'press') {
      ev.push({ t, tag, on: true });
      ev.push({ t: t + Math.max(0, o.hold), tag, on: false });
    } else if (o.action === 'temp') ev.push({ t, tag, on: false, temp: o.value ?? 0, ramp: Math.max(0, o.hold || 0) });
    else if (o.action === 'level') ev.push({ t, tag, on: false, level: o.value ?? 0, ramp: Math.max(0, o.hold || 0) });
    else if (o.action === 'set') ev.push({ t, tag, on: false, set: o.value ?? 0 });
    else if (o.action === 'leak') {
      ev.push({ t, tag, on: false, leak: Math.max(0, o.value ?? 0) });
      if (o.hold > 0) ev.push({ t: t + o.hold, tag, on: false, leak: null });
    }
    else if (o.action === 'left' || o.action === 'right') ev.push({ t, tag, on: true, pos: o.action === 'left' ? -1 : 1 });
    else ev.push({ t, tag, on: o.action === 'on' });
  });
  return ev.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map((x) => x.e);
}

export interface ScenarioResult {
  model: CircuitModel;
  tracks: Track[];
  /** 시뮬레이션한 끝 시각 */
  end: number;
  /** 마지막으로 무언가 바뀐 시각 (조작 포함) */
  lastChange: number;
  warnings: string[];
  times: number[];
}

/** 조작 순서대로 회로를 돌려 신호 기록을 얻는다 */
/** 지금 세고 있는 구간의 길이: 플리커는 켜져 있으면 켜짐 시간, 꺼져 있으면 꺼짐 시간 */
function timerSpan(def: { mode: string; preset: number; off: number }, out: boolean): number {
  return def.mode === 'flicker' && !out ? def.off : def.preset;
}

export function runScenario(c: Circuit, model: CircuitModel = new CircuitModel(c), hook?: (sim: CircuitSim) => void): ScenarioResult {
  const sim = new CircuitSim(model);
  if (hook) {
    hook(sim);
    sim.onRecord = () => hook(sim);
  }
  const events = opsToEvents(c.ops);
  const fixed = c.duration && c.duration > 0 ? c.duration : null;
  const missing = new Set<string>();
  // 같은 시각의 조작은 동시에 (한 버튼씩 차례로 바꾸면 그 사이에 코일이 붙었다 떨어질 수 있다)
  for (let i = 0; i < events.length; ) {
    const t = events[i].t;
    if (fixed !== null && t > fixed) break;
    sim.advanceTo(t);
    // 같은 기기가 다시 나오면 (누름 시간 0 의 누름 · 뗌) 거기서 끊어 차례로
    const now: typeof events = [];
    for (; i < events.length && events[i].t <= t + EPS; i++) {
      const ev = events[i];
      const k = model.tagKind.get(ev.tag);
      if (ev.leak !== undefined ? !model.faultDev.has(ev.tag) : ev.set !== undefined ? !model.potDef.has(ev.tag) : ev.level !== undefined ? !model.tankDef.has(ev.tag) : ev.temp !== undefined ? k !== 'temp' : k !== 'operator' && k !== 'thr') {
        missing.add(ev.tag);
        continue;
      }
      if (now.some((e) => e.tag === ev.tag)) {
        sim.applyAll(now);
        now.length = 0;
      }
      now.push(ev);
    }
    sim.applyAll(now);
  }
  const lastOp = events.length ? events[events.length - 1].t : 0;
  // 타임 스위치가 있으면 하루 단위로 (조작이 하루를 넘으면 그만큼 더)
  const days = (model.tswDef.size || [...model.luxDef.values()].some((d) => d.kind === 'photo')) && fixed === null ? Math.max(1, Math.ceil(lastOp / DAY + 1e-9)) * DAY : null;
  if (fixed !== null) sim.advanceTo(fixed);
  else if (days !== null) sim.advanceTo(days);
  else {
    // 마지막 조작 뒤: 타이머·실린더가 멈출 때까지 (최대 60초). PLC 는 늘 스캔하므로 20초 동안 바뀐 것이 없으면 멈춤
    const limit = lastOp + 60000;
    for (let i = 0; i < 200000; i++) {
      const next = sim.nextEvent();
      if (next === null || next > limit) break;
      if (sim.hasPlc && sim.nextEvent(false) === null && next > Math.max(lastOp, sim.lastChangeT) + 20000) break;
      sim.advanceTo(next);
    }
  }
  // 온도 · 수위는 사건 사이에도 바뀌므로 끝 시각의 값을 한 번 더 찍는다
  if (model.tempZones.size || model.tankDef.size || model.kwhMeters.length) sim.record();
  let last = lastOp;
  for (const tr of sim.tracks) {
    const p = tr.points[tr.points.length - 1];
    if (p && tr.points.length > 1) last = Math.max(last, p.t + (p.ramp ?? 0));
  }
  const warnings = [...sim.warnings];
  for (const t of missing) warnings.push(`조작 순서의 ${t}: 회로에 그런 조작 기기가 없습니다`);
  return { model, tracks: sim.tracks, end: fixed ?? days ?? Math.max(sim.t, last), lastChange: last, warnings, times: opTimes(c.ops) };
}

/** 대표 부품의 종류 */
export function trackType(tr: Track): PartType {
  return tr.part.type;
}
