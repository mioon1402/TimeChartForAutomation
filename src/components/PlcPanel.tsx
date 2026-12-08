import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store/store';
import { defaultSimSettings, type DeviceInfo, type MachineModel, type PlcConfig, type PlcDialect, type PulseDef, type SimSettings, type Stimulus } from '../plc/types';
import { detectDialect, dialectName, parseProgram, type ParsedProgram } from '../plc/program';
import { parseDeviceComments } from '../plc/comments';
import { applySimulation, defaultWatch, newAxisModel, newCylinderModel, newDelayModel, OUTPUT_STEPS, realOutputs, runSimulation, suggestStimuli, type SimResult } from '../plc/simulator';
import { swapToRealIo } from '../plc/alias';
import { plcSamples } from '../plc/samples';
import { formatTime } from '../model/format';
import { pickFile } from '../io/files';
import { readProgramFile } from './programFile';
import { Check, Field, Icon, NumberInput, Select, TimeInput } from './ui';
import { roleOptions } from './PropertiesPanel';
import { tr } from '../i18n';
import { compileLadder, emptyLadder, ilToLadder, ladderDevices, readLadder, type Ladder, type LdDialect } from '../plc/ladder';
import { LadderEditor } from './LadderEditor';

function defaultConfig(): PlcConfig {
  const s = plcSamples()[0];
  return { dialect: s.dialect, source: s.source, comments: s.comments, sim: s.sim };
}

export function parsePulses(text: string): PulseDef[] | null {
  const out: PulseDef[] = [];
  const parts = text.split(/[,;\s]+/).filter(Boolean);
  for (const p of parts) {
    const m = /^([\d.]+(?:ms|s)?)\s*[-~]\s*([\d.]+(?:ms|s)?)$/i.exec(p);
    if (!m) return null;
    const toMs = (x: string) => (/ms$/i.test(x) ? parseFloat(x) : /s$/i.test(x) ? parseFloat(x) * 1000 : parseFloat(x));
    const a = toMs(m[1]);
    const b = toMs(m[2]);
    if (!(b > a)) return null;
    out.push({ start: a, end: b });
  }
  return out;
}

export function pulsesText(p: PulseDef[]): string {
  return p.map((x) => `${x.start}-${x.end}`).join(', ');
}

