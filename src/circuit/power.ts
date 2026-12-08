import type { CableMethod, CableSpec, Circuit, Part, PartType, Wire } from './types';
import { BUS_PHASES, circuitWires, loadRating, panelSize, partKindName, partPins, pinPositions, PARTS, POLE_IDENTITY, POLE_SYSTEM } from './parts';
import { onWireInterior } from './netlist';

export { loadRating };
import { CircuitModel, runScenario, type CircuitSim, type Conductor } from './engine';
import { ctrPhasors, nominalVolt, supplyProblems, systemLabel, systemVolts, type SystemVolts } from './supply';
import { tr } from '../i18n';

export { nominalVolt };

/**
 * 전기 해석: 회로의 그 순간 상태 (어느 접점이 붙어 있는가) 에서 전선마다 흐르는 전류와 부하의 단자 전압을 계산하고,
 * 허용전류 (KEC 232.5, KS C IEC 60364-5-52 부속서 B) · 전압강하 (KEC 232.3.9) · 차단기 정격 (IB ≤ In ≤ Iz) 을 검토한다.
 *
 *  - 전원은 이상적인 전압원. 극마다 전압 · 위상은 전원 계통이 정한다 (supply.ts: 3상은 120° 차, 단상 3선식은 L1 · L2 반대 위상,
 *    N · PE = 0, +24V = 24 V). 계통에 없는 극의 단자는 전압이 없다.
 *  - 부하는 정격 전압에서 정격 용량을 쓰는 임피던스 (정임피던스). 3상 부하는 Y 결선 (중성점은 떠 있음).
 *  - 케이블 규격이 있는 전선만 임피던스를 가진다: R = ρ·L/S (ρ = 0.0225 Ω·mm²/m, 사용 온도의 구리), X = 0.08 mΩ/m
 *    (KS C IEC 60364-5-52 부속서 G 의 전압강하 식과 같은 값). 규격이 없는 선과 닫힌 접점은 임피던스 0.
 *  - 임피던스 0 으로 이어진 점들은 한 마디로 묶어 복소 마디 해석을 하고, 묶음 안의 전선 전류는
 *    나무 (전원에서 퍼지는 순서) 를 따라 아래쪽 전류를 더해서 구한다. 임피던스 0 인 선이 고리를 이루면
 *    어느 쪽으로 흐르는지 정해지지 않으므로 한쪽으로만 흐르는 것으로 본다.
 */

type Pt = [number, number];
type C = [number, number]; // 복소수 [실수, 허수]

const cadd = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const csub = (a: C, b: C): C => [a[0] - b[0], a[1] - b[1]];
const cmul = (a: C, b: C): C => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cinv = (a: C): C => {
  const d = a[0] * a[0] + a[1] * a[1];
  return [a[0] / d, -a[1] / d];
};
const cabs = (a: C) => Math.hypot(a[0], a[1]);

// ───────────────────────── 허용전류 표 ─────────────────────────

/** 도체 공칭 단면적 (mm²) */
export const CABLE_SIZES = [1.5, 2.5, 4, 6, 10, 16, 25, 35, 50, 70, 95, 120, 150, 185, 240, 300];

type Table = Partial<Record<CableMethod, number[]>>;

/**
 * 허용전류 (A), 구리 도체. 줄 = 공사방법, 칸 = CABLE_SIZES 순서 (0 = 표에 없음).
 * KS C IEC 60364-5-52 표 B.52.2 (PVC 2개) · B.52.3 (XLPE 2개) · B.52.4 (PVC 3개) · B.52.5 (XLPE 3개): 주위온도 기중 30℃, 지중 20℃.
 * E · F (케이블 트레이) 는 XLPE 만, 기준 주위온도 40℃ 인 표.
 */
const IZ: Record<'pvc' | 'xlpe', Record<2 | 3, Table>> = {
  pvc: {
    2: {
      A1: [14.5, 19.5, 26, 34, 46, 61, 80, 99, 119, 151, 182, 210],
      A2: [14, 18.5, 25, 32, 43, 57, 75, 92, 110, 139, 167, 192],
      B1: [17.5, 24, 32, 41, 57, 76, 101, 125, 151, 192, 232, 269],
      B2: [16.5, 23, 30, 38, 52, 69, 90, 111, 133, 168, 201, 232],
      C: [19.5, 27, 36, 46, 63, 85, 112, 138, 168, 213, 258, 299],
      D1: [22, 29, 37, 46, 60, 78, 99, 119, 140, 173, 204, 231],
      D2: [22, 28, 38, 48, 64, 83, 110, 132, 156, 192, 230, 261],
    },
    3: {
      A1: [13.5, 18, 24, 31, 42, 56, 73, 89, 108, 136, 164, 188],
      A2: [13, 17.5, 23, 29, 39, 52, 68, 83, 99, 125, 150, 172],
      B1: [15.5, 21, 28, 36, 50, 68, 89, 110, 134, 171, 207, 239],
      B2: [15, 20, 27, 34, 46, 62, 80, 99, 118, 149, 179, 206],
      C: [17.5, 24, 32, 41, 57, 76, 96, 119, 144, 184, 223, 259],
      D1: [18, 24, 30, 38, 50, 64, 82, 98, 116, 143, 169, 192],
      D2: [19, 24, 33, 41, 54, 70, 92, 110, 130, 162, 193, 220],
    },
  },
  xlpe: {
    2: {
      A1: [19, 26, 35, 45, 61, 81, 106, 131, 158, 200, 241, 278, 318, 362, 424, 486],
      A2: [18.5, 25, 33, 42, 57, 76, 99, 121, 145, 183, 220, 253, 290, 329, 386, 442],
      B1: [23, 31, 42, 54, 75, 100, 133, 164, 198, 253, 306, 354, 393, 449, 528, 603],
      B2: [22, 30, 40, 51, 69, 91, 119, 146, 175, 221, 265, 305, 334, 384, 459, 532],
      C: [24, 33, 45, 58, 80, 107, 138, 171, 209, 269, 328, 382, 441, 506, 599, 693],
      D1: [25, 33, 43, 53, 71, 91, 116, 139, 164, 203, 239, 271, 306, 343, 395, 446],
      D2: [27, 35, 46, 58, 77, 100, 129, 155, 183, 225, 270, 306, 343, 387, 448, 502],
      E: [0, 0, 45, 57, 78, 105, 135, 168, 205, 263, 320, 373, 430, 493, 583, 674],
      F: [0, 0, 0, 0, 0, 0, 146, 182, 220, 282, 343, 398, 459, 523, 618, 712],
    },
    3: {
      A1: [17, 23, 31, 40, 54, 73, 95, 117, 141, 179, 216, 249, 285, 324, 380, 435],
      A2: [16.5, 22, 30, 38, 51, 68, 89, 109, 130, 164, 197, 227, 259, 295, 346, 396],
      B1: [20, 28, 37, 48, 66, 88, 117, 144, 175, 222, 269, 312, 342, 384, 450, 514],
      B2: [19.5, 26, 35, 44, 60, 80, 105, 128, 154, 194, 233, 268, 300, 340, 398, 455],
      C: [22, 30, 40, 52, 71, 96, 119, 147, 179, 229, 278, 322, 371, 424, 500, 576],
      D1: [21, 28, 36, 44, 58, 75, 96, 115, 135, 167, 197, 223, 251, 281, 324, 365],
      D2: [23, 30, 39, 49, 65, 84, 107, 129, 153, 188, 226, 257, 287, 324, 375, 419],
      E: [0, 0, 38, 49, 68, 91, 116, 144, 175, 224, 271, 315, 363, 415, 490, 565],
      F: [0, 0, 0, 0, 0, 0, 123, 154, 188, 244, 298, 348, 404, 464, 552, 640],
    },
  },
};

/** 주위온도 보정계수 (표 B.52.14, 기준 30℃): [온도, PVC, XLPE·EPR] */
const TEMP_K: [number, number, number][] = [
  [10, 1.22, 1.15],
  [15, 1.17, 1.12],
  [20, 1.12, 1.08],
  [25, 1.06, 1.04],
  [30, 1.0, 1.0],
  [35, 0.94, 0.96],
  [40, 0.87, 0.91],
  [45, 0.79, 0.87],
  [50, 0.71, 0.82],
  [55, 0.61, 0.76],
  [60, 0.5, 0.71],
  [65, 0, 0.65],
];

/** 복수회로 감소계수 (표 B.52.17): 항 1 = 묶음 · 전선관 (방법 A~D), 항 5 = 사다리 · 클리트의 단일층 (방법 E · F) */
const GROUP_1: [number, number][] = [
  [1, 1.0],
  [2, 0.8],
  [3, 0.7],
  [4, 0.65],
  [5, 0.6],
  [6, 0.57],
  [7, 0.54],
  [8, 0.52],
  [9, 0.5],
  [12, 0.45],
  [16, 0.41],
  [20, 0.38],
];
const GROUP_5: [number, number][] = [
  [1, 1.0],
  [2, 0.87],
  [3, 0.82],
  [4, 0.8],
  [5, 0.8],
  [6, 0.79],
  [7, 0.79],
  [8, 0.78],
  [9, 0.78],
];

const TRAY = (m: CableMethod) => m === 'E' || m === 'F';
const BURIED = (m: CableMethod) => m === 'D1' || m === 'D2';

function tempK(ins: 'pvc' | 'xlpe', t: number): number {
  const col = ins === 'pvc' ? 1 : 2;
  const rows = TEMP_K.filter((r) => r[col] > 0);
  if (t <= rows[0][0]) return rows[0][col];
  for (let i = 1; i < rows.length; i++) {
    if (t <= rows[i][0]) {
      const [t0, t1] = [rows[i - 1][0], rows[i][0]];
      return rows[i - 1][col] + ((rows[i][col] - rows[i - 1][col]) * (t - t0)) / (t1 - t0);
    }
  }
  return 0;
}

/** 주위온도 보정계수. 트레이 표 (E · F) 는 기준이 40℃, 지중 (D) 은 지중 온도 표가 따로라 적용하지 않는다 */
export function tempFactor(spec: CableSpec): number {
  if (BURIED(spec.method)) return 1;
  const t = spec.amb ?? (TRAY(spec.method) ? 40 : 30);
  const k = tempK(spec.ins, t);
  return TRAY(spec.method) ? k / tempK(spec.ins, 40) : k;
}

/** 복수회로 감소계수: 표에 없는 회로 수는 그보다 많은 쪽 값 (안전 쪽) */
export function groupFactor(spec: CableSpec): number {
  const n = Math.max(1, Math.round(spec.group ?? 1));
  const tab = TRAY(spec.method) ? GROUP_5 : GROUP_1;
  for (const [k, f] of tab) if (n <= k) return f;
  return tab[tab.length - 1][1];
}

/** 표의 허용전류 (보정 전). 표에 없는 조합이면 null */
export function tableIz(spec: CableSpec): number | null {
  if (spec.kind === 'bus') return spec.iz ?? null;
  const i = CABLE_SIZES.indexOf(spec.mm2);
  const v = i < 0 ? 0 : IZ[spec.ins][spec.cores][spec.method]?.[i] ?? 0;
  return v > 0 ? v : null;
}

