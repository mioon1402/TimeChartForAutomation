import type { Annotation, Project, Signal, SignalRole, Step, WavePoint } from '../model/types';
import { createSignal, createStep, ROLE_COLORS, STEP_COLORS } from '../model/project';
import { normalize, uid } from '../model/wave';
import { formatTime, HOUR, MINUTE } from '../model/format';
import { niceCeil, niceGrid } from '../plc/simulator';
import type { Circuit, Part } from './types';
import { CircuitModel, normTag, runScenario, type ScenarioResult, type Track } from './engine';
import { compareTags, counterPreset, partKindName, pos3Labels, timerText , vfdSetting } from './parts';
import { tr as t_ } from '../i18n';

/** 대표 부품이 전자접촉기인가 (MC/KM 기호이거나 주접점이 있음) */
export function isContactor(c: Circuit, tag: string): boolean {
  const t = normTag(tag);
  return /^(MC|KM)/.test(t) || c.parts.some((p) => (p.type === 'km3' || p.type === 'r_mc') && normTag(p.tag) === t);
}

interface RowSpec {
  tr: Track;
  address: string;
  name: string;
  role: SignalRole;
  group: string;
  kind: 'bit' | 'bus' | 'analog';
  points: WavePoint[];
  /** 아날로그 (온도): 세로 범위와 단위 */
  analogMin?: number;
  analogMax?: number;
  unit?: string;
  onLabel?: string;
  offLabel?: string;
  defaultRamp?: number;
  /** 타이머 지연 치수선 [시작, 끝] */
  dim?: [number, number];
}

function defaultName(p: Part): string {
  switch (p.type) {
    case 'r_mcb1':
    case 'r_mcb2':
    case 'r_mcb3':
    case 'r_mcb4':
      return p.elb ? t_('누전차단기', 'ELB') : t_('차단기', 'Breaker');
    case 'r_vcb':
      return t_('VCB 진공차단기', 'VCB');
    case 'r_fuse':
      return t_('퓨즈', 'Fuse');
    case 'r_ls':
      return t_('리밋 스위치', 'Limit switch');
    case 'r_fsw':
      return t_('풋 스위치', 'Foot switch');
    case 'r_float':
      return t_('플로트 스위치', 'Float switch');
    case 'r_psw':
      return t_('압력 스위치', 'Pressure switch');
    case 'r_pbl':
      return t_('조광형 버튼', 'Illuminated button');
    case 'r_prox':
      return p.sense === 'photo' ? t_('광전 센서', 'Photo sensor') : t_('근접 센서', 'Proximity sensor');
    case 'r_prox2':
      return t_('근접 센서', 'Proximity sensor');
    case 'r_buzzer':
      return t_('부저', 'Buzzer');
    case 'r_sol':
      return t_('솔레노이드', 'Solenoid');
    case 'r_fan':
      return t_('팬', 'Fan');
    case 'r_motor6':
      return t_('전동기', 'Motor');
    case 'r_mc':
      return t_('전자접촉기', 'Contactor');
    case 'r_thr':
      return t_('THR 트립', 'THR trip');
    case 'r_pb':
      return t_('푸시버튼', 'Push button');
    case 'r_lamp':
      return t_('표시등', 'Lamp');
    case 'r_motor3':
      return t_('전동기', 'Motor');
    case 'r_relay8':
    case 'r_my2':
    case 'r_my4':
      return t_('릴레이', 'Relay');
    case 'r_timer8':
      return t_('타이머', 'Timer');
    case 'r_ss':
      return t_('셀렉터 스위치', 'Selector switch');
    case 'r_ss3':
      return t_('3단 셀렉터', '3-position selector');
    case 'r_counter':
      return t_('카운터', 'Counter');
    case 'r_flr':
      return t_('플로트리스 릴레이', 'Floatless relay');
    case 'r_mpcb':
      return t_('모터 보호 차단기', 'Motor protection breaker');
    case 'r_tower':
      return t_('경광등', 'Signal tower');
    case 'r_motor2s':
    case 'r_motor1':
    case 'r_dcmotor':
      return t_('전동기', 'Motor');
    case 'r_soft':
      return t_('소프트 스타터', 'Soft starter');
    case 'r_pot':
      return t_('볼륨', 'Potentiometer');
    case 'r_eocr':
      return t_('EOCR 트립', 'EOCR trip');
    case 'r_kwh':
      return t_('전력량계', 'kWh meter');
    case 'r_photo':
      return t_('자동점멸기', 'Twilight switch');
    case 'r_pir':
      return t_('인체감지 센서', 'Motion sensor');
    case 'r_tank':
      return t_('수조', 'Tank');
    case 'r_tc':
    case 'r_tc8':
    case 'r_tk4':
      return t_('온도 조절기', 'Temp. controller');
    case 'r_thermo':
      return t_('서모스탯', 'Thermostat');
    case 'r_ssr':
      return 'SSR';
    case 'r_estop':
      return t_('비상정지', 'E-stop');
    case 'r_tsw':
      return t_('타임 스위치', 'Time switch');
    case 'r_light':
      return t_('전등', 'Light');
    case 'r_sw':
    case 'r_sw3':
      return t_('스위치', 'Switch');
    case 'pb_no':
    case 'pb_nc':
      return t_('푸시버튼', 'Push button');
    case 'sw_no':
    case 'sw_nc':
      return t_('셀렉터 스위치', 'Selector switch');
    case 'estop':
      return t_('비상정지', 'E-stop');
    case 'ls_no':
    case 'ls_nc':
      return p.sense === 'temp' ? t_('온도 스위치', 'Temp. switch') : p.sense === 'inductive' || p.sense === 'capacitive' || p.sense === 'photo' ? t_('근접 센서', 'Proximity sensor') : p.sense === 'reed' ? t_('리드 스위치', 'Reed switch') : p.sense === 'float' ? t_('플로트 스위치', 'Float switch') : p.sense === 'pressure' ? t_('압력 스위치', 'Pressure switch') : t_('리밋 스위치', 'Limit switch');
    case 'prox':
      return p.sense === 'photo' ? t_('광전 센서', 'Photo sensor') : t_('근접 센서', 'Proximity sensor');
    case 'mcb':
    case 'mcb3':
      return t_('차단기', 'Breaker');
    case 'ol3':
      return t_('THR 트립', 'THR trip');
    case 'coil':
      return t_('릴레이', 'Relay');
    case 'imp':
    case 'r_imp':
      return t_('임펄스 릴레이', 'Impulse relay');
    case 'r_vfd':
      return t_('인버터 고장 (트립)', 'Inverter fault (trip)');
    case 'timer':
      return t_('타이머', 'Timer');
    case 'lamp':
      return t_('표시등', 'Lamp');
    case 'buzzer':
      return t_('부저', 'Buzzer');
    case 'motor':
    case 'motor3':
      return t_('전동기', 'Motor');
    case 'load':
      return t_('부하', 'Load');
    case 'sol':
      return t_('솔레노이드', 'Solenoid');
    case 'cyl':
      return t_('실린더', 'Cylinder');
    default:
      return partKindName(p.type);
  }
}