export function PlcPanel() {
  const project = useStore((s) => s.project);
  const { commit, setTab, toast } = useStore.getState();
  const cfg: PlcConfig = project.plc ?? defaultConfig();
  const setCfg = (patch: Partial<PlcConfig>, key?: string) => {
    const p = useStore.getState().project;
    const cur = p.plc ?? defaultConfig();
    commit({ ...p, plc: { ...cur, ...patch } }, key);
  };
  const setSim = (patch: Partial<SimSettings>, key?: string) => {
    const p = useStore.getState().project;
    const cur = p.plc ?? defaultConfig();
    commit({ ...p, plc: { ...cur, sim: { ...cur.sim, ...patch } } }, key);
  };

  // 소스 편집은 로컬 상태 → 0.4초 후 반영 (매 키 입력마다 파싱하지 않도록)
  const [src, setSrc] = useState(cfg.source);
  const [comments, setComments] = useState(cfg.comments);
  const [showComments, setShowComments] = useState(!!cfg.comments);
  const latestText = useRef({ projectId: project.id, src, comments, committedSrc: cfg.source, committedComments: cfg.comments });
  latestText.current = { projectId: project.id, src, comments, committedSrc: cfg.source, committedComments: cfg.comments };
  useEffect(() => setSrc(cfg.source), [cfg.source]);
  useEffect(() => setComments(cfg.comments), [cfg.comments]);
  useEffect(() => {
    if (src === cfg.source && comments === cfg.comments) return;
    const h = setTimeout(() => setCfg({ source: src, comments }, 'plc-source'), 400);
    return () => clearTimeout(h);
  }, [src, comments]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      const t = latestText.current;
      if (t.src !== t.committedSrc || t.comments !== t.committedComments) {
        const p = useStore.getState().project;
        if (p.id !== t.projectId) return;
        const cur = p.plc ?? defaultConfig();
        commit({ ...p, plc: { ...cur, source: t.src, comments: t.comments } }, 'plc-source');
      }
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const commentMap = useMemo(() => parseDeviceComments(cfg.comments, cfg.dialect), [cfg.comments, cfg.dialect]);
  const prog: ParsedProgram = useMemo(() => parseProgram(cfg.source, cfg.dialect, commentMap), [cfg.source, cfg.dialect, commentMap]);

  // 래더 (LD): 미쓰비시 · LS 니모닉일 때. 래더를 고치면 니모닉 (source) 을 다시 만든다
  const ladderable = cfg.dialect === 'mitsubishi' || cfg.dialect === 'ls';
  const ladder: Ladder | null = useMemo(() => (cfg.view === 'ladder' ? readLadder(cfg.ladder) : null), [cfg.view, cfg.ladder]);
  const ladderMode = ladderable && cfg.view === 'ladder' && !!ladder;
  const compiled = useMemo(() => (ladderMode && ladder ? compileLadder(ladder, cfg.dialect as LdDialect) : null), [ladderMode, ladder, cfg.dialect]);
  const devComments = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of prog.devices) if (d.comment) m.set(d.name.toUpperCase(), d.comment);
    for (const [k, v] of commentMap) if (v) m.set(k.toUpperCase(), v);
    return m;
  }, [prog, commentMap]);
  const devList = useMemo(() => [...new Set([...prog.devices.map((d) => d.name.toUpperCase()), ...(ladder ? ladderDevices(ladder) : [])])].sort(), [prog, ladder]);
  /** 니모닉 → 래더 (이미 같은 프로그램의 래더가 있으면 그대로) */
  const ladderOf = (source: string, dialect: LdDialect): { ladder: Ladder; raw: number } => {
    const old = readLadder(cfg.ladder);
    if (old && compileLadder(old, dialect).text === source) return { ladder: old, raw: old.rungs.filter((r) => r.raw).length };
    return source.trim() ? ilToLadder(source, dialect) : { ladder: emptyLadder(), raw: 0 };
  };
  const toLadder = () => {
    if (!ladderable) {
      toast(tr('래더 편집은 미쓰비시 · LS 니모닉에서 됩니다. 위에서 PLC 종류를 바꾸세요', 'Ladder editing works with Mitsubishi or LS mnemonics; change the dialect first'), 'warn');
      return;
    }
    const r = ladderOf(src, cfg.dialect as LdDialect);
    setCfg({ view: 'ladder', ladder: r.ladder, source: src });
    if (r.raw) toast(tr(`렁 ${r.raw}개는 래더로 그릴 수 없는 명령 (STL · 점프 등) 이라 니모닉 그대로 두었습니다`, `${r.raw} rung(s) kept as mnemonics (no ladder form)`), 'warn');
  };
  // 래더면 니모닉의 오류 줄을 렁 번호로
  const rungOf = (line: number) => compiled?.rungOfLine[line - 1] ?? 0;
  const ldErrors = compiled ? [...compiled.errors, ...prog.messages.filter((m) => m.severity === 'error').map((m) => ({ rung: rungOf(m.line), message: m.message }))] : undefined;
  const onLadder = (ld: Ladder, key?: string) => setCfg({ ladder: ld, source: compileLadder(ld, cfg.dialect as LdDialect).text }, key ?? 'plc-ladder');
  const [result, setResult] = useState<SimResult | null>(null);
  const [keepExisting, setKeepExisting] = useState(true);
  const [filter, setFilter] = useState('');
  const taRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const errors = prog.messages.filter((m) => m.severity === 'error');
  const sim = cfg.sim;

  const lineCount = src.split('\n').length;
  const errLines = new Set(prog.messages.map((m) => m.line));

  const jumpTo = (line: number) => {
    const ta = taRef.current;
    if (!ta) return;
    const lines = ta.value.split('\n');
    const start = lines.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0);
    ta.focus();
    ta.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
    ta.scrollTop = Math.max(0, (line - 5) * 19);
  };

  const loadSample = (id: string) => {
    const s = plcSamples().find((x) => x.id === id);
    if (!s) return;
    const asLadder = cfg.view === 'ladder' && (s.dialect === 'mitsubishi' || s.dialect === 'ls');
    setCfg({ dialect: s.dialect, source: s.source, comments: s.comments, sim: s.sim, view: asLadder ? 'ladder' : 'text', ladder: asLadder ? ilToLadder(s.source, s.dialect as LdDialect).ladder : undefined });
    setShowComments(!!s.comments);
    setResult(null);
  };

  const openSource = async () => {
    const f = await pickFile('.pdf,.txt,.csv,.il,.st,.scl,.awl,.stl,.xml,.prn,.mnm,.*');
    if (!f) return;
    const r = await readProgramFile(f);
    if (!r) return;
    const dialect = /\.(st|scl)$/i.test(f.name) ? 'st' : /\.(awl|stl)$/i.test(f.name) ? 'siemens' : detectDialect(r.text);
    const parsed = parseProgram(r.text, dialect);
    // 새 프로그램: 이전 프로그램의 디바이스 코멘트는 비운다
    const cur = useStore.getState().project.plc ?? defaultConfig();
    const asLadder = cur.view === 'ladder' && (dialect === 'mitsubishi' || dialect === 'ls');
    setCfg({ dialect, source: r.text, comments: '', sim: { ...defaultSimSettings(), duration: cur.sim.duration, scanTime: cur.sim.scanTime, watch: defaultWatch(parsed), stimuli: suggestStimuli(parsed), stepDevice: defaultStepDevice(parsed) }, view: asLadder ? 'ladder' : 'text', ladder: asLadder ? ilToLadder(r.text, dialect as LdDialect).ladder : undefined });
    toast(
      tr(`${f.name} 불러옴 (${dialectName(dialect)}): 명령 ${parsed.size}개, 디바이스 ${parsed.devices.length}개`, `Loaded ${f.name} (${dialectName(dialect)}): ${parsed.size} instructions`),
      parsed.size ? 'ok' : 'warn',
    );
  };

  const openComments = async () => {
    const f = await pickFile('.pdf,.csv,.txt,.tsv');
    if (!f) return;
    const r = await readProgramFile(f);
    if (!r) return;
    const dialect = (useStore.getState().project.plc ?? defaultConfig()).dialect;
    setCfg({ comments: r.text });
    setShowComments(true);
    toast(tr(`디바이스 코멘트 ${parseDeviceComments(r.text, dialect).size}개를 불러왔습니다`, 'Device comments loaded'), 'ok');
  };

  const autoSetup = () => {
    setSim({ watch: defaultWatch(prog), stimuli: suggestStimuli(prog), stepDevice: sim.stepDevice || defaultStepDevice(prog) });
    toast(tr('표시 디바이스와 입력 자극을 자동 설정했습니다', 'Auto-configured watch list and stimuli'), 'ok');
  };

  const run = () => {
    const activeComments = comments === cfg.comments ? commentMap : parseDeviceComments(comments, cfg.dialect);
    const activeProg = src === cfg.source && comments === cfg.comments ? prog : parseProgram(src, cfg.dialect, activeComments);
    const activeErrors = activeProg.messages.filter((m) => m.severity === 'error');
    if (activeErrors.length) {
      if (src !== cfg.source || comments !== cfg.comments) setCfg({ source: src, comments }, 'plc-source');
      toast(tr('프로그램 오류를 먼저 수정하세요', 'Fix program errors first'), 'error');
      return;
    }
    if (!sim.watch.length) {
      toast(tr('차트에 표시할 디바이스를 선택하세요', 'Select devices to show'), 'warn');
      return;
    }
    try {
      const res = runSimulation(activeProg, sim);
      setResult(res);
      const base = useStore.getState().project;
      // 기존 차트와 겹치는 디바이스가 없으면 (다른 설비의 차트) 새 차트로 시작
      const watched = new Set([...sim.watch, ...activeProg.devices.filter((d) => sim.watch.includes(d.name)).map((d) => d.address ?? '')]);
      const overlap = base.signals.some((s) => watched.has(s.address));
      const fresh = !keepExisting || !overlap;
      const start = fresh
        ? {
            ...base,
            signals: [],
            annotations: [],
            rules: [],
            steps: [],
            meta: overlap ? base.meta : { ...base.meta, title: tr('PLC 시뮬레이션 타임차트', 'PLC simulation timing chart'), machine: '', drawingNo: '', description: '' },
          }
        : base;
      const next = applySimulation(start, activeProg, sim, res, { keepExisting: !fresh });
      const curPlc = base.plc ?? defaultConfig();
      commit({ ...next, plc: { ...curPlc, source: src, comments } });
      setTimeout(() => useStore.getState().fitZoom(), 0);
      setTab('editor');
      toast(tr(`시뮬레이션 완료: ${res.scans.toLocaleString()} 스캔, ${res.runMs.toFixed(0)}ms`, `Simulated ${res.scans.toLocaleString()} scans in ${res.runMs.toFixed(0)}ms`), res.warnings.length ? 'warn' : 'ok');
    } catch (e) {
      toast(tr('시뮬레이션 실패: ', 'Simulation failed: ') + (e as Error).message, 'error');
    }
  };

  const watchSet = new Set(sim.watch);
  const stimOf = (d: string) => sim.stimuli.find((s) => s.device === d);
  const modelTargets = new Set(sim.models.flatMap((m) => (m.type === 'cylinder' ? [m.extSensor, m.retSensor] : m.type === 'axis' ? m.sensors.map((x) => x.device) : [m.target])).filter(Boolean));
  const setStim = (d: string, s: Stimulus | null) => setSim({ stimuli: [...sim.stimuli.filter((x) => x.device !== d), ...(s ? [s] : [])] });
  const toggleWatch = (d: string, on: boolean) => {
    const order = prog.devices.map((x) => x.name);
    const next = on ? [...sim.watch, d] : sim.watch.filter((x) => x !== d);
    // 프로그램의 디바이스 순서 유지 (단, 사용자가 정한 기존 순서 우선)
    const existing = sim.watch.filter((x) => next.includes(x));
    const added = next.filter((x) => !sim.watch.includes(x)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    setSim({ watch: [...existing, ...added] });
  };
  const mappedInWatch = prog.ioLinks.length ? swapToRealIo(sim.watch, prog.ioLinks).swapped : 0;
  const swapWatch = () => {
    const r = swapToRealIo(sim.watch, prog.ioLinks);
    setSim({ watch: r.watch });
    toast(tr(`매핑 릴레이 ${r.swapped}개를 실제 I/O 로 바꿨습니다`, `Replaced ${r.swapped} mapped relays with real I/O`), 'ok');
  };
  const moveWatch = (d: string, dir: -1 | 1) => {
    const i = sim.watch.indexOf(d);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= sim.watch.length) return;
    const w = [...sim.watch];
    [w[i], w[j]] = [w[j], w[i]];
    setSim({ watch: w });
  };

  const outputs = prog.devices.filter((d) => d.type === 'bit' && (d.written || d.role === 'output'));
  const inputs = prog.devices.filter((d) => d.type === 'bit' && (!d.written || d.role === 'input'));
  const devOpts = (list: DeviceInfo[]) => [{ value: '', label: '—' }, ...list.map((d) => ({ value: d.name, label: d.comment ? `${d.name}  ${d.comment}` : d.name }))];
  const wordDevs = prog.devices.filter((d) => d.type === 'word');
  const stepOpts = [
    { value: '', label: tr('(스텝 자동 생성 안 함)', '(no steps)') },
    ...(prog.stepCandidates.includes('@STL') ? [{ value: '@STL', label: tr('STL 스텝 릴레이 (S)', 'STL step relays (S)') }] : []),
    ...(realOutputs(prog).length ? [{ value: OUTPUT_STEPS, label: tr('출력 조합으로 자동 (켜진 출력 = 공정)', 'From output combinations') }] : []),
    ...wordDevs.map((d) => ({ value: d.name, label: `${d.name}${d.comment ? '  ' + d.comment : ''}${prog.stepCandidates.includes(d.name) ? tr('  ★추천', '  ★suggested') : ''}` })),
  ];
  const q = filter.trim().toUpperCase();
  const shownDevices = prog.devices.filter((d) => !q || d.name.toUpperCase().includes(q) || d.comment.toUpperCase().includes(q) || (d.alias ?? '').toUpperCase().includes(q) || (d.drives ?? '').toUpperCase().includes(q));

  return (
    <div className={`plc ${ladderMode ? 'with-ladder' : ''}`}>
      <div className="plc-col plc-src">
        <div className="plc-head">
          <h3>
            <Icon name="cpu" /> {tr('PLC 프로그램', 'PLC program')}
          </h3>
          <span className="grow" />
          <button type="button" className="btn small" onClick={openSource} title={tr('텍스트, CSV, PDF(XG5000 IL 인쇄본) 등', 'Text, CSV or PDF (printed IL)')}>
            <Icon name="open" size={14} /> {tr('파일 열기 (PDF 가능)', 'Open file (PDF ok)')}
          </button>
        </div>
        <div className="plc-toolbar">
          <Select
            value={cfg.dialect}
            onChange={(v: PlcDialect) => {
              // 래더면 바뀐 PLC 의 니모닉으로 다시 만든다 (디바이스 이름은 직접 고쳐야 함)
              if (ladderMode && ladder && (v === 'mitsubishi' || v === 'ls')) setCfg({ dialect: v, source: compileLadder(ladder, v).text });
              else setCfg({ dialect: v, ...(v === 'mitsubishi' || v === 'ls' ? {} : { view: 'text' as const }) });
            }}
            options={(['mitsubishi', 'ls', 'siemens', 'st'] as PlcDialect[]).map((d) => ({ value: d, label: dialectName(d) }))}
          />
          <button type="button" className="btn small" title={tr('소스에서 PLC 종류 자동 감지', 'Detect dialect from source')} onClick={() => setCfg({ dialect: detectDialect(src) })}>
            <Icon name="wand" size={14} /> {tr('자동 감지', 'Detect')}
          </button>
          <select className="input" value="" onChange={(e) => e.target.value && loadSample(e.target.value)}>
            <option value="">{tr('예제 불러오기…', 'Load example…')}</option>
            {plcSamples().map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div className="seg plc-view">
          <button type="button" className={!ladderMode ? 'on' : ''} onClick={() => ladderMode && setCfg({ view: 'text' })}>
            {tr('니모닉 (텍스트)', 'Mnemonic (text)')}
          </button>
          <button type="button" className={ladderMode ? 'on' : ''} onClick={() => !ladderMode && toLadder()} disabled={!ladderable} title={ladderable ? tr('렁을 그려서 프로그램 (XG5000 · GX Works 래더처럼)', 'Draw rungs (like XG5000 / GX Works ladder)') : tr('미쓰비시 · LS 니모닉에서만', 'Mitsubishi / LS only')}>
            {tr('래더 (LD)', 'Ladder (LD)')}
          </button>
        </div>
        {ladderMode && ladder ? (
          <div className="plc-ladder">
            <LadderEditor ladder={ladder} dialect={cfg.dialect as LdDialect} comments={devComments} onChange={onLadder} errors={ldErrors} devices={devList} />
            <details className="plc-gen">
              <summary>{tr('니모닉 (래더에서 자동으로 만든 것, PLC 블록 · 시뮬레이션이 이것을 실행)', 'Mnemonics generated from the ladder (what the PLC block runs)')}</summary>
              <pre>{cfg.source}</pre>
            </details>
          </div>
        ) : (
        <div className="code">
          <div className="gutter" ref={gutterRef}>
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i} className={errLines.has(i + 1) ? 'err' : ''}>
                {i + 1}
              </div>
            ))}
          </div>
          <textarea
            ref={taRef}
            className="code-ta"
            spellCheck={false}
            value={src}
            onChange={(e) => setSrc(e.target.value)}
            onScroll={(e) => {
              if (gutterRef.current) gutterRef.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop;
            }}
            placeholder={tr('여기에 니모닉(IL), STL, ST 코드를 붙여넣거나 [파일 열기]로 불러오세요.\n· XG5000: 니모닉(IL)을 PDF로 인쇄한 파일을 그대로 열면 됩니다. PDF에서 복사한 텍스트를 붙여넣어도 됩니다.\n· GX Works: 프로젝트 → 다른 형식으로 저장 → CSV', 'Paste IL / STL / ST code here or open a file (PDF of printed IL works).')}
          />
        </div>
        )}
        <div className="msgs">
          <div className="msgs-head">
            {errors.length ? (
              <span className="status fail">
                {tr('오류', 'Errors')} {errors.length}
              </span>
            ) : (
              <span className="status ok">OK</span>
            )}
            <span className="muted small">
              {dialectName(prog.dialect)} · {prog.size} {cfg.dialect === 'st' ? tr('문장', 'statements') : tr('명령', 'instructions')} · {prog.devices.length} {tr('디바이스', 'devices')}
            </span>
          </div>
          {(compiled?.errors ?? []).map((m, i) => (
            <div key={`ld${i}`} className="msg error">
              {m.message}
            </div>
          ))}
          {prog.messages.slice(0, 50).map((m, i) =>
            ladderMode ? (
              <div key={i} className={`msg ${m.severity}`}>
                <b>{rungOf(m.line) ? `${tr('렁', 'Rung')} ${rungOf(m.line)}` : ''}</b> {m.message}
              </div>
            ) : (
              <button type="button" key={i} className={`msg ${m.severity}`} onClick={() => jumpTo(m.line)}>
                <b>{tr('줄', 'Line')} {m.line}</b> {m.message}
              </button>
            ),
          )}
        </div>
        <div className="comments-box">
          <div className="plc-head">
            <button type="button" className="section-toggle" onClick={() => setShowComments(!showComments)}>
              <span className="caret">{showComments ? '▾' : '▸'}</span> {tr('디바이스 코멘트 (선택)', 'Device comments (optional)')} {commentMap.size ? `· ${commentMap.size}` : ''}
            </button>
            <span className="grow" />
            <button type="button" className="btn small" onClick={openComments}>
              <Icon name="open" size={14} /> CSV / PDF
            </button>
          </div>
          {showComments && (
            <textarea
              className="code-ta small-ta"
              spellCheck={false}
              value={comments}
              onChange={(e) => setComments(e.target.value)}
              placeholder={tr('"X0","시작 버튼" 또는 X0 시작버튼 형식 / GX Works 코멘트 CSV / XG5000 변수 목록', '"X0","Start PB" per line, or GX Works / XG5000 comment export')}
            />
          )}
        </div>
      </div>

      <div className="plc-col plc-devs">
        <div className="plc-head">
          <h3>{tr('디바이스 · 입력 자극', 'Devices & stimuli')}</h3>
          <span className="grow" />
          <input className="input search" placeholder={tr('검색', 'Search')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button type="button" className="btn small" onClick={autoSetup} title={tr('입력/출력/내부 릴레이를 표시하고 시작 버튼에 펄스를 넣습니다', 'Auto-select devices and add start pulse')}>
            <Icon name="wand" size={14} /> {tr('자동 설정', 'Auto')}
          </button>
        </div>
        <p className="muted small hint">
          {tr('✔ = 차트에 표시할 디바이스. 입력은 고정값/펄스(예: 100-300, 2s-2.5s)로 자극하거나, 오른쪽 설비 모델로 출력에 반응하게 만드세요.', '✔ = shown in chart. Drive inputs with constants/pulses (e.g. 100-300, 2s-2.5s) or let equipment models respond to outputs.')}
        </p>
        <div className="dev-table-wrap">
          <table className="tbl dev-table">
            <thead>
              <tr>
                <th>✔</th>
                <th>{tr('디바이스', 'Device')}</th>
                <th>{tr('설명', 'Comment')}</th>
                <th>{tr('역할', 'Role')}</th>
                <th>{tr('입력 자극', 'Stimulus')}</th>
              </tr>
            </thead>
            <tbody>
              {shownDevices.map((d) => {
                const stim = stimOf(d.name);
                const isInput = d.type === 'bit' && !d.written;
                const byModel = modelTargets.has(d.name);
                return (
                  <tr key={d.name} className={watchSet.has(d.name) ? 'on' : ''}>
                    <td>
                      <input type="checkbox" checked={watchSet.has(d.name)} onChange={(e) => toggleWatch(d.name, e.target.checked)} />
                    </td>
                    <td className="mono">
                      {d.name}
                      {d.address && <div className="muted small">{d.address}</div>}
                      {d.alias && (
                        <div className="map-tag in" title={tr('실제 I/O 를 그대로 복사해 쓰는 매핑 릴레이', 'Relay that copies real I/O')}>
                          = {d.alias}
                        </div>
                      )}
                      {d.drives && (
                        <div className="map-tag out" title={tr('이 릴레이가 그대로 켜는 실제 출력', 'Real output driven by this relay')}>
                          → {d.drives}
                        </div>
                      )}
                    </td>
                    <td className="small">{d.comment}</td>
                    <td className="small">{roleOptions().find((o) => o.value === d.role)?.label.split(' ')[0] ?? d.role}</td>
                    <td>{isInput ? byModel ? <span className="chip model">{tr('설비 모델', 'model')}</span> : <StimEditor device={d.name} stim={stim} onChange={(s) => setStim(d.name, s)} /> : <span className="muted small">{d.written ? tr('프로그램 출력', 'program') : ''}</span>}</td>
                  </tr>
                );
              })}
              {prog.devices.length === 0 && (
                <tr>
                  <td colSpan={5} className="muted">
                    {tr('디바이스가 없습니다. 프로그램을 입력하세요.', 'No devices. Enter a program.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {prog.ioLinks.length > 0 && <IoMapTable prog={prog} watch={watchSet} onToggle={toggleWatch} />}
        {sim.watch.length > 0 && (
          <div className="watch-order">
            <div className="watch-order-head">
              <span className="small muted">{tr('차트 행 순서', 'Chart row order')}</span>
              <span className="grow" />
              {mappedInWatch > 0 && (
                <button type="button" className="btn small" onClick={swapWatch} title={tr('M 릴레이로 매핑된 신호를 실제 입력/출력(P)으로 바꿔서 표시', 'Show the real I/O instead of mapping relays')}>
                  <Icon name="wand" size={13} /> {tr(`실제 I/O로 바꾸기 (${mappedInWatch})`, `Use real I/O (${mappedInWatch})`)}
                </button>
              )}
            </div>
            <div className="watch-chips">
              {sim.watch.map((w, i) => (
                <span key={w} className="chip">
                  {i > 0 && (
                    <button type="button" onClick={() => moveWatch(w, -1)} title="◀">
                      ‹
                    </button>
                  )}
                  {w}
                  {i < sim.watch.length - 1 && (
                    <button type="button" onClick={() => moveWatch(w, 1)} title="▶">
                      ›
                    </button>
                  )}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="plc-col plc-sim">
        <div className="plc-head">
          <h3>{tr('시뮬레이션', 'Simulation')}</h3>
        </div>
        <div className="grid2">
          <Field label={tr('스캔 타임', 'Scan time')}>
            <TimeInput value={sim.scanTime} onChange={(v) => v && setSim({ scanTime: Math.max(0.1, v) })} />
          </Field>
          <Field label={tr('시뮬레이션 시간', 'Duration')}>
            <TimeInput value={sim.duration} onChange={(v) => v && setSim({ duration: v })} />
          </Field>
          {(cfg.dialect === 'mitsubishi' || cfg.dialect === 'ls') && (
            <Field label={tr('타이머 기본 단위', 'Timer base')} hint={tr('K10 × 100ms = 1초', 'K10 × 100ms = 1 s')}>
              <Select value={String(sim.timerBase)} onChange={(v) => setSim({ timerBase: Number(v) })} options={[{ value: '1', label: '1 ms' }, { value: '10', label: '10 ms' }, { value: '100', label: '100 ms' }, { value: '1000', label: '1 s' }]} />
            </Field>
          )}
          {cfg.dialect === 'mitsubishi' && (
            <Field label={tr('시리즈', 'Series')} hint={tr('FX: T200~ 10ms 규칙', 'FX: T200+ = 10ms')}>
              <Select value={sim.mitsubishiSeries} onChange={(v) => setSim({ mitsubishiSeries: v })} options={[{ value: 'FX', label: 'FX' }, { value: 'Q', label: 'Q / L / iQ-R' }]} />
            </Field>
          )}
        </div>
        <div data-tour="plc-step">
          <Field label={tr('공정 스텝 디바이스', 'Step device')} wide hint={tr('값이 바뀔 때마다 공정 스텝이 자동 생성됩니다', 'Steps are generated when its value changes')}>
            <Select value={sim.stepDevice} onChange={(v) => setSim({ stepDevice: v })} options={stepOpts} />
          </Field>
        </div>
        <Check checked={sim.autoTrim} onChange={(v) => setSim({ autoTrim: v })} label={tr('마지막 변화 이후 자동으로 잘라내기', 'Auto-trim after last change')} />
        <Check checked={keepExisting} onChange={setKeepExisting} label={tr('기존 신호 편집 내용(이름·색·주석·규칙) 유지', 'Keep existing edits (names, colors, annotations, rules)')} />

        <div className="plc-head models-head">
          <h3>{tr('설비 모델', 'Equipment models')}</h3>
          <span className="grow" />
          <button type="button" className="btn small" onClick={() => setSim({ models: [...sim.models, newCylinderModel({ name: tr(`실린더 ${sim.models.length + 1}`, `Cylinder ${sim.models.length + 1}`) })] })}>
            <Icon name="plus" size={13} /> {tr('실린더', 'Cylinder')}
          </button>
          <button type="button" className="btn small" onClick={() => setSim({ models: [...sim.models, newDelayModel({ name: tr(`응답 ${sim.models.length + 1}`, `Response ${sim.models.length + 1}`) })] })}>
            <Icon name="plus" size={13} /> {tr('지연 응답', 'Delay')}
          </button>
          <button type="button" className="btn small" title={tr('크레인 주행·횡행·권상, 컨베이어처럼 위치가 움직이는 축 (엔코더/리밋 스위치)', 'Moving axis with encoder / limit switches')} onClick={() => setSim({ models: [...sim.models, newAxisModel({ name: tr(`축 ${sim.models.length + 1} 위치`, `Axis ${sim.models.length + 1}`) })] })}>
            <Icon name="plus" size={13} /> {tr('위치 축', 'Axis')}
          </button>
        </div>
        <p className="muted small hint">{tr('출력(솔레노이드)이 켜지면 동작 시간 뒤 센서 입력이 자동으로 ON 됩니다. 실린더 동작은 경사선으로 차트에 표시됩니다.', 'Sensors respond automatically to outputs after the motion time; cylinder strokes are drawn as slopes.')}</p>
        <div className="models">
          {sim.models.map((m) => (
            <ModelCard
              key={m.id}
              m={m}
              outOpts={devOpts(outputs)}
              inOpts={devOpts(inputs)}
              wordOpts={devOpts(prog.devices.filter((d) => d.type === 'counter' || d.type === 'word'))}
              onChange={(nm) => setSim({ models: sim.models.map((x) => (x.id === m.id ? nm : x)) })}
              onRemove={() => setSim({ models: sim.models.filter((x) => x.id !== m.id) })}
            />
          ))}
          {sim.models.length === 0 && <p className="muted small">{tr('모델이 없으면 입력은 자극 설정만 따릅니다.', 'Without models, inputs follow stimuli only.')}</p>}
        </div>

        <button type="button" className="btn primary run" onClick={run} disabled={!!errors.length}>
          <Icon name="play" /> {tr('시뮬레이션 → 타임차트 생성', 'Simulate → generate chart')}
        </button>
        {result && (
          <div className="sim-result">
            <div>
              {tr('스캔', 'Scans')}: <b>{result.scans.toLocaleString()}</b> · {tr('계산', 'CPU')}: {result.runMs.toFixed(0)}ms · {tr('마지막 변화', 'Last change')}: {formatTime(result.lastChange)}
            </div>
            {result.warnings.map((w, i) => (
              <div key={i} className="msg warning">
                {w}
              </div>
            ))}
          </div>
        )}
        <button type="button" className="btn small" onClick={() => commit({ ...project, plc: undefined })} title={tr('저장된 PLC 설정을 프로젝트에서 제거', 'Remove PLC config from project')}>
          {tr('PLC 설정 초기화', 'Reset PLC config')}
        </button>
      </div>
    </div>
  );
}

function defaultStepDevice(p: ParsedProgram): string {
  return p.stepCandidates[0] ?? (realOutputs(p).length ? OUTPUT_STEPS : '');
}

/** I/O 매핑표: 실제 I/O ↔ 프로그램 안에서 쓰는 M 릴레이 */
function IoMapTable({ prog, watch, onToggle }: { prog: ParsedProgram; watch: Set<string>; onToggle: (d: string, on: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const info = new Map(prog.devices.map((d) => [d.name, d]));
  const rows = useMemo(() => {
    const m = new Map<string, { io: string; ins: string[]; outs: string[] }>();
    for (const l of prog.ioLinks) {
      const r = m.get(l.io) ?? { io: l.io, ins: [], outs: [] };
      (l.dir === 'in' ? r.ins : r.outs).push(`${l.invert ? 'NOT ' : ''}${l.relay}`);
      m.set(l.io, r);
    }
    const order = prog.devices.map((d) => d.name);
    return [...m.values()].sort((a, b) => order.indexOf(a.io) - order.indexOf(b.io));
  }, [prog]);
  return (
    <div className="iomap">
      <button type="button" className="section-toggle" onClick={() => setOpen(!open)}>
        <span className="caret">{open ? '▾' : '▸'}</span> {tr('I/O 매핑표', 'I/O mapping')} · {rows.length}
        <span className="muted small"> {tr('— 실제 입출력(P)을 프로그램 안에서 어떤 M 릴레이로 쓰는지', '— which relays stand for each real I/O point')}</span>
      </button>
      {open && (
        <div className="dev-table-wrap iomap-wrap">
          <table className="tbl dev-table">
            <thead>
              <tr>
                <th>✔</th>
                <th>{tr('실제 I/O', 'Real I/O')}</th>
                <th>{tr('설명', 'Comment')}</th>
                <th>{tr('프로그램에서 쓰는 릴레이', 'Relays in program')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const d = info.get(r.io);
                return (
                  <tr key={r.io} className={watch.has(r.io) ? 'on' : ''}>
                    <td>
                      <input type="checkbox" checked={watch.has(r.io)} onChange={(e) => onToggle(r.io, e.target.checked)} />
                    </td>
                    <td className="mono">
                      {r.io}
                      <div className="muted small">{d?.role === 'output' ? tr('출력', 'output') : tr('입력', 'input')}</div>
                    </td>
                    <td className="small">{d?.comment}</td>
                    <td className="mono small">
                      {r.ins.length > 0 && <div className="map-tag in">{r.ins.join(', ')}</div>}
                      {r.outs.length > 0 && <div className="map-tag out">{r.outs.join(', ')} → {r.io}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StimEditor({ device, stim, onChange }: { device: string; stim: Stimulus | undefined; onChange: (s: Stimulus | null) => void }) {
  const mode = stim?.mode ?? 'const0';
  const value = stim?.mode === 'const' ? (stim.value ? 'const1' : 'const0') : stim?.mode === 'pulse' ? 'pulse' : stim?.mode === 'wave' ? 'wave' : mode;
  const [text, setText] = useState(stim?.mode === 'pulse' ? pulsesText(stim.pulses) : '100-300');
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (stim?.mode === 'pulse') setText(pulsesText(stim.pulses));
  }, [stim]);
  return (
    <div className="stim">
      <select
        className="input"
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'const0') onChange(null);
          else if (v === 'const1') onChange({ device, mode: 'const', value: 1 });
          else onChange({ device, mode: 'pulse', pulses: parsePulses(text) ?? [{ start: 100, end: 300 }] });
        }}
      >
        <option value="const0">{tr('0 (OFF)', '0 (OFF)')}</option>
        <option value="const1">{tr('1 (ON)', '1 (ON)')}</option>
        <option value="pulse">{tr('펄스', 'Pulses')}</option>
        {stim?.mode === 'wave' && <option value="wave">{tr('파형', 'Waveform')}</option>}
      </select>
      {value === 'pulse' && (
        <input
          className={`input mono ${bad ? 'bad' : ''}`}
          value={text}
          title={tr('시작-끝 (ms), 여러 개는 콤마: 100-300, 2s-2.5s', 'start-end in ms, comma separated')}
          onChange={(e) => {
            setText(e.target.value);
            const p = parsePulses(e.target.value);
            setBad(!p);
          }}
          onBlur={() => {
            const p = parsePulses(text);
            if (p) onChange({ device, mode: 'pulse', pulses: p });
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
      )}
    </div>
  );
}

function ModelCard({ m, outOpts, inOpts, wordOpts, onChange, onRemove }: { m: MachineModel; outOpts: { value: string; label: string }[]; inOpts: { value: string; label: string }[]; wordOpts: { value: string; label: string }[]; onChange: (m: MachineModel) => void; onRemove: () => void }) {
  const kindLabel = m.type === 'cylinder' ? tr('실린더', 'Cylinder') : m.type === 'axis' ? tr('위치 축', 'Axis') : tr('지연', 'Delay');
  return (
    <div className="model-card">
      <div className="model-head">
        <span className={`chip ${m.type === 'cylinder' ? 'cyl' : m.type === 'axis' ? 'axis' : 'dly'}`}>{kindLabel}</span>
        <input className="input model-name" value={m.name} onChange={(e) => onChange({ ...m, name: e.target.value })} />
        <button type="button" className="mini-btn danger" onClick={onRemove} title={tr('삭제', 'Delete')}>
          <Icon name="trash" size={13} />
        </button>
      </div>
      {m.type === 'cylinder' && (
        <div className="grid2">
          <Field label={tr('전진 출력', 'Extend output')}>
            <Select value={m.extend} onChange={(v) => onChange({ ...m, extend: v })} options={outOpts} />
          </Field>
          <Field label={tr('후진 출력 (더블)', 'Retract output')}>
            <Select value={m.retract} onChange={(v) => onChange({ ...m, retract: v })} options={outOpts} />
          </Field>
          <Field label={tr('전진단 센서', 'Extended sensor')}>
            <Select value={m.extSensor} onChange={(v) => onChange({ ...m, extSensor: v })} options={inOpts} />
          </Field>
          <Field label={tr('후진단 센서', 'Retracted sensor')}>
            <Select value={m.retSensor} onChange={(v) => onChange({ ...m, retSensor: v })} options={inOpts} />
          </Field>
          <Field label={tr('전진 시간', 'Extend time')}>
            <TimeInput value={m.extendTime} onChange={(v) => v !== undefined && onChange({ ...m, extendTime: v })} />
          </Field>
          <Field label={tr('후진 시간', 'Retract time')}>
            <TimeInput value={m.retractTime} onChange={(v) => v !== undefined && onChange({ ...m, retractTime: v })} />
          </Field>
          <Field label={tr('초기 위치', 'Initial')}>
            <Select value={String(m.initial)} onChange={(v) => onChange({ ...m, initial: v === '1' ? 1 : 0 })} options={[{ value: '0', label: tr('후진', 'Retracted') }, { value: '1', label: tr('전진', 'Extended') }]} />
          </Field>
        </div>
      )}
      {m.type === 'axis' && (
        <>
          <div className="grid2">
            <Field label={tr('정방향 출력 (위치 +)', 'Forward output (+)')}>
              <Select value={m.fwd} onChange={(v) => onChange({ ...m, fwd: v })} options={outOpts} />
            </Field>
            <Field label={tr('역방향 출력 (위치 −)', 'Reverse output (−)')}>
              <Select value={m.rev} onChange={(v) => onChange({ ...m, rev: v })} options={outOpts} />
            </Field>
            <Field label={tr('기본 속도 (단위/초)', 'Base speed (units/s)')}>
              <NumberInput value={m.speed} min={0} onChange={(v) => onChange({ ...m, speed: v ?? 0 })} />
            </Field>
            <Field label={tr('단위', 'Unit')}>
              <input className="input" value={m.unit} placeholder="pulse, mm" onChange={(e) => onChange({ ...m, unit: e.target.value })} />
            </Field>
            <Field label={tr('최소 위치', 'Min')}>
              <NumberInput value={m.min} onChange={(v) => onChange({ ...m, min: v ?? 0 })} />
            </Field>
            <Field label={tr('최대 위치', 'Max')}>
              <NumberInput value={m.max} onChange={(v) => onChange({ ...m, max: v ?? 0 })} />
            </Field>
            <Field label={tr('시작 위치', 'Initial')}>
              <NumberInput value={m.initial} onChange={(v) => onChange({ ...m, initial: v ?? 0 })} />
            </Field>
            <Field label={tr('엔코더 (카운터/워드)', 'Encoder (counter/word)')} hint={tr('위치 값을 여기에 써 줍니다', 'Position is written here')}>
              <Select value={m.counter} onChange={(v) => onChange({ ...m, counter: v })} options={wordOpts} />
            </Field>
          </div>
          <div className="sub-list">
            <div className="sub-head">
              <span>{tr('속도 선택 출력 (먼저 켜진 것 적용)', 'Speed outputs (first ON wins)')}</span>
              <button type="button" className="mini-btn" title={tr('추가', 'Add')} onClick={() => onChange({ ...m, speeds: [...m.speeds, { device: '', speed: m.speed * 2 }] })}>
                <Icon name="plus" size={12} />
              </button>
            </div>
            {m.speeds.map((sp, i) => (
              <div key={i} className="sub-row">
                <Select value={sp.device} onChange={(v) => onChange({ ...m, speeds: m.speeds.map((x, j) => (j === i ? { ...x, device: v } : x)) })} options={outOpts} />
                <NumberInput value={sp.speed} min={0} onChange={(v) => onChange({ ...m, speeds: m.speeds.map((x, j) => (j === i ? { ...x, speed: v ?? 0 } : x)) })} />
                <button type="button" className="mini-btn" onClick={() => onChange({ ...m, speeds: m.speeds.filter((_, j) => j !== i) })}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="sub-list">
            <div className="sub-head">
              <span>{tr('리밋 스위치 / 위치 센서 (구간 안에서 ON)', 'Limit switches (ON inside range)')}</span>
              <button type="button" className="mini-btn" title={tr('추가', 'Add')} onClick={() => onChange({ ...m, sensors: [...m.sensors, { device: '', from: m.max, to: m.max }] })}>
                <Icon name="plus" size={12} />
              </button>
            </div>
            {m.sensors.map((sn, i) => (
              <div key={i} className="sub-row three">
                <Select value={sn.device} onChange={(v) => onChange({ ...m, sensors: m.sensors.map((x, j) => (j === i ? { ...x, device: v } : x)) })} options={inOpts} />
                <NumberInput value={sn.from} onChange={(v) => onChange({ ...m, sensors: m.sensors.map((x, j) => (j === i ? { ...x, from: v ?? 0 } : x)) })} />
                <NumberInput value={sn.to} onChange={(v) => onChange({ ...m, sensors: m.sensors.map((x, j) => (j === i ? { ...x, to: v ?? 0 } : x)) })} />
                <button type="button" className="mini-btn" onClick={() => onChange({ ...m, sensors: m.sensors.filter((_, j) => j !== i) })}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {m.type === 'delay' && (
        <div className="grid2">
          <Field label={tr('원인 (출력)', 'Source')}>
            <Select value={m.source} onChange={(v) => onChange({ ...m, source: v })} options={outOpts} />
          </Field>
          <Field label={tr('결과 (입력)', 'Target input')}>
            <Select value={m.target} onChange={(v) => onChange({ ...m, target: v })} options={inOpts} />
          </Field>
          <Field label={tr('ON 지연', 'ON delay')}>
            <TimeInput value={m.onDelay} onChange={(v) => v !== undefined && onChange({ ...m, onDelay: v })} />
          </Field>
          <Field label={tr('OFF 지연', 'OFF delay')}>
            <TimeInput value={m.offDelay} onChange={(v) => v !== undefined && onChange({ ...m, offDelay: v })} />
          </Field>
          <Check checked={m.invert} onChange={(v) => onChange({ ...m, invert: v })} label={tr('반전 (출력 OFF일 때 ON)', 'Invert')} />
        </div>
      )}
    </div>
  );
}