/** 허용전류 Iz (A) = 표 값 × 주위온도 보정 × 복수회로 감소. 부스바는 적어 넣은 값 */
export function cableIz(spec: CableSpec): number | null {
  const base = tableIz(spec);
  if (base === null) return null;
  if (spec.kind === 'bus') return base;
  return Math.round(base * tempFactor(spec) * groupFactor(spec) * 10) / 10;
}

/** 그 조합에서 고를 수 있는 굵기 */
export function cableSizes(ins: 'pvc' | 'xlpe', cores: 2 | 3, method: CableMethod): number[] {
  const row = IZ[ins][cores][method] ?? [];
  return CABLE_SIZES.filter((_, i) => (row[i] ?? 0) > 0);
}

export function cableMethods(ins: 'pvc' | 'xlpe'): CableMethod[] {
  return Object.keys(IZ[ins][3]) as CableMethod[];
}

/** 구리의 저항률 (사용 온도, Ω·mm²/m) 과 전선 1 m 의 리액턴스 (Ω) - KS C IEC 60364-5-52 부속서 G */
export const RHO_CU = 0.0225;
export const X_PER_M = 0.00008;

/** 전선 한 가닥 전체의 임피던스 [R, X] (Ω) */
export function cableZ(spec: CableSpec): C {
  const len = Math.max(0, spec.len);
  return [(RHO_CU * len) / Math.max(0.01, spec.mm2), spec.kind === 'bus' ? 0 : X_PER_M * len];
}

export function cableText(spec: CableSpec): string {
  if (spec.kind === 'bus') return tr(`부스바 ${spec.mm2} mm² · ${spec.len} m`, `Busbar ${spec.mm2} mm² · ${spec.len} m`);
  const ins = spec.ins === 'pvc' ? 'PVC' : 'XLPE';
  return `${ins} ${spec.mm2} mm² · ${spec.method} · ${spec.cores === 3 ? tr('3상', '3-ph') : tr('단상', '1-ph')} · ${spec.len} m`;
}

// ───────────────────────── 부하 · 차단기 ─────────────────────────



const THREE: ReadonlySet<PartType> = new Set(['motor3', 'r_motor3', 'r_load3', 'r_motor6']);
const BREAKER: ReadonlySet<PartType> = new Set(['r_mcb1', 'r_mcb2', 'r_mcb3', 'r_mcb4', 'r_vcb', 'mcb', 'mcb3', 'fuse', 'fuse3', 'r_fuse', 'r_mpcb']);

/** 한전 쪽 (계통) 임피던스의 X/R */
const UTILITY_XR = 10;

/**
 * 변압기 2차에서 본 한 상의 전원 임피던스 (Ω, 2차 환산): 한전 계통 + 변압기 (%임피던스법)
 *  - 변압기: Z = %Z/100 × V2² / S, R · X 는 X/R 로 나눈다
 *  - 한전 계통: 단락 용량 Ssc = √3 × kV × kA, Z = V2² / Ssc (X/R = 10)
 */
export function trImpedance(t: Part, v2ll: number, utility: Part | null): { tr: [number, number]; utility: [number, number] } {
  const s = Math.max(1, t.kva && t.kva > 0 ? t.kva : 500) * 1000;
  const zt = ((t.z && t.z > 0 ? t.z : 5) / 100) * ((v2ll * v2ll) / s);
  const xr = t.xr !== undefined && t.xr >= 0 ? t.xr : 5;
  const rt = zt / Math.sqrt(1 + xr * xr);
  const kv = utility?.kv && utility.kv > 0 ? utility.kv : 22.9;
  const ka = utility?.ka && utility.ka > 0 ? utility.ka : 12.5;
  const ssc = Math.sqrt(3) * kv * 1000 * ka * 1000;
  const zu = (v2ll * v2ll) / ssc;
  const ru = zu / Math.sqrt(1 + UTILITY_XR * UTILITY_XR);
  return { tr: [rt, rt * xr], utility: [ru, ru * UTILITY_XR] };
}


export function isLightingLoad(p: Part): boolean {
  return p.lighting === true || p.type === 'r_light';
}

/** 차단기 · 퓨즈의 정격 전류 (A): 속성에 적은 값, 없으면 사양 글자에서 (AC/25A) */
export function breakerAmps(p: Part): number | null {
  if (!BREAKER.has(p.type)) return null;
  if (p.amps && p.amps > 0) return p.amps;
  const m = /(\d+(?:\.\d+)?)\s*A\b/i.exec(p.spec ?? '');
  const v = m ? Number(m[1]) : 0;
  return v > 0 ? v : null;
}

export function isBreaker(p: Part): boolean {
  return BREAKER.has(p.type);
}

// ───────────────────────── 그래프 ─────────────────────────

interface Seg {
  wire: string;
  a: number;
  b: number;
  drawn: number;
  /** 케이블 번호 (-1 = 임피던스 없는 선) */
  cable: number;
}

interface Cable {
  spec: CableSpec;
  wires: string[];
  drawn: number;
  z: C;
  /** 양 끝 점 */
  ends: number[];
}

/** 꺾여 이어진 한 가닥 (규격이 있든 없든) */
interface Run {
  wires: string[];
  /** 케이블 번호 (-1 = 규격 없음) */
  cable: number;
  ends: number[];
  drawn: number;
}

interface LoadDef {
  part: Part;
  nodes: number[];
  three: boolean;
  /** 6단자 전동기 (권선 U1-U2, V1-V2, W1-W2) */
  six?: boolean;
  /** 한 갈래의 어드미턴스 */
  y: C;
  /** 전원이 정상일 때 단자 사이 전압 (전압강하의 기준) */
  vSup: number;
  /** 이어진 전원 극으로 정해진 전압 (어디에도 안 닿으면 null) */
  vConn: number | null;
  rating: { w: number; pf: number; va: number; out: number };
}

export interface LoadState {
  /** 단자 전압 (3상은 선간) */
  v: number;
  /** 전류 (3상은 가장 큰 상) */
  i: number;
  /** 유효 전력 (W) */
  p: number;
}

export interface PowerState {
  shorted: boolean;
  /** 전선 (그린 선) 마다 전류 (A) */
  wireI: Map<string, number>;
  /** 접점이 있는 부품마다 가장 큰 극의 전류 (A) */
  partI: Map<string, number>;
  loads: Map<string, LoadState>;
  /** 전원 극마다 내보내는 전류 (A) */
  supply: Map<string, number>;
  /** 점의 전압 (기준 0 V 에 대한 크기) */
  voltAt: (x: number, y: number) => number | null;
  /** 변압기마다 2차 (X1 X2 X3) 로 나가는 전류 (복소수) */
  trI: Map<string, [number, number][]>;
  /** 두 점 사이 전압 (전압계) */
  voltBetween: (a: [number, number], b: [number, number]) => number | null;
}

const key = (p: Pt) => `${p[0]},${p[1]}`;

interface Src {
  node: number;
  pole: string;
}

export class PowerModel {
  readonly vln: number;
  readonly vll: number;
  private readonly nodeOf = new Map<string, number>();
  readonly pts: Pt[] = [];
  readonly segs: Seg[] = [];
  readonly cables: Cable[] = [];
  /** 모든 전선을 꺾여 이어진 한 가닥씩 */
  readonly runs: Run[] = [];
  readonly poles: { c: Conductor; a: number; b: number }[] = [];
  readonly loads: LoadDef[] = [];
  private readonly srcs: Src[] = [];
  private readonly smps: { part: Part; p: number; m: number }[] = [];
  /** 3상 변압기: 1차 · 2차 단자 점 */
  readonly trs: { part: Part; h: number[]; x: number[]; x0: number }[] = [];
  /** 제어용 변압기: 1차 H1 · H2, 2차 X1 · X2 단자 점 */
  readonly ctrs: { part: Part; h: [number, number]; x: [number, number] }[] = [];
  /** 한전 수전점 (처음 것) */
  readonly utility: Part | null;
  /** 특고압 쪽 전선 (저압 허용전류 표로 검토하지 않는다) */
  readonly hvWires = new Set<string>();
  /** 부품마다 단자 점 */
  readonly partNodes = new Map<string, number[]>();
  /** 점마다: 전원에서 오는 길의 마지막 차단기, 케이블 길이 합 (m), 전원에서의 거리 (칸 수) */
  readonly prot: (Part | null)[] = [];
  readonly pathLen: number[] = [];
  readonly depth: number[] = [];
  /** 전원 쪽으로 한 칸 (점 번호, 없으면 -1) 과 그때 지나는 케이블 번호 */
  private readonly via: number[] = [];
  private readonly viaCable: number[] = [];
  /** 점에 있는 단자 이름 (기기 기호 + 단자 번호) 과 기기 기호 */
  readonly pinName = new Map<number, string>();
  readonly pinDev = new Map<number, string>();
  /** 점에 단자가 있는 차단기 */
  private readonly breakerAt = new Map<number, Part>();
  private readonly phasor: Record<string, C>;
  readonly sys: SystemVolts;