/** 기호마다 처음 적힌 설명 */
function nameOf(c: Circuit, tag: string, fallback: Part): string {
  const t = normTag(tag);
  const named = c.parts.find((p) => normTag(p.tag) === t && p.name?.trim());
  return named?.name?.trim() || defaultName(fallback);
}

/** 시뮬레이션 기록 → 차트 행 (조작 → 센서 → 릴레이·MC → 타이머 → 출력 → 공압) */
function rows(c: Circuit, res: ScenarioResult): RowSpec[] {
  const until = res.end;
  const opTags = c.ops.map((o) => normTag(o.tag));
  const firstOp = (tag: string) => {
    const i = opTags.indexOf(tag);
    return i < 0 ? Infinity : i;
  };
  const keyTag = (tr: Track) => tr.key.slice(tr.key.indexOf(':') + 1);
  const busKind = (tr: Track) => tr.kind === 'motor' || tr.kind === 'selector' || tr.kind === 'counterVal';
  const pts = (tr: Track) => normalize(tr.points.filter((p) => p.t <= until + 1e-9), busKind(tr) ? 'bus' : 'bit', busKind(tr) ? '0' : 0);
  const tr_pts = pts;
  const out: RowSpec[] = [];
  const bit = (tr: Track, role: SignalRole, group: string, extra: Partial<RowSpec> = {}): RowSpec => ({ tr, address: tr.tag, name: nameOf(c, keyTag(tr), tr.part), role, group, kind: 'bit', points: pts(tr), ...extra });

  // 조작: 조작 순서에 나온 순서, 그 밖에 바뀐 것
  const ops = res.tracks.filter((t) => (t.kind === 'operator' || t.kind === 'selector') && (firstOp(keyTag(t)) < Infinity || tr_pts(t).length > 1));
  // HMI 화면 버튼은 실물 조작 기기 뒤에 한 묶음으로
  const isHmi = (t: Track) => res.model.hmiDef.has(keyTag(t));
  ops.sort((a, b) => Number(isHmi(a)) - Number(isHmi(b)) || firstOp(keyTag(a)) - firstOp(keyTag(b)) || compareTags(a.tag, b.tag));
  const G = { plcIn: t_('PLC 입력', 'PLC inputs'), plcOut: t_('PLC 출력', 'PLC outputs'), op: t_('조작', 'Operation'), mc: t_('전자접촉기', 'Contactors'), relay: t_('릴레이', 'Relays'), timer: t_('타이머', 'Timers'), counter: t_('카운터', 'Counters'), temp: t_('온도', 'Temperature'), pneu: t_('공압', 'Pneumatics'), sensor: t_('센서', 'Sensors'), out: t_('출력', 'Outputs') };
  for (const tr of ops) {
    // HMI 화면 버튼: 이름 = 버튼 글
    const hmi = res.model.hmiDef.get(keyTag(tr));
    if (hmi) {
      out.push(bit(tr, 'input', t_('HMI 조작', 'HMI'), { name: `HMI ${hmi.label}` }));
      continue;
    }
    if (tr.kind !== 'selector') {
      // 인버터 고장 (눌러서 트립) 은 이름 뒤에 고장을 붙인다
      out.push(bit(tr, 'input', G.op, tr.part.type === 'r_vfd' ? { name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('고장 (트립)', 'fault (trip)')}` } : tr.part.type === 'r_pir' ? { name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('감지 (사람)', 'motion')}`, onLabel: t_('감지', 'ON') } : {}));
      continue;
    }
    // 3단 셀렉터: 자리 이름으로 (가운데는 0)
    const [l, , r] = pos3Labels(tr.part);
    const p = tr_pts(tr).map((q) => ({ t: q.t, v: q.v === 'L' ? l : q.v === 'R' ? r : '0' }));
    out.push({ ...bit(tr, 'input', G.op), kind: 'bus', points: normalize(p, 'bus', '0') });
  }

  // PLC 입출력 (주소 = 디바이스, 이름 = 코멘트)
  for (const tr of res.tracks.filter((t) => t.kind === 'plcIn' || t.kind === 'plcOut')) {
    const b = res.model.plcs.find((x) => x.part.id === tr.part.id);
    const input = tr.kind === 'plcIn';
    const name = (input ? b?.inName : b?.outName)?.[tr.idx!] || (input ? t_('PLC 입력', 'PLC input') : t_('PLC 출력', 'PLC output'));
    out.push(bit(tr, input ? 'input' : 'output', input ? G.plcIn : G.plcOut, { name }));
  }

  // 릴레이·전자접촉기 (그린 순서)
  for (const tr of res.tracks.filter((t) => t.kind === 'coil' || t.kind === 'impOut')) {
    const mc = isContactor(c, tr.tag);
    if (tr.kind === 'impOut') out.push(bit(tr, 'internal', G.relay, { address: `${tr.tag}.Q`, name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('접점 (래치)', 'contacts (latched)')}` }));
    else if (res.model.impTags.has(keyTag(tr))) out.push(bit(tr, 'internal', G.relay, { name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('코일 (펄스)', 'coil (pulse)')}` }));
    else out.push(bit(tr, mc ? 'output' : 'internal', mc ? G.mc : G.relay));
  }
  // 타이머: 코일과 한시 접점 (+ 처음 한 번의 지연 치수선)
  for (const tr of res.tracks.filter((t) => t.kind === 'timerCoil' || t.kind === 'timerOut')) {
    const p = tr.part;
    if (p.type === 'r_soft') {
      // 소프트 스타터: 운전 신호 · 기동 완료 (TOR), 운전 신호 칸 뒤에 출력 전압 (%) 을 기동 시간 동안 40 → 100 % 로
      const name = nameOf(c, keyTag(tr), p);
      if (tr.kind === 'timerOut') {
        out.push(bit(tr, 'internal', G.timer, { address: `${tr.tag}.TOR`, name: `${name} ${t_('기동 완료 (13-14)', 'top of ramp (13-14)')}` }));
        continue;
      }
      out.push(bit(tr, 'internal', G.timer, { name: `${name} ${t_('운전 신호 (A1-A2)', 'run signal (A1-A2)')}` }));
      const ramp = Math.max(0, p.preset ?? 5000);
      const coil = pts(tr);
      const v: WavePoint[] = [{ t: 0, v: 0 }];
      coil.forEach((q, i) => {
        if (i === 0 && q.v === 0) return;
        const end = coil[i + 1]?.t ?? until;
        if (q.v === 1) {
          v.push({ t: q.t + 0.001, v: 40 });
          if (q.t + ramp < end) v.push({ t: q.t + ramp, v: 100 });
          else v.push({ t: end, v: Math.round((40 + (60 * (end - q.t)) / Math.max(1, ramp)) * 10) / 10 });
        } else v.push({ t: q.t, v: 0 });
      });
      out.push({ ...bit(tr, 'internal', G.timer, { address: `${tr.tag}.V`, name: `${name} ${t_('출력 전압 (%)', 'output voltage (%)')}` }), kind: 'analog', points: normalize(v, 'analog', 0), analogMin: 0, analogMax: 100, unit: '%' });
      continue;
    }
    const time = timerText(p);
    const name = nameOf(c, keyTag(tr), p);
    if (tr.kind === 'timerCoil') {
      out.push(bit(tr, 'timer', G.timer, { name: `${name} ${t_('코일', 'coil')} (${p.timerMode === 'off' ? 'OFF' : p.timerMode === 'flicker' ? t_('점멸', 'flicker') : p.timerMode === 'interval' ? t_('인터벌', 'interval') : 'ON'} ${time})` }));
      continue;
    }
    const row = bit(tr, 'timer', G.timer, { address: `${tr.tag}.Q`, name: `${name} ${t_('한시 접점', 'timed contact')}` });
    const coil = out[out.length - 1]?.points ?? [];
    const edge = (pp: WavePoint[], v: number, after: number) => pp.find((q) => q.t >= after && q.v === v && pp.indexOf(q) > 0)?.t;
    const off = p.timerMode === 'off';
    if (p.timerMode === 'flicker') {
      out.push(row);
      continue;
    }
    // 인터벌은 코일이 들어온 때부터 출력이 꺼질 때까지
    const interval = p.timerMode === 'interval';
    const t1 = off ? edge(coil, 0, edge(coil, 1, 0) ?? Infinity) : edge(coil, 1, 0);
    const t2 = t1 === undefined ? undefined : edge(row.points, off || interval ? 0 : 1, t1);
    if (t1 !== undefined && t2 !== undefined && t2 > t1) row.dim = [t1, t2];
    out.push(row);
  }

  // 인버터: 출력 주파수 (아날로그 Hz, 가 · 감속은 기울기로)
  for (const tr of res.tracks.filter((t) => t.kind === 'vfdHz')) {
    const s = vfdSetting(tr.part);
    const hi = Math.max(10, Math.ceil(Math.max(s.hz, s.hzH, s.hzM, s.hzL, ...tr.points.map((q) => Number(q.v))) / 10) * 10);
    out.push({ ...bit(tr, 'output', t_('인버터', 'Inverter'), { address: `${tr.tag}.Hz`, name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('출력 주파수 (Hz)', 'output frequency (Hz)')}` }), kind: 'analog', points: normalize(tr.points.filter((q) => q.t <= until + 1e-9), 'analog', 0), analogMin: 0, analogMax: hi, unit: 'Hz' });
  }

  // 카운터: 센 수와 출력 (설정 수에 닿으면 출력)
  for (const tr of res.tracks.filter((t) => t.kind === 'counterVal' || t.kind === 'counterOut')) {
    const name = nameOf(c, keyTag(tr), tr.part);
    if (tr.kind === 'counterVal') out.push({ ...bit(tr, 'counter', G.counter, { name: `${name} ${t_('센 수', 'count')} (${t_('설정', 'preset')} ${counterPreset(tr.part)})` }), kind: 'bus', points: pts(tr) });
    else out.push(bit(tr, 'counter', G.counter, { address: `${tr.tag}.Q`, name: `${name} ${t_('출력', 'output')}` }));
  }

  // 수위: 수조마다 수위 (아날로그 %, 전극봉 높이), 플로트리스 릴레이 출력
  for (const tr of res.tracks.filter((t) => t.kind === 'level')) {
    const d = res.model.tankDef.get(keyTag(tr))!;
    const p = normalize(
      tr.points.filter((q) => q.t <= until + 1e-9),
      'analog',
      d.lv0,
    );
    out.push({ ...bit(tr, 'sensor', t_('수위', 'Level'), { address: `${tr.tag}.LV`, name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('수위', 'level')} (%, E1 ${d.e[0]} · E2 ${d.e[1]} · E3 ${d.e[2]})` }), kind: 'analog', points: p, analogMin: 0, analogMax: 100, unit: '%' });
  }
  for (const tr of res.tracks.filter((t) => t.kind === 'flrOut')) out.push(bit(tr, 'internal', t_('수위', 'Level'), { address: `${tr.tag}.Ta`, name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('출력 (Ta 닫힘 · Tb 열림)', 'output (Ta closed, Tb open)')}` }));

  // 온도: 묶음마다 온도 (아날로그 선), 그 온도를 재는 기기의 출력 · 경보 · 접점
  for (const tr of res.tracks.filter((t) => t.kind === 'tempVal')) {
    const zone = keyTag(tr);
    const z = res.model.tempZones.get(zone)!;
    const p = normalize(
      tr.points.filter((q) => q.t <= until + 1e-9),
      'analog',
      z.t0,
    );
    const defs = [...res.model.tempDef].filter(([, d]) => d.zone === zone);
    let minV = Infinity;
    let maxV = -Infinity;
    for (const q of p) {
      const v = Number(q.v);
      if (Number.isFinite(v)) {
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
    for (const [, d] of defs) {
      if (d.sv < minV) minV = d.sv;
      if (d.sv > maxV) maxV = d.sv;
    }
    if (!Number.isFinite(minV)) {
      minV = z.amb;
      maxV = z.amb;
    }
    const lo = Math.floor((minV - 5) / 10) * 10;
    const hi = Math.ceil((maxV + 5) / 10) * 10;
    const custom = defs.some(([, d]) => d.part.zone?.trim());
    const name = custom ? `${z.label} ${t_('온도', 'temperature')}` : `${nameOf(c, zone, tr.part)} (PV ℃)`;
    out.push({ ...bit(tr, 'sensor', G.temp, { address: `${tr.tag}.PV`, name }), kind: 'analog', points: p, analogMin: lo, analogMax: hi, unit: '℃' });
    for (const [tag] of defs) {
      for (const t of res.tracks.filter((x) => keyTag(x) === tag && (x.kind === 'tempOut' || x.kind === 'tempAlarm' || x.kind === 'tempSw'))) {
        const n = nameOf(c, tag, t.part);
        if (t.kind === 'tempOut') out.push(bit(t, 'internal', G.temp, { address: `${t.tag}.OUT`, name: `${n} ${t_('출력', 'output')} (OUT)` }));
        else if (t.kind === 'tempAlarm') out.push(bit(t, 'internal', G.temp, { address: `${t.tag}.AL`, name: `${n} ${t_('경보', 'alarm')} (AL)` }));
        else out.push(bit(t, 'sensor', G.temp, { name: `${n} ${t_('접점', 'contact')}`, onLabel: t_('닫힘', 'closed'), offLabel: t_('열림', 'open') }));
      }
    }
  }

  // 누전 · 지락: 누전이 난 기기만 (누전 여부 + 접지로 흐르는 전류)
  for (const tr of res.tracks.filter((t) => t.kind === 'leak' && pts(t).length > 1)) {
    const tag = keyTag(tr);
    const name = nameOf(c, tag, tr.part);
    out.push(bit(tr, 'internal', t_('누전 · 지락', 'Earth faults'), { address: `${tr.tag}.F`, name: `${name} ${t_('누전', 'earth fault')}` }));
    const ie = res.tracks.find((t) => t.key === `ie:${tag}`);
    if (!ie) continue;
    const p = normalize(
      ie.points.filter((q) => q.t <= until + 1e-9),
      'analog',
      0,
    );
    let top = 0;
    for (const q of p) {
      const v = Number(q.v);
      if (v > top) top = v;
    }
    if (top <= 0) continue;
    // 눈금: 0.05 · 0.1 · 0.5 · 1 · 5 · 10 … A 중 가장 가까운 위쪽
    const steps = [0.05, 0.1, 0.5, 1, 2, 5, 10, 50, 100, 500, 1000, 5000];
    const hi = steps.find((x) => x >= top * 1.1) ?? Math.ceil(top);
    out.push({ ...bit(ie, 'internal', t_('누전 · 지락', 'Earth faults'), { address: `${tr.tag}.IE`, name: `${name} ${t_('지락 전류', 'earth current')} (A)` }), kind: 'analog', points: p, analogMin: 0, analogMax: hi, unit: 'A' });
  }

  // 자동점멸기 · 인체감지 센서: 어두움 (어두운 시간 · 손으로 가림) 과 출력 (L → LOAD)
  for (const tr of res.tracks.filter((t) => t.kind === 'luxDark' || t.kind === 'luxOut')) {
    const name = nameOf(c, keyTag(tr), tr.part);
    out.push(tr.kind === 'luxDark' ? bit(tr, 'sensor', G.sensor, { address: `${tr.tag}.DK`, name: `${name} ${t_('어두움 (가림 포함)', 'dark (or covered)')}`, onLabel: t_('어두움', 'DARK'), offLabel: t_('밝음', 'LIGHT') }) : bit(tr, 'sensor', G.sensor, { address: `${tr.tag}.OUT`, name: `${name} ${t_('출력', 'output')}`, onLabel: 'ON', offLabel: 'OFF' }));
  }
  // 타임 스위치: 접점 (설정 시각은 이름에 넣지 않는다: 이름은 한 번 정해지면 유지되므로 설정을 바꾸면 틀려진다)
  for (const tr of res.tracks.filter((t) => t.kind === 'tsw')) {
    out.push(bit(tr, 'timer', G.timer, { name: `${nameOf(c, keyTag(tr), tr.part)} ${t_('접점', 'contact')}`, onLabel: 'ON', offLabel: 'OFF' }));
  }

  // 공압: 실린더마다 전진 SOL → 후진 SOL → 실린더 → 전진단 → 후진단
  const used = new Set<Track>();
  const pneu: RowSpec[] = [];
  const loadByTag = new Map(res.tracks.filter((t) => t.kind === 'load').map((t) => [keyTag(t), t]));
  const sensors = res.tracks.filter((t) => t.kind === 'sensor');
  for (const tr of res.tracks.filter((t) => t.kind === 'cyl')) {
    const p = tr.part;
    for (const s of [p.solPlus, p.solMinus]) {
      const st = s ? loadByTag.get(normTag(s)) : undefined;
      if (st && !used.has(st)) {
        used.add(st);
        pneu.push(bit(st, 'output', G.pneu));
      }
    }
    pneu.push(bit(tr, 'actuator', G.pneu, { address: tr.tag, onLabel: t_('전진', 'ADV'), offLabel: t_('후진', 'RET'), defaultRamp: p.stroke ?? 1000, points: normalize(tr.points.filter((q) => q.t <= until + 1e-9), 'bit', 0) }));
    const mine = sensors.filter((s) => res.model.sensorDef.get(keyTag(s))?.cyl === keyTag(tr));
    mine.sort((a, b) => (res.model.sensorDef.get(keyTag(a))!.end === '+' ? 0 : 1) - (res.model.sensorDef.get(keyTag(b))!.end === '+' ? 0 : 1));
    for (const s of mine) {
      used.add(s);
      pneu.push(bit(s, 'sensor', G.pneu));
    }
  }
  for (const s of sensors) if (!used.has(s)) out.push(bit(s, 'sensor', G.sensor));

  // 출력: 램프·부저·솔레노이드, 전동기 (정·역이 다 나오면 정/역 칸)
  for (const tr of res.tracks.filter((t) => (t.kind === 'load' || t.kind === 'motor') && !used.has(t))) {
    if (tr.kind === 'motor' && pts(tr).some((q) => q.v === 'LOW' || q.v === 'HIGH')) {
      // 2단 속도 전동기: 저속 · 고속
      const lo = t_('저속', 'LOW');
      const hi = t_('고속', 'HIGH');
      out.push({ ...bit(tr, 'output', G.out), kind: 'bus', points: normalize(pts(tr).map((q) => ({ t: q.t, v: q.v === 'LOW' ? lo : q.v === 'HIGH' ? hi : '0' })), 'bus', '0') });
      continue;
    }
    if (tr.kind === 'motor') {
      const p = pts(tr);
      const both = p.some((q) => q.v === 'REV') && p.some((q) => q.v === 'FWD');
      const fwd = t_('정회전', 'FWD');
      const rev = t_('역회전', 'REV');
      if (both) out.push({ ...bit(tr, 'output', G.out), kind: 'bus', points: normalize(p.map((q) => ({ t: q.t, v: q.v === 'FWD' ? fwd : q.v === 'REV' ? rev : '0' })), 'bus', '0') });
      else out.push(bit(tr, 'output', G.out, { points: normalize(p.map((q) => ({ t: q.t, v: q.v === '0' ? 0 : 1 })), 'bit', 0), onLabel: p.some((q) => q.v === 'REV') ? rev : t_('운전', 'RUN'), offLabel: t_('정지', 'STOP') }));
    } else out.push(bit(tr, 'output', G.out, tr.part.type === 'lamp' || tr.part.type === 'r_lamp' || tr.part.type === 'r_light' ? { onLabel: t_('점등', 'ON'), offLabel: t_('소등', 'OFF') } : {}));
  }
  // 전력량계: 센 전력량 (kWh, 부하가 켜진 동안 기울기로 오름)
  for (const tr of res.tracks.filter((t) => t.kind === 'kwh')) {
    const p = normalize(tr.points.filter((q) => q.t <= until + 1e-9), 'analog', 0);
    const top = Math.max(0.01, ...p.map((q) => Number(q.v)));
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
    out.push({ ...bit(tr, 'output', t_('전력량', 'Energy'), { address: `${tr.tag}.kWh`, name: `${tr.part.name?.trim() || t_('전력량계', 'kWh meter')} (kWh)` }), kind: 'analog', points: p, analogMin: 0, analogMax: steps.find((x) => x >= top) ?? Math.ceil(top), unit: 'kWh' });
  }
  // 볼륨: 손잡이 자리 (%)
  for (const tr of res.tracks.filter((t) => t.kind === 'pot'))
    out.push({ ...bit(tr, 'input', G.op, { address: `${tr.tag}.%`, name: `${nameOf(c, keyTag(tr), tr.part)} (%)` }), kind: 'analog', points: normalize(tr.points.filter((q) => q.t <= until + 1e-9), 'analog', 0), analogMin: 0, analogMax: 100, unit: '%' });
  // 경광등: 단마다 (적 · 황 · 녹 · 부저)
  for (const tr of res.tracks.filter((t) => t.kind === 'tower')) {
    const tier = [t_('적색', 'red'), t_('황색', 'amber'), t_('녹색', 'green'), t_('부저', 'buzzer')][tr.idx!];
    out.push(bit(tr, 'output', G.out, { address: `${tr.tag}.${['R', 'Y', 'G', 'BZ'][tr.idx!]}`, name: `${nameOf(c, keyTag(tr).split(':')[0], tr.part)} ${tier}`, ...(tr.idx! < 3 ? { onLabel: t_('점등', 'ON'), offLabel: t_('소등', 'OFF') } : {}) }));
  }
  out.push(...pneu);
  return out;
}

/** 조작 순서의 메모 → 공정 스텝 */
function opSteps(c: Circuit, res: ScenarioResult, until: number): Step[] {
  const marks = c.ops.map((o, i) => ({ note: o.note?.trim() ?? '', t: res.times[i] })).filter((m) => m.note && m.t < until);
  return marks.map((m, i) =>
    createStep({ label: m.note, start: m.t, end: i + 1 < marks.length ? marks[i + 1].t : until, description: '', color: STEP_COLORS[i % STEP_COLORS.length] }),
  );
}

/** 회로가 바뀌었는지 보는 서명 (차트에 영향을 주는 것만) */
export function circuitSig(c: Circuit, plcSource = ''): string {
  const plc = c.parts.some((p) => p.type === 'plc' || p.type === 'r_plc') ? plcSource : '';
  // 시작 시각 · 전원 계통은 있을 때만 넣는다 (예전 회로의 서명이 바뀌지 않게). 계통에 없는 극은 전압이 없어 동작이 바뀐다
  const s = JSON.stringify([c.parts.filter((p) => p.type !== 'text'), c.wires.map((w) => [w.a, w.b]), c.ops, c.duration ?? 0, plc, ...(c.clock ? [c.clock] : []), ...(c.system ? [c.system] : []), ...(c.vll ? [`vll${c.vll}`] : []), ...(c.relayMs ? [`relay${c.relayMs}`] : []), ...(c.earthing || c.ra || c.rb ? [`earth${c.earthing ?? 'TN'}/${c.ra ?? ''}/${c.rb ?? ''}`] : [])]);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

export const AUTO_DESC = /^회로 시뮬레이션: /;

/** 차트의 시간 단위: 하루짜리(타임 스위치)는 시간, 짧은 시퀀스는 초 */
function chartUnit(u: Project['settings']['timeUnit'], duration: number): Project['settings']['timeUnit'] {
  if (u === 'auto') return u;
  if (duration >= 2 * HOUR) return 'h';
  if (u === 'h' || u === 'min') return duration >= 20 * MINUTE ? 'min' : 's';
  return u === 'ms' && duration >= 10000 ? 's' : u;
}

/**
 * 시뮬레이션 결과 → 타임차트. 같은 주소(기호)의 기존 신호는 이름·색·그룹 등 손으로 고친 것을 유지하고
 * 파형만 바꾼다. 화살표·치수선·규칙은 남은 신호에 걸린 것만 둔다. 타이머 지연 치수선은 자동으로 다시 그린다.
 */
export function circuitToProject(base: Project, c: Circuit, res: ScenarioResult = runScenario(c)): Project {
  const existing = new Map<string, Signal>();
  for (const s of base.signals) existing.set(s.address || s.name, s);
  // 타임 스위치가 있으면 하루 단위 그대로 (0~24시)
  const duration = c.duration && c.duration > 0 ? c.duration : res.model.tswDef.size ? res.end : niceCeil(Math.max(res.lastChange * 1.1, res.lastChange + 500, 1000));
  const specs = rows(c, res);
  const signals: Signal[] = specs.map((r) => {
    const prev = existing.get(r.address);
    if (prev && prev.kind === r.kind) return { ...prev, points: r.points, ...(r.kind === 'analog' ? { analogMin: r.analogMin, analogMax: r.analogMax } : {}) };
    return createSignal({
      name: r.name,
      address: r.address,
      kind: r.kind,
      role: r.role,
      color: ROLE_COLORS[r.role],
      group: r.group,
      points: r.points,
      ...(r.onLabel ? { onLabel: r.onLabel, offLabel: r.offLabel } : {}),
      ...(r.defaultRamp ? { defaultRamp: r.defaultRamp } : {}),
      ...(r.kind === 'analog' ? { analogMin: r.analogMin, analogMax: r.analogMax, unit: r.unit, heightScale: 2 } : {}),
    });
  });

  const ids = new Set(signals.map((s) => s.id));
  const annotations: Annotation[] = base.annotations.filter((a) => {
    if (a.type === 'dimension' && a.auto) return false;
    if (a.type === 'arrow') return ids.has(a.from.signalId) && ids.has(a.to.signalId);
    if (a.type === 'dimension' || a.type === 'note') return a.signalId === null || ids.has(a.signalId);
    return true;
  });
  specs.forEach((r, i) => {
    if (r.dim) annotations.push({ id: uid('ann'), type: 'dimension', signalId: signals[i].id, t1: r.dim[0], t2: r.dim[1], label: '', auto: true });
  });
  const rules = base.rules.filter((r) => {
    if (r.type === 'delay') return ids.has(r.fromSignal) && ids.has(r.toSignal);
    if (r.type === 'exclusive') return ids.has(r.a) && ids.has(r.b);
    if (r.type === 'pulse') return ids.has(r.signal);
    return true;
  });
  const steps = c.ops.some((o) => o.note?.trim()) ? opSteps(c, res, duration) : [];
  const desc = `회로 시뮬레이션: 조작 ${c.ops.length}단계, 마지막 변화 ${formatTime(res.lastChange, res.lastChange >= HOUR ? 'h' : 's')}`;
  return {
    ...base,
    meta: { ...base.meta, description: !base.meta.description || AUTO_DESC.test(base.meta.description) ? desc : base.meta.description },
    settings: { ...base.settings, duration, grid: duration >= 2 * HOUR ? (duration <= 48 * HOUR ? 15 * MINUTE : HOUR) : niceGrid(duration, 10), timeUnit: chartUnit(base.settings.timeUnit, duration) },
    signals,
    steps,
    annotations,
    rules,
    circuit: { ...c, applied: circuitSig(c, base.plc?.source) },
  };
}

/** 회로를 시뮬레이션해서 차트에 넣는다 (회로가 없으면 그대로) */
export function applyCircuit(p: Project): Project {
  if (!p.circuit) return p;
  return circuitToProject(p, p.circuit, runScenario(p.circuit, new CircuitModel(p.circuit, p.plc)));
}

export type CircuitStatus = 'none' | 'applied' | 'changed';

export function circuitStatus(p: Project): CircuitStatus {
  const c = p.circuit;
  if (!c || !c.parts.length) return 'none';
  return c.applied === circuitSig(c, p.plc?.source) ? 'applied' : 'changed';
}

/**
 * 회로를 고치면 차트도 바로 다시 만드는가: 자동 적용이 켜져 있고,
 * 차트가 비었거나 이미 회로로 만든 차트일 때만 (손으로 그린 차트를 덮어쓰지 않게)
 */
export function autoChartOn(p: Project): boolean {
  const c = p.circuit;
  if (!c || c.autoChart === false || !c.parts.length) return false;
  return c.applied !== undefined || p.signals.length === 0;
}