  constructor(
    readonly circuit: Circuit,
    readonly model: CircuitModel,
  ) {
    // 전원 계통 (기본 3상 4선식 380/220 V, 상전압 220 V 기준)
    this.sys = systemVolts(circuit);
    this.vln = this.sys.vln;
    this.vll = this.sys.vll;
    this.utility = circuit.parts.find((p) => p.type === 'r_kepco') ?? null;
    // 특고압 (한전 수전점 쪽) 세 상: 저압과 섞이면 단락
    const hv = ((this.utility?.kv ?? 22.9) * 1000) / Math.sqrt(3);
    const s3 = Math.sqrt(3) / 2;
    this.phasor = { ...this.sys.phasor, ...ctrPhasors(circuit), H1: [hv, 0], H2: [-hv / 2, -hv * s3], H3: [-hv / 2, hv * s3] };

    const node = (p: Pt): number => {
      const k = key(p);
      let i = this.nodeOf.get(k);
      if (i === undefined) {
        i = this.pts.length;
        this.nodeOf.set(k, i);
        this.pts.push(p);
      }
      return i;
    };
    const pinNode = new Map<string, number>();
    const pinsAt = new Set<number>();
    for (const p of circuit.parts) {
      if (p.type === 'text' || p.type === 'r_panel') continue;
      const defs = partPins(p);
      pinPositions(p).forEach((pt, i) => {
        if (defs[i]?.air) return;
        const n = node(pt);
        pinNode.set(`${p.id}:${i}`, n);
        this.partNodes.set(p.id, [...(this.partNodes.get(p.id) ?? []), n]);
        pinsAt.add(n);
        if (BREAKER.has(p.type) && !this.breakerAt.has(n)) this.breakerAt.set(n, p);
        const dev = p.tag.trim() || (p.type === 'src' || p.type === 'r_term' ? p.pole ?? 'L' : partKindName(p.type));
        if (!this.pinName.has(n)) {
          this.pinName.set(n, [dev, p.type === 'src' || p.type === 'r_term' ? '' : defs[i]?.label ?? ''].filter(Boolean).join(' '));
          // 전원 단자는 극마다 다른 기기로 보지 않고 '전원' 하나로 (3상 세 가닥을 한 줄로 묶기 위해)
          this.pinDev.set(n, p.type === 'src' || p.type === 'r_term' || p.type === 'src3' ? tr('전원', 'Supply') : dev);
        }
      });
    }
    // 공압 배관은 뺀다. 부스바 막대는 넣는다
    const wires = circuitWires(circuit).filter((w) => {
      const n = model.net.wireNet.get(w.id);
      return n === undefined || !model.airNets.has(n);
    });
    // 특고압 쪽 전선: 케이블 규격이 있어도 저압 표로 보지 않고 전류만 (임피던스 0)
    const reach0 = this.staticPoles();
    for (const w of wires) {
      const n = model.net.wireNet.get(w.id);
      if (n !== undefined && reach0(n).some((x) => x === 'H1' || x === 'H2' || x === 'H3')) this.hvWires.add(w.id);
    }
    const ends = new Map<number, Wire[]>();
    for (const w of wires) for (const e of [w.a, w.b]) ends.set(node(e), [...(ends.get(node(e)) ?? []), w]);
    const all = this.pts.map((p, i) => ({ p, i }));
    const onInterior = new Set<number>();
    const cuts = new Map<string, number[]>();
    for (const w of wires) {
      const horiz = w.a[1] === w.b[1];
      const vert = w.a[0] === w.b[0];
      const list = [node(w.a), node(w.b)];
      if (horiz || vert) {
        const lo = horiz ? Math.min(w.a[0], w.b[0]) : Math.min(w.a[1], w.b[1]);
        const hi = horiz ? Math.max(w.a[0], w.b[0]) : Math.max(w.a[1], w.b[1]);
        const fixed = horiz ? w.a[1] : w.a[0];
        for (const { p, i } of all) {
          if (horiz ? p[1] === fixed && p[0] > lo && p[0] < hi : p[0] === fixed && p[1] > lo && p[1] < hi) {
            list.push(i);
            onInterior.add(i);
          }
        }
        const pos = (i: number) => (horiz ? this.pts[i][0] : this.pts[i][1]);
        cuts.set(w.id, list.sort((x, y) => pos(x) - pos(y)));
      } else {
        const [ax, ay] = w.a;
        const dx = w.b[0] - ax;
        const dy = w.b[1] - ay;
        for (const { p, i } of all) {
          if (onWireInterior(w, p[0], p[1])) {
            list.push(i);
            onInterior.add(i);
          }
        }
        const pos = (i: number) => (this.pts[i][0] - ax) * dx + (this.pts[i][1] - ay) * dy;
        cuts.set(w.id, list.sort((x, y) => pos(x) - pos(y)));
      }
    }
    // 부스바 막대 위의 점 (탭 자리) 은 '분기점' 대신 그 부스바 이름 + 상
    for (const w of wires) {
      const k = w.id.indexOf('~bar');
      if (k < 0) continue;
      const bus = circuit.parts.find((p) => p.id === w.id.slice(0, k));
      if (!bus) continue;
      const dev = bus.tag.trim() || partKindName(bus.type);
      const phase = BUS_PHASES[Number(w.id.slice(k + 4))] ?? '';
      for (const n of cuts.get(w.id)!) {
        if (this.pinName.has(n)) continue;
        this.pinName.set(n, `${dev} ${phase}`);
        this.pinDev.set(n, dev);
      }
    }
    // 케이블: 규격이 같은 선이 모퉁이 (선 끝 둘만 만나는 점) 로 이어진 한 가닥
    const group = new Map<string, string>();
    const find = (id: string): string => {
      const p = group.get(id) ?? id;
      if (p === id) return id;
      const r = find(p);
      group.set(id, r);
      return r;
    };
    const live = (w: Wire) => !!w.cable && w.cable.len > 0 && w.cable.mm2 > 0 && !this.hvWires.has(w.id);
    for (const [n, ws] of ends) {
      if (ws.length !== 2 || pinsAt.has(n) || onInterior.has(n)) continue;
      const [a, b] = ws;
      // 규격이 같은 선끼리, 규격이 없는 선끼리 한 가닥
      if (a.id !== b.id && live(a) === live(b) && (!live(a) || JSON.stringify(a.cable) === JSON.stringify(b.cable))) group.set(find(a.id), find(b.id));
    }
    const cableOf = new Map<string, number>();
    for (const w of wires) {
      if (!live(w)) continue;
      const root = find(w.id);
      let ci = cableOf.get(root);
      if (ci === undefined) {
        ci = this.cables.length;
        cableOf.set(root, ci);
        this.cables.push({ spec: w.cable!, wires: [], drawn: 0, z: cableZ(w.cable!), ends: [] });
      }
      cableOf.set(w.id, ci);
      const c = this.cables[ci];
      c.wires.push(w.id);
      c.drawn += Math.abs(w.a[0] - w.b[0]) + Math.abs(w.a[1] - w.b[1]);
    }
    for (const w of wires) {
      const list = cuts.get(w.id)!;
      const ci = cableOf.get(w.id) ?? -1;
      for (let i = 1; i < list.length; i++) {
        const [a, b] = [list[i - 1], list[i]];
        const drawn = Math.abs(this.pts[a][0] - this.pts[b][0]) + Math.abs(this.pts[a][1] - this.pts[b][1]);
        if (drawn > 0) this.segs.push({ wire: w.id, a, b, drawn, cable: ci });
      }
    }
    const runOf = new Map<string, number>();
    for (const w of wires) {
      const root = find(w.id);
      let ri = runOf.get(root);
      if (ri === undefined) {
        ri = this.runs.length;
        runOf.set(root, ri);
        this.runs.push({ wires: [], cable: live(w) ? cableOf.get(w.id) ?? -1 : -1, ends: [], drawn: 0 });
      }
      this.runs[ri].wires.push(w.id);
      this.runs[ri].drawn += Math.abs(w.a[0] - w.b[0]) + Math.abs(w.a[1] - w.b[1]);
    }
    const byId = new Map(wires.map((w) => [w.id, w]));
    for (const r of this.runs) {
      const count = new Map<number, number>();
      for (const id of r.wires) for (const e of [byId.get(id)!.a, byId.get(id)!.b]) count.set(node(e), (count.get(node(e)) ?? 0) + 1);
      r.ends = [...count].filter(([, k]) => k === 1).map(([n]) => n);
      if (r.cable >= 0) this.cables[r.cable].ends = r.ends;
    }

    // 접점 (극), 전원, 부하
    for (const c of model.conductors) {
      const a = pinNode.get(`${c.part.id}:${c.ia}`);
      const b = pinNode.get(`${c.part.id}:${c.ib}`);
      if (a !== undefined && b !== undefined && a !== b) this.poles.push({ c, a, b });
    }
    for (const p of circuit.parts) {
      const pin = (i: number) => pinNode.get(`${p.id}:${i}`)!;
      // 계통에 없는 극은 전원이 아니다 (떠 있는 단자)
      if (p.type === 'src' || p.type === 'r_term') {
        const pole = POLE_IDENTITY[p.pole ?? 'L'];
        if (this.phasor[pole]) this.srcs.push({ node: pin(0), pole });
      } else if (p.type === 'src3') ['L1', 'L2', 'L3'].forEach((id, i) => this.phasor[id] && this.srcs.push({ node: pin(i), pole: id }));
      else if (p.type === 'r_kepco') ['H1', 'H2', 'H3'].forEach((id, i) => this.srcs.push({ node: pin(i), pole: id }));
      else if (p.type === 'smps' || p.type === 'r_smps') this.smps.push({ part: p, p: pin(2), m: pin(3) });
      else if (p.type === 'r_tr3') this.trs.push({ part: p, h: [pin(0), pin(1), pin(2)], x: [pin(3), pin(4), pin(5)], x0: pin(6) });
      else if (p.type === 'r_ctr') this.ctrs.push({ part: p, h: [pin(0), pin(1)], x: [pin(2), pin(3)] });
    }
    const hasAc = this.srcs.some((s) => s.pole !== '+24V' && s.pole !== '0V' && s.pole[0] !== 'H') || this.trs.length > 0;
    const reach = this.staticPoles();
    for (const p of circuit.parts) {
      const def = PARTS[p.type];
      // 2단 속도 · 단상 가역 전동기는 전원이 걸리는 단자가 운전에 따라 바뀌어 아직 해석하지 않는다
      if (!def.load || p.type === 'r_motor2s' || p.type === 'r_motor1') continue;
      const rating = loadRating(p);
      if (!rating) continue;
      const six = p.type === 'r_motor6';
      const three = THREE.has(p.type);
      const idx = six ? [0, 1, 2, 3, 4, 5] : three ? [0, 1, 2] : def.selfCoil ?? def.loadPins ?? [0, 1];
      const nodes = idx.map((i) => pinNode.get(`${p.id}:${i}`)!);
      if (nodes.some((n) => n === undefined)) continue;
      let vSup = three ? this.vll : hasAc ? this.sys.v1 : 24;
      let vConn: number | null = three ? this.vll : null;
      if (!three) {
        // 두 단자가 닿는 전원 극으로 정상 전압을 정한다 (L-N 220, L-L 380, 직류 24)
        const [A, B] = idx.map((i) => reach(model.net.pinNet.get(`${p.id}:${i}`)!));
        // 한쪽이 중성선 (N · 0V) 인 짝을 먼저 본다 (정역 회로처럼 여러 상이 닿을 수 있는 단자)
        let toNeutral = 0;
        let between = 0;
        for (const a of A) {
          for (const b of B) {
            if (a === b || !this.phasor[a] || !this.phasor[b] || POLE_SYSTEM[a] !== POLE_SYSTEM[b] || POLE_SYSTEM[a] === 'pe' || POLE_SYSTEM[a] === 'hv') continue;
            const v = cabs(csub(this.phasor[a], this.phasor[b]));
            if (a === 'N' || b === 'N' || a === '0V' || b === '0V' || a === 'X2' || b === 'X2') toNeutral = Math.max(toNeutral, v);
            else between = Math.max(between, v);
          }
        }
        if (toNeutral > 0 || between > 0) vSup = vConn = toNeutral > 0 ? toNeutral : between;
      }
      const vRated = p.volt && p.volt > 0 ? p.volt : vSup;
      // S = V²/|Z| (3상 Y 는 선간 전압으로, 6단자 전동기는 Δ 정격 권선 3개), 뒤진 역률이면 유도성
      const yAbs = (six ? rating.va / 3 : rating.va) / (vRated * vRated);
      const sin = Math.sqrt(Math.max(0, 1 - rating.pf * rating.pf));
      this.loads.push({ part: p, nodes, three, ...(six ? { six: true } : {}), y: [yAbs * rating.pf, -yAbs * sin], vSup, vConn, rating });
    }
    this.buildPaths();
  }

  /** 접점을 모두 닫힌 것으로 볼 때, 넷이 닿는 전원 극 */
  private staticPoles(): (net: number) => string[] {
    const parent = new Map<number, number>();
    const find = (i: number): number => {
      const p = parent.get(i);
      if (p === undefined || p === i) return i;
      const r = find(p);
      parent.set(i, r);
      return r;
    };
    for (const k of this.model.conductors) {
      const [a, b] = [find(k.a), find(k.b)];
      if (a !== b) parent.set(a, b);
    }
    const poles = new Map<number, Set<string>>();
    for (const s of this.model.sources) {
      const g = find(s.net);
      poles.set(g, (poles.get(g) ?? new Set()).add(s.id));
    }
    if (this.smps.length) {
      for (const s of this.model.smpsList) {
        poles.set(find(s.outP), (poles.get(find(s.outP)) ?? new Set()).add('+24V'));
        poles.set(find(s.outM), (poles.get(find(s.outM)) ?? new Set()).add('0V'));
      }
    }
    // 제어용 변압기 2차 (X1 · X2)
    for (const t of this.model.ctrList) t.x.forEach((net, k) => poles.set(find(net), (poles.get(find(net)) ?? new Set()).add(k ? 'X2' : 'X1')));
    // 변압기 2차는 저압 전원 (L1 L2 L3, X0 = N)
    for (const t of this.model.trList)
      [...t.x, t.x0].forEach((net, k) => {
        const id = ['L1', 'L2', 'L3', 'N'][k];
        if (this.sys.phasor[id]) poles.set(find(net), (poles.get(find(net)) ?? new Set()).add(id));
      });
    return (net) => [...(poles.get(find(net)) ?? [])];
  }

  /** 변압기 2차 단자를 전원으로: X1 X2 X3 = L1 L2 L3, X0 = N (계통에 있는 극만) */
  private trSources(t: { x: number[]; x0: number }): Src[] {
    const out: Src[] = [];
    t.x.forEach((node, k) => this.phasor[`L${k + 1}`] && out.push({ node, pole: `L${k + 1}` }));
    if (this.phasor.N) out.push({ node: t.x0, pole: 'N' });
    return out;
  }

  /** 전원에서 퍼져 나가며: 지나온 마지막 차단기, 케이블 길이 */
  private buildPaths(): void {
    const n = this.pts.length;
    const adj: { to: number; part?: Part; len: number; cable: number }[][] = Array.from({ length: n }, () => []);
    for (const s of this.segs) {
      const len = s.cable >= 0 ? (this.cables[s.cable].spec.len * s.drawn) / Math.max(1e-9, this.cables[s.cable].drawn) : 0;
      adj[s.a].push({ to: s.b, len, cable: s.cable });
      adj[s.b].push({ to: s.a, len, cable: s.cable });
    }
    for (const p of this.poles) {
      adj[p.a].push({ to: p.b, part: p.c.part, len: 0, cable: -1 });
      adj[p.b].push({ to: p.a, part: p.c.part, len: 0, cable: -1 });
    }
    for (let i = 0; i < n; i++) {
      this.prot.push(null);
      this.pathLen.push(0);
      this.depth.push(Infinity);
      this.via.push(-1);
      this.viaCable.push(-1);
    }
    // N · PE · 0V 쪽에서 거슬러 오는 길은 차단기 판정에 쓰지 않도록 상 (L · +24V) 에서 먼저 퍼진다
    const neutralSide = (s: Src) => Number(s.pole === 'N' || s.pole === 'PE' || s.pole === '0V' || s.pole === 'X2');
    const order = [
      ...this.srcs,
      ...this.trs.flatMap((t) => this.trSources(t)),
      ...this.ctrs.flatMap((t): Src[] => [
        { node: t.x[0], pole: 'X1' },
        { node: t.x[1], pole: 'X2' },
      ]),
      ...this.smps.flatMap((s): Src[] => [
        { node: s.p, pole: '+24V' },
        { node: s.m, pole: '0V' },
      ]),
    ].sort((a, b) => neutralSide(a) - neutralSide(b));
    const queue: number[] = [];
    for (const s of order) {
      if (this.depth[s.node] !== Infinity) continue;
      this.depth[s.node] = 0;
      queue.push(s.node);
    }
    for (let q = 0; q < queue.length; q++) {
      const u = queue[q];
      for (const e of adj[u]) {
        if (this.depth[e.to] !== Infinity) continue;
        this.depth[e.to] = this.depth[u] + 1;
        this.prot[e.to] = e.part && BREAKER.has(e.part.type) ? e.part : this.prot[u];
        this.pathLen[e.to] = this.pathLen[u] + e.len;
        this.via[e.to] = u;
        this.viaCable[e.to] = e.cable;
        queue.push(e.to);
      }
    }
  }

  /** 그 점에 전기를 대는 전원 단자의 점 (전원에서 닿지 않으면 -1) */
  rootOf(nd: number): number {
    if (this.depth[nd] === Infinity) return -1;
    let u = nd;
    for (let guard = 0; this.via[u] >= 0 && guard < 100000; guard++) u = this.via[u];
    return u;
  }

  /** 그 점에서 전원까지 거슬러 가며 지나는 케이블 */
  pathCables(nd: number): number[] {
    const out = new Set<number>();
    for (let u = nd, guard = 0; u >= 0 && guard < 100000; u = this.via[u], guard++) if (this.viaCable[u] >= 0) out.add(this.viaCable[u]);
    return [...out];
  }

  /** 한 가닥의 양 끝: [단자 이름, 기기 기호] (전원 쪽이 먼저) */
  runEnds(r: Run): { name: string; dev: string }[] {
    const ends = [...r.ends].sort((a, b) => this.depth[a] - this.depth[b]);
    const end = (n: number | undefined) => ({ name: n === undefined ? '' : this.pinName.get(n) ?? tr('분기점', 'junction'), dev: n === undefined ? '' : this.pinDev.get(n) ?? tr('분기점', 'junction') });
    return [end(ends[0]), end(ends[ends.length - 1])];
  }

  /** 한 가닥을 보호하는 차단기 (전원 쪽 끝에서 가장 가까운 것) */
  runBreaker(r: Run): Part | null {
    const tap = this.tapBreaker(r.ends, r.cable >= 0 ? this.cables[r.cable].spec : null, r.drawn);
    if (tap) return tap;
    const ids = new Set(r.wires);
    const nodes = this.segs.filter((s) => ids.has(s.wire)).flatMap((s) => [s.a, s.b]);
    let best = -1;
    for (const nd of nodes.length ? nodes : r.ends) if (best < 0 || this.depth[nd] < this.depth[best]) best = nd;
    return (best < 0 ? null : this.prot[best]) ?? this.endBreaker(r.ends);
  }

  /**
   * 위쪽에 차단기가 없는 가닥 (전원에서 메인 차단기까지) 은 그 끝에 물린 차단기가 전류를 제한한다:
   * 중간에 분기가 없으면 과부하 보호 장치는 선의 어느 쪽에 있어도 된다
   */
  private endBreaker(ends: number[]): Part | null {
    for (const nd of ends) if (this.breakerAt.has(nd)) return this.breakerAt.get(nd)!;
    return null;
  }

  /**
   * 3 m 이내 분기 (KEC 212.4.2, KS C IEC 60364-4-43 433.2.2): 분기점에서 3 m 안에 과부하 보호 장치가 있고
   * 그 사이에 다른 분기가 없으면 그 장치가 선을 보호한다. 판넬 안 부스바 → 분기 차단기 탭이 이 경우다
   * (단락 보호는 위쪽 차단기가 맡는다)
   */
  tapBreaker(ends: number[], spec: CableSpec | null, drawn: number): Part | null {
    if (ends.length !== 2 || spec?.kind === 'bus') return null;
    if ((spec ? spec.len : drawnLength(drawn)) > TAP_M) return null;
    const deep = this.depth[ends[0]] > this.depth[ends[1]] ? ends[0] : ends[1];
    const br = this.breakerAt.get(deep);
    // 위쪽에 이미 다른 차단기가 있을 때만 (메인 차단기 앞의 인입선은 그대로)
    const up = this.prot[deep === ends[0] ? ends[1] : ends[0]];
    return br && up && up.id !== br.id ? br : null;
  }

  /** 3 m 이내 분기로 끝의 차단기가 보호하는 케이블 · 가닥인가 */
  cableIsTap(ci: number): boolean {
    const c = this.cables[ci];
    return !!this.tapBreaker(c.ends, c.spec, c.drawn);
  }
  runIsTap(r: Run): boolean {
    return !!this.tapBreaker(r.ends, r.cable >= 0 ? this.cables[r.cable].spec : null, r.drawn);
  }

  /** 케이블을 보호하는 차단기 (전원 쪽 끝에서 가장 가까운 것) */
  cableBreaker(ci: number): Part | null {
    const c = this.cables[ci];
    const tap = this.tapBreaker(c.ends, c.spec, c.drawn);
    if (tap) return tap;
    const nodes = this.segs.filter((s) => s.cable === ci).flatMap((s) => [s.a, s.b]);
    let best = -1;
    for (const nd of nodes.length ? nodes : c.ends) if (best < 0 || this.depth[nd] < this.depth[best]) best = nd;
    return (best < 0 ? null : this.prot[best]) ?? this.endBreaker(c.ends);
  }

  /** 케이블 양 끝: [단자 이름, 기기 기호] (전원 쪽이 먼저) */
  cableEnds(ci: number): { name: string; dev: string }[] {
    const c = this.cables[ci];
    const ends = [...c.ends].sort((a, b) => this.depth[a] - this.depth[b]);
    const end = (n: number | undefined) => ({ name: n === undefined ? '' : this.pinName.get(n) ?? tr('분기점', 'junction'), dev: n === undefined ? '' : this.pinDev.get(n) ?? tr('분기점', 'junction') });
    return [end(ends[0]), end(ends[ends.length - 1])];
  }

  /**
   * 그 순간의 상태에서 전류 · 전압을 푼다.
   * 제어용 변압기는 먼저 2차만 풀어 2차가 쓰는 전력을 구한 뒤, 그 전력을 1차 H1-H2 사이의 부하 (ctrY = 어드미턴스) 로 넣어 다시 푼다
   */
  solve(sim: CircuitSim, ctrY?: Map<string, C>): PowerState {
    const n = this.pts.length;
    const out: PowerState = { shorted: false, wireI: new Map(), partI: new Map(), loads: new Map(), supply: new Map(), voltAt: () => null, trI: new Map(), voltBetween: () => null };
    // 1) 임피던스 0 으로 이어진 점 묶기
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    interface Ideal {
      a: number;
      b: number;
      seg: number;
      pole: number;
    }
    const ideal: Ideal[] = [];
    this.segs.forEach((s, i) => s.cable < 0 && ideal.push({ a: s.a, b: s.b, seg: i, pole: -1 }));
    this.poles.forEach((p, i) => sim.conductorClosed(p.c) && ideal.push({ a: p.a, b: p.b, seg: -1, pole: i }));
    for (const e of ideal) {
      const [ra, rb] = [find(e.a), find(e.b)];
      if (ra !== rb) parent[ra] = rb;
    }
    // 2) 전압이 정해진 묶음 (전원). 한 묶음에 서로 다른 전압이 닿으면 단락
    const srcs = [...this.srcs];
    for (const s of this.smps) if (sim.powered.get(s.part.id)) srcs.push({ node: s.p, pole: '+24V' }, { node: s.m, pole: '0V' });
    const ctrOn = this.ctrs.filter((t) => sim.powered.get(t.part.id));
    for (const t of ctrOn) srcs.push({ node: t.x[0], pole: 'X1' }, { node: t.x[1], pole: 'X2' });
    // 1차에 특고압이 들어온 변압기의 2차는 저압 전원 (전압강하는 변압기 2차 단자부터 본다)
    const trOn = this.trs.filter((t) => sim.powered.get(t.part.id));
    for (const t of trOn) srcs.push(...this.trSources(t));
    const fixed = new Map<number, C>();
    for (const s of srcs) {
      const r = find(s.node);
      const v = this.phasor[s.pole] ?? [0, 0];
      const cur = fixed.get(r);
      if (cur && cabs(csub(cur, v)) > 1e-6) {
        out.shorted = true;
        return out;
      }
      fixed.set(r, v);
    }
    // 3) 임피던스 요소: 케이블 토막, 부하. 미지수 = 전압이 정해지지 않은 묶음 + 3상 부하의 중성점
    const unknown = new Map<number, number>();
    const idx = (r: number) => {
      if (fixed.has(r)) return -1;
      let i = unknown.get(r);
      if (i === undefined) {
        i = unknown.size;
        unknown.set(r, i);
      }
      return i;
    };
    interface El {
      a: number;
      b: number;
      y: C;
    }
    const els: El[] = [];
    const segEl = new Map<number, number>();
    this.segs.forEach((s, i) => {
      if (s.cable < 0) return;
      const c = this.cables[s.cable];
      const f = s.drawn / Math.max(1e-9, c.drawn);
      const z: C = [Math.max(1e-9, c.z[0] * f), c.z[1] * f];
      const [a, b] = [find(s.a), find(s.b)];
      if (a === b) return;
      segEl.set(i, els.length);
      els.push({ a, b, y: cinv(z) });
    });
    const loadEl: number[][] = [];
    const SIX_WINDINGS: readonly [number, number][] = [
      [0, 4],
      [1, 5],
      [2, 3],
    ];
    let star = n;
    for (const l of this.loads) {
      const roots = l.nodes.map(find);
      if (l.six) {
        loadEl.push(SIX_WINDINGS.map(([ia, ib]) => (roots[ia] !== roots[ib] ? els.push({ a: roots[ia], b: roots[ib], y: l.y }) - 1 : -1)));
      } else if (l.three) {
        const s = star++;
        loadEl.push(roots.map((r) => els.push({ a: r, b: s, y: l.y }) - 1));
      } else if (roots[0] !== roots[1]) loadEl.push([els.push({ a: roots[0], b: roots[1], y: l.y }) - 1]);
      else loadEl.push([]);
    }
    // 제어용 변압기 1차: 2차가 쓰는 만큼의 부하
    const ctrEl: { t: { part: Part; h: [number, number]; x: [number, number] }; e: number }[] = [];
    for (const t of ctrOn) {
      const y = ctrY?.get(t.part.id);
      const [a, b] = [find(t.h[0]), find(t.h[1])];
      if (y && a !== b) ctrEl.push({ t, e: els.push({ a, b, y }) - 1 });
    }
    for (const e of els) {
      idx(e.a);
      idx(e.b);
    }
    const m = unknown.size;
    const A: Float64Array[] = Array.from({ length: m }, () => new Float64Array(2 * (m + 1)));
    const addY = (i: number, j: number, y: C) => {
      A[i][2 * j] += y[0];
      A[i][2 * j + 1] += y[1];
    };
    const volt = (r: number): C => fixed.get(r) ?? [0, 0];
    for (const e of els) {
      const [i, j] = [idx(e.a), idx(e.b)];
      if (i >= 0) addY(i, i, e.y);
      if (j >= 0) addY(j, j, e.y);
      if (i >= 0 && j >= 0) {
        addY(i, j, [-e.y[0], -e.y[1]]);
        addY(j, i, [-e.y[0], -e.y[1]]);
      } else if (i >= 0) addY(i, m, cmul(e.y, volt(e.b)));
      else if (j >= 0) addY(j, m, cmul(e.y, volt(e.a)));
    }
    // 어디에도 닿지 않은 마디가 행렬을 깨지 않도록 아주 작은 누설
    for (let i = 0; i < m; i++) A[i][2 * i] += 1e-9;
    const x = solveComplex(A, m);
    const V = (r: number): C => {
      const f = fixed.get(r);
      if (f) return f;
      const i = unknown.get(r);
      return i === undefined ? [0, 0] : x[i];
    };
    // 4) 요소 전류, 점마다 임피던스 요소로 나가는 전류
    const demand: C[] = Array.from({ length: n }, () => [0, 0] as C);
    const segI = new Float64Array(this.segs.length);
    for (const [si, ei] of segEl) {
      const s = this.segs[si];
      const e = els[ei];
      const cur = cmul(csub(V(e.a), V(e.b)), e.y);
      segI[si] = cabs(cur);
      demand[s.a] = cadd(demand[s.a], cur);
      demand[s.b] = csub(demand[s.b], cur);
    }
    this.loads.forEach((l, li) => {
      const el = loadEl[li];
      if (!el.length) {
        out.loads.set(l.part.id, { v: 0, i: 0, p: 0 });
        return;
      }
      let iMax = 0;
      let p = 0;
      let qSum = 0;
      el.forEach((ei, k) => {
        if (ei < 0) return;
        const e = els[ei];
        const dv = csub(V(e.a), V(e.b));
        const cur = cmul(dv, e.y);
        iMax = Math.max(iMax, cabs(cur));
        p += dv[0] * cur[0] + dv[1] * cur[1];
        qSum += dv[1] * cur[0] - dv[0] * cur[1];
        if (l.six) {
          const [ia, ib] = SIX_WINDINGS[k];
          demand[l.nodes[ia]] = cadd(demand[l.nodes[ia]], cur);
          demand[l.nodes[ib]] = csub(demand[l.nodes[ib]], cur);
        } else {
          const nd = l.nodes[k];
          demand[nd] = cadd(demand[nd], cur);
          if (!l.three) demand[l.nodes[1]] = csub(demand[l.nodes[1]], cur);
        }
      });
      const tv = l.nodes.map((nd) => V(find(nd)));
      const v = l.three ? (cabs(csub(tv[0], tv[1])) + cabs(csub(tv[1], tv[2])) + cabs(csub(tv[2], tv[0]))) / 3 : cabs(csub(tv[0], tv[1]));
      const i = l.six ? (v > 1e-6 ? Math.hypot(p, qSum) / (Math.sqrt(3) * v) : iMax) : iMax;
      out.loads.set(l.part.id, { v, i, p });
    });
    for (const { t, e } of ctrEl) {
      const cur = cmul(csub(V(els[e].a), V(els[e].b)), els[e].y);
      demand[t.h[0]] = cadd(demand[t.h[0]], cur);
      demand[t.h[1]] = csub(demand[t.h[1]], cur);
    }
    // 5) 임피던스 0 인 선 · 접점의 전류: 전원에서 퍼지는 나무를 따라 아래쪽 전류의 합
    const adj: { to: number; e: number }[][] = Array.from({ length: n }, () => []);
    ideal.forEach((e, i) => {
      adj[e.a].push({ to: e.b, e: i });
      adj[e.b].push({ to: e.a, e: i });
    });
    const seen = new Uint8Array(n);
    const order: number[] = [];
    const up = new Int32Array(n).fill(-1);
    const upEdge = new Int32Array(n).fill(-1);
    const rootPole = new Map<number, string>();
    const bfs = (root: number) => {
      seen[root] = 1;
      let q = order.length;
      order.push(root);
      for (; q < order.length; q++) {
        const u = order[q];
        for (const a of adj[u]) {
          if (seen[a.to]) continue;
          seen[a.to] = 1;
          up[a.to] = u;
          upEdge[a.to] = a.e;
          order.push(a.to);
        }
      }
    };
    for (const s of srcs) {
      if (seen[s.node]) continue;
      rootPole.set(s.node, s.pole);
      bfs(s.node);
    }
    for (let i = 0; i < n; i++) if (!seen[i] && adj[i].length) bfs(i);
    const accumulate = (dem: C[]) => {
      const sub: C[] = dem.map((d) => [d[0], d[1]] as C);
      const flow = new Float64Array(ideal.length);
      for (let q = order.length - 1; q >= 0; q--) {
        const u = order[q];
        if (up[u] >= 0) {
          flow[upEdge[u]] = cabs(sub[u]);
          sub[up[u]] = cadd(sub[up[u]], sub[u]);
        }
      }
      return { sub, flow };
    };
    let { sub, flow } = accumulate(demand);
    // 제어용 변압기: 2차 X1 에서 나가는 전류로 2차 전력 S = V2 × I2* → 1차 부하 어드미턴스 y = S* / |V1|² 로 다시 푼다
    if (!ctrY && ctrOn.length) {
      const ys = new Map<string, C>();
      for (const t of ctrOn) {
        if (!rootPole.has(t.x[0])) continue;
        const i2 = sub[t.x[0]];
        const s2 = cmul(csub(V(find(t.x[0])), V(find(t.x[1]))), [i2[0], -i2[1]]);
        const v1 = cabs(csub(V(find(t.h[0])), V(find(t.h[1]))));
        if (cabs(s2) > 1e-9 && v1 > 1) ys.set(t.part.id, [s2[0] / (v1 * v1), -s2[1] / (v1 * v1)]);
      }
      if (ys.size) return this.solve(sim, ys);
    }
    // 변압기: 2차로 나가는 전류 (상마다 복소수) → 1차 (특고압) 로 들어가는 전류 = 2차 × 전압비 (Δ-Y 의 30° 는 무시)
    if (trOn.length) {
      const dem2 = demand.map((d) => [d[0], d[1]] as C);
      for (const t of trOn) {
        const i2 = t.x.map((nd) => (rootPole.has(nd) ? sub[nd] : ([0, 0] as C)));
        out.trI.set(t.part.id, i2);
        const kv1 = t.part.kv && t.part.kv > 0 ? t.part.kv : this.utility?.kv && this.utility.kv > 0 ? this.utility.kv : 22.9;
        const ratio = this.vll / (1000 * kv1);
        t.h.forEach((nd, k) => (dem2[nd] = cadd(dem2[nd], [i2[k][0] * ratio, i2[k][1] * ratio])));
      }
      ({ sub, flow } = accumulate(dem2));
    }
    for (const [u, pole] of rootPole) out.supply.set(pole, (out.supply.get(pole) ?? 0) + cabs(sub[u]));
    ideal.forEach((e, i) => {
      if (e.seg >= 0) segI[e.seg] = flow[i];
      else {
        const id = this.poles[e.pole].c.part.id;
        out.partI.set(id, Math.max(out.partI.get(id) ?? 0, flow[i]));
      }
    });
    this.segs.forEach((s, i) => out.wireI.set(s.wire, Math.max(out.wireI.get(s.wire) ?? 0, segI[i])));
    out.voltAt = (px, py) => {
      const nd = this.nodeOf.get(`${px},${py}`);
      return nd === undefined ? null : cabs(V(find(nd)));
    };
    // 전압이 정해지지 않은 (어느 전원에도 닿지 않은) 점은 전압계가 0 을 가리킨다
    const known = (nd: number) => fixed.has(find(nd)) || unknown.has(find(nd));
    out.voltBetween = (a, b) => {
      const [na, nb] = [this.nodeOf.get(`${a[0]},${a[1]}`), this.nodeOf.get(`${b[0]},${b[1]}`)];
      if (na === undefined || nb === undefined) return null;
      return known(na) && known(nb) ? cabs(csub(V(find(na)), V(find(nb)))) : 0;
    };
    return out;
  }

  /** 상태가 같으면 다시 풀지 않도록: 닫힌 접점과 전원 상태의 서명 */
  signature(sim: CircuitSim): string {
    let s = '';
    for (const p of this.poles) s += sim.conductorClosed(p.c) ? '1' : '0';
    for (const p of this.smps) s += sim.powered.get(p.part.id) ? 'P' : 'p';
    for (const t of this.trs) s += sim.powered.get(t.part.id) ? 'T' : 't';
    for (const t of this.ctrs) s += sim.powered.get(t.part.id) ? 'C' : 'c';
    return s;
  }
}

/** 복소 연립방정식 (부분 피벗 가우스 소거). A 는 m × (m+1) 확대 행렬, 한 칸이 [실수, 허수] */
function solveComplex(A: Float64Array[], m: number): C[] {
  for (let col = 0; col < m; col++) {
    let piv = col;
    let best = 0;
    for (let r = col; r < m; r++) {
      const mag = Math.hypot(A[r][2 * col], A[r][2 * col + 1]);
      if (mag > best) {
        best = mag;
        piv = r;
      }
    }
    if (best < 1e-300) continue;
    if (piv !== col) [A[piv], A[col]] = [A[col], A[piv]];
    const inv = cinv([A[col][2 * col], A[col][2 * col + 1]]);
    for (let r = col + 1; r < m; r++) {
      const f = cmul([A[r][2 * col], A[r][2 * col + 1]], inv);
      if (f[0] === 0 && f[1] === 0) continue;
      for (let k = col; k <= m; k++) {
        const a = A[col][2 * k];
        const b = A[col][2 * k + 1];
        A[r][2 * k] -= f[0] * a - f[1] * b;
        A[r][2 * k + 1] -= f[0] * b + f[1] * a;
      }
    }
  }
  const x: C[] = Array.from({ length: m }, () => [0, 0] as C);
  for (let r = m - 1; r >= 0; r--) {
    let s: C = [A[r][2 * m], A[r][2 * m + 1]];
    for (let k = r + 1; k < m; k++) s = csub(s, cmul([A[r][2 * k], A[r][2 * k + 1]], x[k]));
    const d: C = [A[r][2 * r], A[r][2 * r + 1]];
    x[r] = cabs(d) < 1e-300 ? [0, 0] : cmul(s, cinv(d));
  }
  return x;
}

// ───────────────────────── 검토 (조작 순서 전체에서 가장 나쁜 값) ─────────────────────────

export interface CableRow {
  id: number;
  /** 같은 규격으로 같은 두 기기를 잇는 가닥 수 (3상 급전선은 3) */
  count: number;
  wires: string[];
  from: string;
  to: string;
  spec: CableSpec;
  text: string;
  /** 허용전류 (보정 후), 표 값, 보정계수 */
  iz: number | null;
  /** 가장 클 때의 전류 */
  ib: number;
  /** 이 케이블에서 떨어지는 전압 (V, 한 가닥) */
  dv: number;
  breaker: string;
  breakerAmps: number | null;
  /** 3 m 이내 분기: 아래쪽 (끝에 물린) 차단기가 과부하 보호 */
  tap?: boolean;
}

export interface LoadRow {
  partId: string;
  tag: string;
  name: string;
  /** 정격 (W), 역률 */
  watt: number;
  pf: number;
  three: boolean;
  lighting: boolean;
  /** 정상 전압, 가장 낮을 때의 단자 전압, 가장 클 때의 전류 */
  vSup: number;
  v: number | null;
  i: number;
  dropPct: number | null;
  limit: number;
  /** 전원에서 오는 케이블 길이 합 (m) */
  len: number;
  /** 작은 제어 부하 (코일 · 표시등): 용량을 적지 않았고 가정값이 20 W 미만 */
  minor: boolean;
  /** 조작 순서에서 한 번이라도 켜졌는가 */
  on: boolean;
  /** 전원에서 이 부하까지 지나는 케이블 (cables 의 id) */
  path: number[];
}

/** 규격을 정하지 않은 전선 (전류는 계산되지만 허용전류 · 전압강하는 검토하지 못한다) */
export interface BareRow {
  wires: string[];
  count: number;
  from: string;
  to: string;
  ib: number;
  breaker: string;
  breakerAmps: number | null;
  tap?: boolean;
  /** XLPE · B1 로 깔 때 권장 굵기 (mm²) */
  suggest: number | null;
  /** 부하 도체 수 (권장 굵기를 고른 기준) 와 그림에서의 길이 (칸, 가장 긴 가닥) */
  cores: 2 | 3;
  drawn: number;
}

export interface BreakerRow {
  partId: string;
  tag: string;
  amps: number | null;
  i: number;
  /** 설치점 (전원 쪽 단자) 의 3상 단락 전류 (kA, 변압기 · 한전 수전점에서 이어질 때만), 차단 용량 (kA) */
  isc: number | null;
  ka: number | null;
}

export interface TransformerRow {
  partId: string;
  tag: string;
  kva: number;
  /** 1차 (kV) · 2차 (V) 정격 전압 */
  kv1: number;
  v2: number;
  /** 가장 클 때의 부하 (kVA) 와 부하율 (%) */
  load: number;
  pct: number;
  /** 2차 정격 전류 · 가장 큰 상 전류, 1차 전류 (A) */
  i2n: number;
  i2: number;
  i1: number;
  /** 전압 변동률 (%, 한전 계통 + 변압기 임피던스에서 떨어지는 전압) */
  reg: number;
  /** 2차 단자의 3상 단락 전류 (kA) */
  isc: number;
}

export interface PowerIssue {
  level: 'error' | 'warn' | 'info';
  msg: string;
  partIds: string[];
  wireIds: string[];
}

export interface PowerAnalysis {
  shorted: boolean;
  cables: CableRow[];
  /** 규격 없는 전선 중 전류가 흐르는 것 (전류가 큰 순서) */
  bare: BareRow[];
  loads: LoadRow[];
  breakers: BreakerRow[];
  issues: PowerIssue[];
  /** 전원 극마다 가장 클 때의 전류 */
  supply: { pole: string; i: number }[];
  /** 가장 클 때의 유효 전력 합 (kW) */
  peakKw: number;
  panels: { partId: string; name: string; kw: number; loads: number }[];
  wireI: Map<string, number>;
  vll: number;
  vln: number;
  /** 전원 계통과 그 이름 ('3상 4선식 380/220 V') */
  system: SystemVolts['system'];
  systemText: string;
  transformers: TransformerRow[];
}

/** 차단기 차단 용량의 표준값 (kA) */
const KA_STEPS = [1.5, 2.5, 5, 10, 14, 18, 25, 35, 42, 50, 65, 85, 100, 125, 150];

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;

/** 그 전류를 흘릴 수 있는 가장 가는 굵기 (보정계수 포함). 표의 가장 굵은 것으로도 안 되면 null */
export function suggestSize(spec: Pick<CableSpec, 'ins' | 'method' | 'cores' | 'amb' | 'group'>, need: number): number | null {
  for (const mm2 of cableSizes(spec.ins, spec.cores, spec.method)) {
    const iz = cableIz({ ...spec, mm2, len: 1 });
    if (iz !== null && iz + 1e-6 >= need) return mm2;
  }
  return null;
}

/** 전압강하 허용값 (%) - KEC 232.3.9 표: 저압 수전 조명 3 · 기타 5, 고압 이상 수전 조명 6 · 기타 8. 100 m 를 넘는 부분은 m 당 0.005%, 0.5% 까지 */
export function dropLimit(supply: 'lv' | 'hv' | undefined, lighting: boolean, len: number): number {
  const base = supply === 'hv' ? (lighting ? 6 : 8) : lighting ? 3 : 5;
  return base + Math.min(0.5, Math.max(0, len - 100) * 0.005);
}

export function analyzePower(c: Circuit, model: CircuitModel = new CircuitModel(c)): PowerAnalysis {
  const pm = new PowerModel(c, model);
  const wireI = new Map<string, number>();
  const partI = new Map<string, number>();
  const loadMax = new Map<string, { i: number; v: number | null }>();
  const supply = new Map<string, number>();
  let shorted = false;
  let peak = 0;
  let last: string | null = null;
  const up = (m: Map<string, number>, k: string, v: number) => v > (m.get(k) ?? 0) && m.set(k, v);
  const useful = pm.loads.length > 0;
  // 변압기: 2차에서 본 전원 임피던스 (한전 계통 + 변압기), 가장 클 때의 부하 · 전류 · 전압 변동
  const trZ = new Map<string, C>();
  for (const t of pm.trs) {
    const z = trImpedance(t.part, pm.vll, pm.utility);
    trZ.set(t.part.id, cadd(z.tr, z.utility));
  }
  const trMax = new Map<string, { s: number; i: number; reg: number }>();
  if (useful) {
    runScenario(c, model, (sim) => {
      const sig = pm.signature(sim);
      if (sig === last) return;
      last = sig;
      if (sim.shorted) {
        shorted = true;
        return;
      }
      const st = pm.solve(sim);
      if (st.shorted) {
        shorted = true;
        return;
      }
      for (const [k, v] of st.wireI) up(wireI, k, v);
      for (const [k, v] of st.partI) up(partI, k, v);
      for (const [k, v] of st.supply) up(supply, k, v);
      let p = 0;
      for (const l of pm.loads) {
        const s = st.loads.get(l.part.id);
        if (!s) continue;
        p += s.p;
        const cur = loadMax.get(l.part.id) ?? { i: 0, v: null };
        cur.i = Math.max(cur.i, s.i);
        // 켜져 있을 때 (정상 전압의 절반 이상) 가장 낮은 전압
        if (s.v > 0.5 * l.vSup) cur.v = cur.v === null ? s.v : Math.min(cur.v, s.v);
        loadMax.set(l.part.id, cur);
      }
      peak = Math.max(peak, p);
      for (const t of pm.trs) {
        const i2 = st.trI.get(t.part.id);
        if (!i2) continue;
        const z = trZ.get(t.part.id)!;
        const cur = trMax.get(t.part.id) ?? { s: 0, i: 0, reg: 0 };
        let s: C = [0, 0];
        i2.forEach((ik, k) => {
          const e = pm.sys.phasor[`L${k + 1}`];
          if (!e) return;
          s = cadd(s, cmul(e, [ik[0], -ik[1]]));
          cur.i = Math.max(cur.i, cabs(ik));
          // 2차 단자 전압 = 기전력 - 전원 임피던스 × 전류
          cur.reg = Math.max(cur.reg, ((cabs(e) - cabs(csub(e, cmul(z, ik)))) / cabs(e)) * 100);
        });
        cur.s = Math.max(cur.s, cabs(s));
        trMax.set(t.part.id, cur);
      }
    });
  }
  const issues: PowerIssue[] = [];
  // 같은 규격으로 같은 두 기기를 잇는 가닥 (3상 급전선의 세 가닥) 은 한 줄로 묶어 가장 큰 전류로 본다
  const grouped = new Map<string, CableRow & { ends: { name: string; dev: string }[] }>();
  pm.cables.forEach((cb, id) => {
    const ib = Math.max(0, ...cb.wires.map((w) => wireI.get(w) ?? 0));
    const br = pm.cableBreaker(id);
    const ends = pm.cableEnds(id);
    const k = `${ends[0].dev}\u0000${ends[1].dev}\u0000${JSON.stringify(cb.spec)}\u0000${br?.id ?? ''}`;
    const row = grouped.get(k);
    if (row) {
      row.count++;
      row.wires.push(...cb.wires);
      row.ib = Math.max(row.ib, ib);
    } else grouped.set(k, { id, count: 1, wires: [...cb.wires], from: '', to: '', ends, spec: cb.spec, text: cableText(cb.spec), iz: cableIz(cb.spec), ib, dv: 0, breaker: br?.tag ?? '', breakerAmps: br ? breakerAmps(br) : null, ...(pm.cableIsTap(id) ? { tap: true } : {}) });
  });
  // 케이블 번호 → 표의 줄 (부하까지의 길을 찾을 때)
  const rowOfCable = new Map<number, number>();
  pm.cables.forEach((cb, id) => {
    const br = pm.cableBreaker(id);
    const ends = pm.cableEnds(id);
    rowOfCable.set(id, grouped.get(`${ends[0].dev}\u0000${ends[1].dev}\u0000${JSON.stringify(cb.spec)}\u0000${br?.id ?? ''}`)!.id);
  });
  const cables: CableRow[] = [...grouped.values()].map(({ ends, ...row }) => {
    const z = cableZ(row.spec);
    const many = row.count > 1;
    // 부스바는 양 끝이 분기점이라 이름 대신 '부스바 (위쪽 차단기)' 로
    if (row.spec.kind === 'bus') {
      // 부스바 부품의 막대는 그 부스바 이름으로, 선으로 그린 부스바는 양 끝 기기로
      const k = row.wires[0].indexOf('~bar');
      const owner = k < 0 ? null : c.parts.find((p) => p.id === row.wires[0].slice(0, k));
      const junction = tr('분기점', 'junction');
      if (owner) return { ...row, from: owner.tag.trim() || tr('부스바', 'Busbar'), to: tr(`부스바 ${row.count}가닥`, `busbar ×${row.count}`), ib: r2(row.ib), dv: r2(row.ib * Math.hypot(z[0], z[1])) };
      return { ...row, from: ends[0].dev && ends[0].dev !== junction ? ends[0].dev : tr('부스바', 'Busbar'), to: `${ends[1].dev && ends[1].dev !== junction ? ends[1].dev : tr('부스바', 'busbar')}${many ? ` (${tr(`${row.count}가닥`, `×${row.count}`)})` : ''}`, ib: r2(row.ib), dv: r2(row.ib * Math.hypot(z[0], z[1])) };
    }
    return { ...row, from: many ? ends[0].dev : ends[0].name, to: many ? `${ends[1].dev} (${tr(`${row.count}가닥`, `×${row.count}`)})` : ends[1].name, ib: r2(row.ib), dv: r2(row.ib * Math.hypot(z[0], z[1])) };
  });
  for (const cb of cables) {
    const name = `${cb.from || '?'} → ${cb.to || '?'}`;
    const br = cb.breaker ? c.parts.filter((p) => p.tag === cb.breaker && isBreaker(p)).map((p) => p.id) : [];
    // 부스바 막대 (부품 안의 선) 는 그 부스바 부품을 가리킨다
    const owners = [...new Set(cb.wires.filter((w) => w.includes('~bar')).map((w) => w.slice(0, w.indexOf('~bar'))))];
    if (cb.iz === null) {
      issues.push({ level: 'info', msg: tr(`${name}: 허용전류 표에 없는 규격입니다 (${cb.text})`, `${name}: no ampacity table entry (${cb.text})`), partIds: [], wireIds: cb.wires });
      continue;
    }
    // 권장 굵기: 전류와 차단기 정격을 모두 감당하는 가장 가는 것
    const want = cb.spec.kind === 'bus' ? null : suggestSize(cb.spec, Math.max(cb.ib, cb.breakerAmps ?? 0));
    const hint = want !== null && want > cb.spec.mm2 ? tr(` → ${want} mm² 이상`, ` → ${want} mm² or larger`) : '';
    if (cb.ib > cb.iz + 1e-6)
      issues.push({
        level: 'error',
        msg: cb.spec.kind === 'bus' ? tr(`${name}: 전류 ${r1(cb.ib)} A 가 부스바 정격 ${cb.iz} A 를 넘습니다. 더 큰 부스바가 필요합니다`, `${name}: ${r1(cb.ib)} A exceeds the busbar rating ${cb.iz} A`) : tr(`${name}: 전류 ${r1(cb.ib)} A 가 허용전류 ${cb.iz} A 를 넘습니다 (${cb.text}). 더 굵은 전선이 필요합니다${hint}`, `${name}: ${r1(cb.ib)} A exceeds the ampacity ${cb.iz} A (${cb.text})${hint}`),
        partIds: owners,
        wireIds: cb.wires,
      });
    if (cb.breakerAmps !== null && cb.breakerAmps > cb.iz + 1e-6)
      issues.push({
        level: 'error',
        msg:
          cb.spec.kind === 'bus'
            ? tr(`${name}: 차단기 ${cb.breaker} 정격 ${cb.breakerAmps} A 가 부스바 정격 ${cb.iz} A 보다 큽니다 (In ≤ Iz 가 되게)`, `${name}: breaker ${cb.breaker} ${cb.breakerAmps} A is above the busbar rating ${cb.iz} A`)
            : tr(`${name}: 차단기 ${cb.breaker} 정격 ${cb.breakerAmps} A 가 전선 허용전류 ${cb.iz} A 보다 큽니다. 과부하 때 전선이 먼저 탑니다 (In ≤ Iz 가 되게)${hint}`, `${name}: breaker ${cb.breaker} ${cb.breakerAmps} A is above the cable ampacity ${cb.iz} A (need In ≤ Iz)${hint}`),
        partIds: [...br, ...owners],
        wireIds: cb.wires,
      });
  }
  // 3상 단락 전류 (%임피던스법, 전압 계수 1): 전원 임피던스 + 그 점까지 지나온 케이블 한 가닥
  const srcZ = new Map<number, C | 'hv'>();
  for (const t of pm.trs) for (const nd of t.x) srcZ.set(nd, trZ.get(t.part.id)!);
  if (pm.utility) for (const nd of pm.partNodes.get(pm.utility.id) ?? []) srcZ.set(nd, 'hv');
  const faultAt = (nd: number): number | null => {
    const z0 = srcZ.get(pm.rootOf(nd));
    if (z0 === undefined) return null;
    if (z0 === 'hv') return pm.utility?.ka ?? 12.5;
    let z = z0;
    for (const ci of pm.pathCables(nd)) z = cadd(z, cableZ(pm.cables[ci].spec));
    return pm.vll / Math.sqrt(3) / cabs(z) / 1000;
  };
  const breakers: BreakerRow[] = c.parts
    .filter(isBreaker)
    .map((p) => {
      // 상 (L1 L2 L3 · 특고압) 에서 오는 단자 중 가장 큰 값 = 전원 쪽 단자에서 본 단락 전류 (N 쪽 단자는 빠진다)
      const all = (pm.partNodes.get(p.id) ?? []).map(faultAt).filter((v): v is number => v !== null);
      const isc = all.length ? Math.max(...all) : null;
      return { partId: p.id, tag: p.tag, amps: breakerAmps(p), i: r2(partI.get(p.id) ?? 0), isc: isc === null ? null : r2(isc), ka: p.ka ?? null };
    })
    .filter((b) => b.i > 0.005 || b.amps !== null || b.isc !== null);
  for (const b of breakers) {
    if (b.amps !== null && b.i > b.amps + 1e-6) issues.push({ level: 'error', msg: tr(`${b.tag}: 흐르는 전류 ${r1(b.i)} A 가 차단기 정격 ${b.amps} A 를 넘습니다 (과부하로 트립)`, `${b.tag}: ${r1(b.i)} A exceeds the breaker rating ${b.amps} A`), partIds: [b.partId], wireIds: [] });
    if (b.ka !== null && b.isc !== null && b.isc > b.ka + 1e-9) {
      const need = KA_STEPS.find((k) => k >= b.isc!) ?? Math.ceil(b.isc);
      issues.push({
        level: 'error',
        msg: tr(`${b.tag}: 설치점 단락 전류 ${r1(b.isc)} kA 가 차단 용량 ${b.ka} kA 보다 큽니다. 사고 때 끊지 못하고 터질 수 있습니다 → 차단 용량 ${need} kA 이상`, `${b.tag}: fault current ${r1(b.isc)} kA exceeds the breaking capacity ${b.ka} kA → ${need} kA or more`),
        partIds: [b.partId],
        wireIds: [],
      });
    }
  }
  const transformers: TransformerRow[] = pm.trs.map((t) => {
    const kva = t.part.kva && t.part.kva > 0 ? t.part.kva : 500;
    const kv1 = t.part.kv && t.part.kv > 0 ? t.part.kv : pm.utility?.kv && pm.utility.kv > 0 ? pm.utility.kv : 22.9;
    const mx = trMax.get(t.part.id) ?? { s: 0, i: 0, reg: 0 };
    const z = trZ.get(t.part.id)!;
    const zMag = cabs(z);
    return {
      partId: t.part.id,
      tag: t.part.tag,
      kva,
      kv1,
      v2: nominalVolt(pm.vll),
      load: r1(mx.s / 1000),
      pct: r1((mx.s / 1000 / kva) * 100),
      i2n: r1((kva * 1000) / (Math.sqrt(3) * pm.vll)),
      i2: r1(mx.i),
      i1: r2((mx.i * pm.vll) / (kv1 * 1000)),
      reg: r2(mx.reg),
      isc: zMag > 0 ? r2(pm.vll / Math.sqrt(3) / zMag / 1000) : 0,
    };
  });
  for (const t of transformers) {
    if (t.pct > 100 + 1e-6) issues.push({ level: 'error', msg: tr(`변압기 ${t.tag}: 최대 부하 ${t.load} kVA 가 정격 ${t.kva} kVA 의 ${t.pct}% 입니다 (과부하). 용량을 키우거나 부하를 나누세요`, `Transformer ${t.tag}: peak ${t.load} kVA is ${t.pct}% of ${t.kva} kVA (overload)`), partIds: [t.partId], wireIds: [] });
    if (pm.utility && Math.abs(t.kv1 - (pm.utility.kv ?? 22.9)) > 0.05 * t.kv1) issues.push({ level: 'error', msg: tr(`변압기 ${t.tag}: 1차 전압 ${t.kv1} kV 가 수전 전압 ${pm.utility.kv ?? 22.9} kV 와 다릅니다`, `Transformer ${t.tag}: primary ${t.kv1} kV differs from the supply ${pm.utility.kv ?? 22.9} kV`), partIds: [t.partId], wireIds: [] });
  }
  // 3상 계통이고 3상 기기나 L2 · L3 단자가 있으면 3상 (단상 3선식의 L2 는 단상)
  const three = pm.sys.three && (pm.loads.some((l) => l.three) || c.parts.some((p) => p.type === 'src3' || ((p.type === 'src' || p.type === 'r_term') && (p.pole === 'L2' || p.pole === 'L3'))));
  // 규격 없는 전선: 같은 두 기기를 잇는 가닥끼리 묶어서, 전류가 큰 순서로
  const bareGroups = new Map<string, BareRow>();
  for (const r of pm.runs) {
    // 특고압 쪽 전선은 저압 굵기 권장에서 뺀다 (전류는 그림에 적힌다)
    if (r.cable >= 0 || r.wires.some((w) => pm.hvWires.has(w))) continue;
    const ib = Math.max(0, ...r.wires.map((w) => wireI.get(w) ?? 0));
    if (ib < 0.05) continue;
    const ends = pm.runEnds(r);
    const br = pm.runBreaker(r);
    const k = `${ends[0].dev}\u0000${ends[1].dev}\u0000${br?.id ?? ''}`;
    const row = bareGroups.get(k);
    if (row) {
      row.count++;
      row.wires.push(...r.wires);
      row.ib = Math.max(row.ib, ib);
      row.drawn = Math.max(row.drawn, r.drawn);
    } else bareGroups.set(k, { wires: [...r.wires], count: 1, from: ends[0].dev, to: ends[1].dev, ib, breaker: br?.tag ?? '', breakerAmps: br ? breakerAmps(br) : null, ...(pm.runIsTap(r) ? { tap: true } : {}), suggest: null, cores: 2, drawn: r.drawn });
  }
  const bare = [...bareGroups.values()]
    .map((r) => {
      // 세 가닥이 나란하거나 3상 계통의 한 가닥이면 3상으로 (허용전류가 작은 쪽이라 안전), L · N 두 가닥이면 단상
      const cores: 2 | 3 = three && r.count !== 2 ? 3 : 2;
      return { ...r, ib: r2(r.ib), cores, suggest: suggestSize({ ins: 'xlpe', method: 'B1', cores }, Math.max(r.ib, r.breakerAmps ?? 0)) };
    })
    .sort((a, b) => b.ib - a.ib);
  const loads: LoadRow[] = pm.loads.map((l) => {
    const mx = loadMax.get(l.part.id) ?? { i: 0, v: null };
    const len = Math.max(...l.nodes.map((nd) => pm.pathLen[nd] ?? 0));
    const lighting = isLightingLoad(l.part);
    const dropPct = mx.v === null ? null : r2(((l.vSup - mx.v) / l.vSup) * 100);
    const path = [...new Set(l.nodes.flatMap((nd) => pm.pathCables(nd)).map((ci) => rowOfCable.get(ci)!))];
    return {
      partId: l.part.id,
      tag: l.part.tag,
      name: l.part.name ?? '',
      watt: l.rating.out,
      pf: l.rating.pf,
      three: l.three,
      lighting,
      vSup: l.vSup,
      v: mx.v === null ? null : r1(mx.v),
      i: mx.i >= 1 ? r2(mx.i) : Math.round(mx.i * 1000) / 1000,
      dropPct,
      limit: dropLimit(c.supply, lighting, len),
      len: r1(len),
      minor: l.rating.w < 20 && l.part.watt === undefined,
      on: mx.i > 1e-6,
      path,
    };
  });
  // 정격 전압을 적은 부하가 다른 전압에 이어져 있으면 (단상 3선식의 110 V · 220 V 를 바꿔 이은 경우 등)
  for (const l of pm.loads) {
    const rated = l.part.volt;
    if (!rated || l.vConn === null || Math.abs(l.vConn - rated) <= rated * 0.1) continue;
    const tag = l.part.tag || partKindName(l.part.type);
    issues.push({
      level: 'error',
      msg:
        l.vConn > rated
          ? tr(`${tag}: 정격 ${rated} V 기기가 ${nominalVolt(l.vConn)} V 에 이어져 있습니다 (과전압으로 탑니다)`, `${tag}: a ${rated} V device is connected to ${nominalVolt(l.vConn)} V (overvoltage)`)
          : tr(`${tag}: 정격 ${rated} V 기기가 ${nominalVolt(l.vConn)} V 에 이어져 있습니다 (전압이 모자라 제대로 동작하지 않습니다)`, `${tag}: a ${rated} V device is connected to ${nominalVolt(l.vConn)} V (undervoltage)`),
      partIds: [l.part.id],
      wireIds: [],
    });
  }
  for (const s of supplyProblems(c)) issues.unshift({ ...s, wireIds: [] });
  for (const l of loads) {
    if (l.dropPct !== null && l.dropPct > l.limit + 1e-6)
      issues.push({
        level: 'error',
        msg: tr(`${l.tag}: 전압강하 ${l.dropPct}% 가 허용값 ${r2(l.limit)}% (${l.lighting ? '조명' : '기타'}) 를 넘습니다. 단자 전압 ${l.v} V`, `${l.tag}: voltage drop ${l.dropPct}% exceeds ${r2(l.limit)}% (${l.lighting ? 'lighting' : 'other'}); ${l.v} V at the terminals`),
        partIds: [l.partId],
        wireIds: [],
      });
  }
  if (shorted) issues.unshift({ level: 'error', msg: tr('단락이 있어 그 순간의 전류는 계산하지 않았습니다', 'A short circuit was found; currents were not computed for that state'), partIds: [], wireIds: [] });
  if (bare.length)
    issues.push({
      level: 'info',
      msg: pm.cables.length
        ? tr(`규격을 정하지 않은 전선 ${bare.length}구간에도 전류가 흐릅니다. 규격을 정해야 허용전류 · 전압강하를 검토합니다`, `${bare.length} wire runs without a spec carry current; give them a spec to check them`)
        : tr(`케이블 규격이 하나도 없어서 전류만 계산했습니다. 전선을 눌러 규격을 정하거나 아래 [규격 자동 지정] 을 누르면 허용전류 · 전압강하를 검토합니다`, 'No cable specs yet, so only currents were computed. Set specs on the wires or press "Assign specs" below'),
      partIds: [],
      wireIds: bare.flatMap((r) => r.wires),
    });
  const panels = c.parts
    .filter((p) => p.type === 'r_panel')
    .map((p) => {
      const [w, h] = panelSize(p);
      const inside = pm.loads.filter((l) => l.part.x >= p.x && l.part.x <= p.x + w && l.part.y >= p.y && l.part.y <= p.y + h);
      return { partId: p.id, name: [p.tag, p.name].filter(Boolean).join(' '), kw: r2(inside.reduce((s, l) => s + l.rating.out, 0) / 1000), loads: inside.length };
    });
  const order = ['H1', 'H2', 'H3', 'L1', 'L2', 'L3', 'N', 'PE', '+24V', '0V'];
  return {
    shorted,
    cables,
    bare,
    loads,
    breakers,
    issues,
    supply: [...supply].map(([pole, i]) => ({ pole, i: r2(i) })).sort((a, b) => order.indexOf(a.pole) - order.indexOf(b.pole)),
    peakKw: r2(peak / 1000),
    panels,
    wireI,
    vll: pm.vll,
    vln: pm.vln,
    system: pm.sys.system,
    systemText: systemLabel(pm.sys),
    transformers,
  };
}

// ───────────────────────── 굵기 자동 선정 ─────────────────────────

export interface AutoSizeResult {
  circuit: Circuit;
  /** 규격을 새로 준 전선 구간 수, 굵기를 키운 구간 수, 그래도 남은 문제 수 */
  assigned: number;
  resized: number;
  left: number;
}

/** 그림 1칸을 1 cm 로 보고 어림한 길이 (m). 판넬 안 배선에 맞는 값이라 판넬 사이 급전선은 실제 길이로 고쳐야 한다 */
/** 3 m 이내 분기 규정의 길이 (m) */
export const TAP_M = 3;

export function drawnLength(cells: number): number {
  return Math.max(0.1, Math.round(cells) / 100);
}

/**
 * 굵기 자동 선정:
 *  1) assign 이면 규격 없는 전선에 XLPE · B1 로, 흐르는 전류와 위쪽 차단기 정격을 감당하는 가장 가는 굵기를 준다 (길이는 그림에서 어림)
 *  2) 허용전류가 모자란 케이블 (IB > Iz, In > Iz) 을 필요한 굵기로 키운다
 *  3) 전압강하가 넘는 부하는, 그 부하까지의 케이블 가운데 전압을 가장 많이 떨어뜨리는 것부터 한 단계씩 키운다
 * 차단기 정격과 부하는 건드리지 않는다.
 */
export function autoSize(c: Circuit, makeModel: (c: Circuit) => CircuitModel = (x) => new CircuitModel(x), opt: { assign?: boolean } = {}): AutoSizeResult {
  let cur: Circuit = c;
  const touched = new Set<string>();
  const apply = (specs: Map<string, CableSpec>) => {
    cur = { ...cur, wires: cur.wires.map((w) => (specs.has(w.id) ? { ...w, cable: specs.get(w.id)! } : w)) };
  };
  let assigned = 0;
  if (opt.assign) {
    const a = analyzePower(cur, makeModel(cur));
    const specs = new Map<string, CableSpec>();
    for (const r of a.bare) {
      const sizes = cableSizes('xlpe', r.cores, 'B1');
      const spec: CableSpec = { ins: 'xlpe', mm2: r.suggest ?? sizes[sizes.length - 1], method: 'B1', cores: r.cores, len: drawnLength(r.drawn) };
      for (const w of r.wires) specs.set(w, spec);
      assigned++;
    }
    apply(specs);
  }
  let a = analyzePower(cur, makeModel(cur));
  for (let iter = 0; iter < 80; iter++) {
    const specs = new Map<string, CableSpec>();
    const bump = (r: CableRow, mm2: number) => {
      for (const w of r.wires) {
        specs.set(w, { ...r.spec, mm2 });
        touched.add(w);
      }
    };
    for (const r of a.cables) {
      if (r.spec.kind === 'bus' || r.iz === null) continue;
      const need = Math.max(r.ib, r.breakerAmps ?? 0);
      if (need <= r.iz + 1e-6) continue;
      const sizes = cableSizes(r.spec.ins, r.spec.cores, r.spec.method);
      const want = suggestSize(r.spec, need) ?? sizes[sizes.length - 1];
      if (want > r.spec.mm2) bump(r, want);
    }
    if (!specs.size) {
      for (const l of a.loads) {
        if (l.dropPct === null || l.dropPct <= l.limit + 1e-6) continue;
        const rows = l.path
          .map((id) => a.cables.find((r) => r.id === id))
          .filter((r): r is CableRow => !!r && r.spec.kind !== 'bus')
          .sort((x, y) => y.dv - x.dv);
        for (const r of rows) {
          if (r.wires.some((w) => specs.has(w))) break;
          const next = cableSizes(r.spec.ins, r.spec.cores, r.spec.method).find((s) => s > r.spec.mm2);
          if (next === undefined) continue;
          bump(r, next);
          break;
        }
      }
    }
    if (!specs.size) break;
    apply(specs);
    a = analyzePower(cur, makeModel(cur));
  }
  // 한 부하로 들어가는 가닥끼리 (단상의 L 과 N) 는 같은 굵기로: 굵은 쪽에 맞춘다
  {
    const specs = new Map<string, CableSpec>();
    for (const l of a.loads) {
      const legs = a.cables.filter((r) => r.spec.kind !== 'bus' && l.path.includes(r.id) && (r.to === l.tag || r.to.startsWith(`${l.tag} `)));
      const big = Math.max(0, ...legs.map((r) => r.spec.mm2));
      for (const r of legs) {
        if (r.spec.mm2 >= big || !r.wires.some((w) => touched.has(w)) && !legs.some((x) => x.wires.some((w) => touched.has(w)))) continue;
        if (!cableSizes(r.spec.ins, r.spec.cores, r.spec.method).includes(big)) continue;
        for (const w of r.wires) {
          specs.set(w, { ...r.spec, mm2: big });
          touched.add(w);
        }
      }
    }
    if (specs.size) {
      apply(specs);
      a = analyzePower(cur, makeModel(cur));
    }
  }
  const rows = new Set(a.cables.filter((r) => r.wires.some((w) => touched.has(w))).map((r) => r.id));
  return { circuit: cur, assigned, resized: rows.size, left: a.issues.filter((i) => i.level === 'error').length };
}
