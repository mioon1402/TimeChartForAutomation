import { useEffect, useState } from 'react';
import { useStore, selectedSignalIds, type Tab, type Tool } from '../store/store';
import { formatTime } from '../model/format';
import { Icon, IconButton, Menu, Modal } from './ui';
import * as F from './fileActions';
import { tr } from '../i18n';
import { GUIDE_URL, introUrl, ISSUES_URL, OFFLINE_FILE, REPO_URL, servedFromWeb, WEB_TRIAL } from '../env';
import { templates } from '../model/templates';
import { sequenceStatus } from '../model/seqEdit';
import { autoChartOn, circuitStatus } from '../circuit/chart';
import { circuitExamples, exampleGroups } from '../circuit/examples';
import { tourTitle, type TourId } from './Tour';

export function TopBar({ onHelp }: { onHelp: () => void }) {
  const tab = useStore((s) => s.tab);
  const setTab = useStore((s) => s.setTab);
  const title = useStore((s) => s.project.meta.title);
  const dirty = useStore((s) => s.dirty);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const lang = useStore((s) => s.lang);
  const theme = useStore((s) => s.theme);
  const { undo, redo, setLang, setTheme, setMeta, setTour, setPracticePicker } = useStore.getState();
  const seqChanged = useStore((s) => sequenceStatus(s.project) === 'changed');
  const circuitChanged = useStore((s) => circuitStatus(s.project) === 'changed' && !autoChartOn(s.project));
  const [editing, setEditing] = useState(false);

  const tabs: { id: Tab; icon: string; label: string }[] = [
    { id: 'circuit', icon: 'circuit', label: tr('회로도', 'Circuit') },
    { id: 'editor', icon: 'chart', label: tr('타임차트', 'Chart') },
    { id: 'sequence', icon: 'table', label: tr('동작 순서', 'Sequence') },
    { id: 'plc', icon: 'cpu', label: tr('PLC 시뮬레이션', 'PLC simulation') },
    { id: 'text', icon: 'code', label: tr('텍스트 코드', 'Text code') },
    { id: 'report', icon: 'report', label: tr('보고서', 'Report') },
  ];

  return (
    <header className="topbar">
      <div className="brand" title="TimeChart Studio">
        <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="7" fill="#2563eb" />
          <path d="M5 21h5v-9h6v9h4v-6l3-3h4" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
        </svg>
        <span className="brand-name">
          TimeChart <b>Studio</b>
        </span>
        {WEB_TRIAL && (
          <span className="trial-badge" title={tr('인쇄·파일 저장·내보내기는 파일 버전(TimeChartStudio.html)에서 됩니다', 'Print, save and export work in the file version')}>
            {tr('온라인 체험판', 'Online trial')}
          </span>
        )}
      </div>
      <nav className="menus">
        <Menu
          label={tr('파일', 'File')}
          tour="menu-file"
          items={[
            { label: tr('새 회로도 (그리면 타임차트 · 부품 리스트 자동)', 'New circuit (chart and parts list from the drawing)'), icon: 'circuit', onClick: () => void F.newCircuitDoc() },
            { label: tr('새 차트: 동작 순서표로 만들기', 'New chart: from a sequence table'), icon: 'table', onClick: () => F.newSequenceChart() },
            { label: tr('새 차트: 빈 차트', 'New chart: blank'), icon: 'plus', onClick: F.newProject },
            { label: tr('열기…', 'Open…'), icon: 'open', shortcut: 'Ctrl+O', onClick: F.openProject },
            ...(WEB_TRIAL
              ? []
              : [
                  { label: tr('저장', 'Save'), icon: 'save', shortcut: 'Ctrl+S', onClick: () => F.saveProject() },
                  { label: tr('다른 이름으로 저장…', 'Save as…'), shortcut: 'Ctrl+Shift+S', onClick: () => F.saveProject(true) },
                ]),
            { divider: true },
            ...templates().map((t) => ({ label: tr('템플릿: ', 'Template: ') + t.name, icon: 'chart', onClick: () => F.loadTemplate(t.id) })),
            // 예제 회로는 묶음마다 폴더로 (전부 펼치면 메뉴가 화면을 넘는다)
            ...exampleGroups().map((g) => ({
              label: tr('예제 회로: ', 'Example circuits: ') + g.title,
              sub: circuitExamples()
                .filter((ex) => ex.group === g.key)
                .map((ex) => ({ label: ex.name, icon: 'circuit', onClick: () => F.openCircuitExample(ex.id) })),
            })),
            { label: tr('예제: PLC 프로그램 → 차트', 'Example: PLC program → chart'), icon: 'cpu', onClick: () => setTab('plc') },
            ...(WEB_TRIAL ? [] : [{ divider: true }, { label: tr('보고서 인쇄 / PDF', 'Print report / PDF'), icon: 'print', shortcut: 'Ctrl+P', onClick: F.printReport }]),
          ]}
        />
        <Menu
          label={tr('배우기', 'Learn')}
          tour="menu-learn"
          items={[
            { label: tr('튜토리얼: 차트 그리기 기초', 'Tutorial: chart basics'), icon: 'play', onClick: () => setTour('basic') },
            { label: tr('튜토리얼: PLC 프로그램으로 차트 만들기', 'Tutorial: chart from a PLC program'), icon: 'play', onClick: () => setTour('plc') },
            { label: tr('튜토리얼: 동작 순서표로 차트 만들기', 'Tutorial: chart from a sequence table'), icon: 'play', onClick: () => setTour('sequence') },
            { divider: true },
            { label: tr('연습 문제: 직접 그리고 채점받기…', 'Practice: draw and get graded…'), icon: 'ruleCheck', onClick: () => setPracticePicker(true) },
            { label: tr('동작 순서표로 차트 만들기 (실무 작성 순서)', 'Chart from a sequence table (practical order)'), icon: 'table', onClick: () => setTab('sequence') },
          ]}
        />
        <Menu
          label={tr('가져오기', 'Import')}
          items={[
            { label: tr('PLC 프로그램 (미쓰비시 · LS · 지멘스 · ST)', 'PLC program (Mitsubishi · LS · Siemens · ST)'), icon: 'cpu', onClick: () => setTab('plc') },
            { label: tr('CSV 로그 / 트렌드 데이터…', 'CSV log / trend data…'), icon: 'table', onClick: () => F.importFile('.csv,.tsv,.txt') },
            { label: tr('WaveDrom JSON…', 'WaveDrom JSON…'), icon: 'code', onClick: () => F.importFile('.json,.json5,.js,.txt') },
            { label: tr('TCT 텍스트…', 'TCT text…'), icon: 'code', onClick: () => F.importFile('.tct,.txt') },
          ]}
        />
        <Menu
          label={tr('내보내기', 'Export')}
          items={WEB_TRIAL ? [
            { label: tr('TCT 텍스트 복사 (파일 버전으로 옮기기)', 'Copy TCT text (move to file version)'), icon: 'copy', onClick: F.copyTct },
            { label: tr('차트 이미지 복사 (클립보드)', 'Copy chart image'), icon: 'image', onClick: () => F.copyPng() },
            { divider: true },
            { label: tr('인쇄·PDF·파일 저장은 파일 버전에서', 'Print, PDF and files: use the file version'), icon: 'help', disabled: true },
          ] : [
            { label: tr('보고서 인쇄 / PDF', 'Print report / PDF'), icon: 'print', onClick: () => setTab('report') },
            { divider: true },
            { label: tr('PNG 이미지', 'PNG image'), icon: 'image', onClick: () => F.exportPng() },
            { label: tr('이미지 복사 (클립보드)', 'Copy image to clipboard'), icon: 'copy', onClick: () => F.copyPng() },
            { label: tr('흑백 PNG (문서 · 흑백 인쇄용)', 'Black & white PNG'), icon: 'image', onClick: () => F.exportPng(true) },
            { label: tr('흑백 이미지 복사', 'Copy black & white image'), icon: 'copy', onClick: () => F.copyPng(true) },
            { label: tr('SVG 벡터 (Visio, 일러스트레이터)', 'SVG vector'), icon: 'image', onClick: F.exportSvg },
            { divider: true },
            { label: tr('엑셀 CSV - 변화 시점표', 'Excel CSV - change table'), icon: 'table', onClick: () => F.exportCsv('changes') },
            { label: tr('엑셀 CSV - 신호(I/O) 목록', 'Excel CSV - signal list'), icon: 'table', onClick: () => F.exportCsv('signals') },
            { label: tr('엑셀 CSV - 공정 스텝표', 'Excel CSV - step table'), icon: 'table', onClick: () => F.exportCsv('steps') },
            { divider: true },
            { label: 'WaveDrom JSON', icon: 'code', onClick: F.exportWaveDromFile },
            { label: tr('TCT 텍스트', 'TCT text'), icon: 'code', onClick: F.exportTct },
            { label: tr('TCT 텍스트 복사', 'Copy TCT text'), icon: 'copy', onClick: F.copyTct },
          ]}
        />
      </nav>
      <div className="doc-title">
        {editing ? (
          <input
            className="input"
            autoFocus
            defaultValue={title}
            onBlur={(e) => {
              if (e.target.value && e.target.value !== title) setMeta({ title: e.target.value });
              setEditing(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') setEditing(false);
            }}
          />
        ) : (
          <button type="button" className="title-btn" onClick={() => setEditing(true)} title={`${title} · ${tr('눌러서 제목 편집', 'click to edit')}`}>
            <span className="title-text">{title}</span>
            {dirty && <span className="dirty-dot" title={tr('저장 안 됨 (자동 백업은 됨)', 'Unsaved (auto-backup on)')} />}
          </button>
        )}
      </div>
      <nav className="tabs" role="tablist">
        {tabs.map((t) => (
          <button type="button" role="tab" aria-selected={tab === t.id} key={t.id} className={`tab ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)} data-tour={`tab-${t.id}`} title={t.label}>
            <Icon name={t.icon} size={15} />
            <span>{t.label}</span>
            {t.id === 'sequence' && seqChanged && <i className="tab-dot" title={tr('차트에 아직 적용하지 않은 변경', 'Changes not applied to the chart yet')} />}
            {t.id === 'circuit' && circuitChanged && <i className="tab-dot" title={tr('타임차트에 아직 적용하지 않은 회로 변경', 'Circuit changes not applied to the chart yet')} />}
          </button>
        ))}
      </nav>
      <div className="top-right">
        <IconButton icon="undo" title={tr('실행 취소 (Ctrl+Z)', 'Undo (Ctrl+Z)')} onClick={undo} disabled={!canUndo} tour="undo" />
        <IconButton icon="redo" title={tr('다시 실행 (Ctrl+Y)', 'Redo (Ctrl+Y)')} onClick={redo} disabled={!canRedo} />
        {!WEB_TRIAL && <IconButton icon="save" title={tr('저장 (Ctrl+S)', 'Save (Ctrl+S)')} onClick={() => F.saveProject()} />}
        <IconButton icon="globe" title="한국어 / English" label={lang === 'ko' ? 'EN' : '한'} onClick={() => setLang(lang === 'ko' ? 'en' : 'ko')} />
        <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} title={tr('테마 전환', 'Toggle theme')} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
        <IconButton icon="help" title={tr('도움말 · 단축키', 'Help & shortcuts')} onClick={onHelp} />
      </div>
    </header>
  );
}

export const TOOLS: { id: Tool; icon: string; key: string; ko: string; en: string }[] = [
  { id: 'select', icon: 'select', key: 'V', ko: '선택 · 에지 이동', en: 'Select / move edges' },
  { id: 'draw', icon: 'pen', key: 'D', ko: '파형 그리기 (드래그: 반전, Shift: ON, Alt: OFF)', en: 'Draw (drag toggles; Shift=ON, Alt=OFF)' },
  { id: 'arrow', icon: 'arrow', key: 'A', ko: '인과/인터록 화살표 (에지→에지 드래그)', en: 'Cause→effect arrow' },
  { id: 'dimension', icon: 'dimension', key: 'M', ko: '시간 치수선 (드래그)', en: 'Time dimension' },
  { id: 'step', icon: 'step', key: 'S', ko: '공정 스텝 구간 (드래그)', en: 'Process step' },
  { id: 'note', icon: 'note', key: 'N', ko: '메모', en: 'Note' },
  { id: 'marker', icon: 'marker', key: 'K', ko: '마커 (세로선)', en: 'Marker' },
];

export function Toolbar() {
  const tool = useStore((s) => s.tool);
  const zoom = useStore((s) => s.zoom);
  const snap = useStore((s) => s.snap);
  const showProps = useStore((s) => s.showProps);
  const grid = useStore((s) => s.project.settings.grid);
  const { setTool, setZoom, fitZoom, setSnap, addSignal, addStep, toggleProps } = useStore.getState();
  const addKind = (kind: 'bit' | 'bus' | 'analog' | 'clock') => {
    const st = useStore.getState();
    const ids = selectedSignalIds(st.selection);
    let idx: number | undefined;
    if (ids.length) {
      const i = st.project.signals.findIndex((s) => s.id === ids[ids.length - 1]);
      if (i >= 0) idx = i + 1;
    }
    addSignal(
      kind === 'bus'
        ? { kind, role: 'data', points: [{ t: 0, v: '0' }], name: tr('데이터', 'Data') }
        : kind === 'analog'
          ? { kind, role: 'data', points: [{ t: 0, v: 0 }], analogMin: 0, analogMax: 10, heightScale: 1.6, name: tr('아날로그', 'Analog') }
          : kind === 'clock'
            ? { kind, clockPeriod: grid * 2, clockDuty: 0.5, name: 'CLK' }
            : {},
      idx,
    );
  };
  return (
    <div className="toolbar">
      <div className="tool-group">
        {TOOLS.map((t) => (
          <IconButton key={t.id} icon={t.icon} title={`${tr(t.ko, t.en)} (${t.key})`} active={tool === t.id} onClick={() => setTool(t.id)} tour={`tool-${t.id}`} />
        ))}
      </div>
      <div className="sep" />
      <div className="tool-group">
        <IconButton icon="plus" label={tr('신호', 'Signal')} title={tr('비트 신호 추가', 'Add bit signal')} onClick={() => addKind('bit')} tour="add-signal" />
        <Menu
          label="▾"
          items={[
            { label: tr('비트 (ON/OFF)', 'Bit (ON/OFF)'), onClick: () => addKind('bit') },
            { label: tr('워드 / 데이터 값', 'Word / data'), onClick: () => addKind('bus') },
            { label: tr('아날로그', 'Analog'), onClick: () => addKind('analog') },
            { label: tr('클럭', 'Clock'), onClick: () => addKind('clock') },
            { divider: true },
            { label: tr('실린더 (동작 시간 경사)', 'Cylinder (sloped motion)'), onClick: () => addSignal({ name: tr('실린더', 'Cylinder'), role: 'actuator', color: '#ea580c', onLabel: tr('전진', 'ADV'), offLabel: tr('후진', 'RET'), defaultRamp: grid * 4 }) },
          ]}
        />
        <IconButton icon="step" label={tr('스텝', 'Step')} title={tr('공정 스텝 추가', 'Add step')} onClick={() => addStep()} />
      </div>
      <div className="sep" />
      <div className="tool-group">
        <IconButton icon="zoomOut" title={tr('축소 (-)', 'Zoom out (-)')} onClick={() => setZoom(zoom / 1.4)} />
        <span className="zoom-label" title={tr('1픽셀당 시간', 'time per pixel')}>
          {formatTime(1 / zoom, 'auto').replace(' ', '')}/px
        </span>
        <IconButton icon="zoomIn" title={tr('확대 (+)', 'Zoom in (+)')} onClick={() => setZoom(zoom * 1.4)} />
        <IconButton icon="fit" title={tr('화면에 맞춤 (0)', 'Fit (0)')} onClick={fitZoom} />
        <IconButton icon="magnet" title={tr('그리드 · 에지 스냅 (G)', 'Snap to grid & edges (G)')} active={snap} onClick={() => setSnap(!snap)} />
      </div>
      <span className="grow" />
      <div className="tool-group">
        {!WEB_TRIAL && <IconButton icon="image" title={tr('PNG 내보내기', 'Export PNG')} onClick={() => F.exportPng()} />}
        <IconButton icon="print" title={tr('보고서', 'Report')} onClick={() => useStore.getState().setTab('report')} />
        <IconButton icon="panel" title={tr('속성 패널', 'Properties panel')} active={showProps} onClick={toggleProps} />
      </div>
    </div>
  );
}

export function StatusBar() {
  const hoverT = useStore((s) => s.hoverT);
  const a = useStore((s) => s.cursorA);
  const b = useStore((s) => s.cursorB);
  const range = useStore((s) => s.range);
  const unit = useStore((s) => s.project.settings.timeUnit);
  const n = useStore((s) => s.project.signals.length);
  const dur = useStore((s) => s.project.settings.duration);
  const tool = useStore((s) => s.tool);
  const fileName = useStore((s) => s.fileName);
  const t = TOOLS.find((x) => x.id === tool);
  return (
    <footer className="statusbar">
      <span>{t ? tr(t.ko, t.en) : ''}</span>
      <span className="sep-dot" />
      <span>t = {hoverT === null ? '-' : formatTime(hoverT, unit)}</span>
      {a !== null && <span className="cur-a">A {formatTime(a, unit)}</span>}
      {b !== null && <span className="cur-b">B {formatTime(b, unit)}</span>}
      {a !== null && b !== null && <b>Δ {formatTime(b - a, unit)}</b>}
      {range && (
        <span>
          {tr('선택 구간', 'Range')} {formatTime(range.t0, unit)} ~ {formatTime(range.t1, unit)} (<b>{formatTime(range.t1 - range.t0, unit)}</b>)
        </span>
      )}
      <span className="grow" />
      <span>
        {n} {tr('신호', 'signals')} · {formatTime(dur, unit)}
      </span>
      <span className="muted">{fileName || tr('자동 백업됨', 'auto-saved')}</span>
    </footer>
  );
}

/** 도움말·시작 화면 공통: 설명서, 문제 신고, 오프라인 파일 */
function PublicLinks() {
  const intro = introUrl();
  return (
    <div className="public-links">
      {intro && (
        <a className="btn small" href={intro}>
          <Icon name="globe" size={14} /> {tr('소개 페이지', 'About')}
        </a>
      )}
      <a className="btn small" href={GUIDE_URL} target="_blank" rel="noreferrer">
        <Icon name="report" size={14} /> {tr('사용 설명서', 'User guide')}
      </a>
      <a className="btn small" href={ISSUES_URL} target="_blank" rel="noreferrer">
        <Icon name="warn" size={14} /> {tr('문제 신고 · 기능 제안', 'Report a problem / suggest')}
      </a>
      {servedFromWeb() && (
        <a className="btn small" href={OFFLINE_FILE} download={OFFLINE_FILE} title={tr('인터넷이 없는 PC(공장, 사내망)에서 쓰는 파일 버전. 받은 파일을 더블클릭하면 열립니다.', 'File version for offline PCs. Double-click the downloaded file to open it.')}>
          <Icon name="download" size={14} /> {tr('오프라인 버전 받기', 'Download offline version')}
        </a>
      )}
      <a className="btn small" href={REPO_URL} target="_blank" rel="noreferrer">
        <Icon name="code" size={14} /> {tr('소스 코드', 'Source code')}
      </a>
    </div>
  );
}

/** 튜토리얼 시작 버튼 두 개 + 연습 문제 */
function TourButtons({ onTour, primary }: { onTour: (id: TourId) => void; primary?: boolean }) {
  return (
    <>
      {(['basic', 'plc', 'sequence'] as TourId[]).map((id, k) => (
        <button type="button" key={id} className={`btn small ${primary && k === 0 ? 'primary' : ''}`} onClick={() => onTour(id)}>
          <Icon name="play" size={14} /> {tourTitle(id)}
        </button>
      ))}
      <button type="button" className="btn small" onClick={() => useStore.getState().setPracticePicker(true)}>
        <Icon name="ruleCheck" size={14} /> {tr('연습 문제', 'Practice')}
      </button>
    </>
  );
}

const WHATS_NEW_KEY = 'timechart-studio.whats-new.v6';

/** 이전 버전을 쓰던 사람에게 한 번만: 새로 생긴 기능 */
export function WhatsNew({ onClose }: { onClose: () => void }) {
  const setTab = useStore((s) => s.setTab);
  const items: { icon: string; title: string; desc: string; go?: () => void; goLabel?: string }[] = [
    {
      icon: 'ruleCheck',
      title: tr('분전반 · 케이블 해석 (허용전류 · 전압강하)', 'Panel and cable analysis (ampacity, voltage drop)'),
      desc: tr(
        '분전반 · 변전함을 상자로 나눠 급전선으로 잇고, 전선마다 케이블 규격 (굵기 · 공사방법 · 길이) 을 정하면 [해석] 탭이 허용전류 · 전압강하 · 차단기 정격을 검토합니다. 시뮬레이션 중 전선에 마우스를 올리면 클램프 미터처럼 전류가 보입니다.',
        'Draw panels as boxes joined by feeders, give wires a cable spec, and the Analysis tab checks ampacity, voltage drop and breaker ratings. Hover a wire in the simulation to read its current.',
      ),
      go: () => F.openCircuitExample('feeders'),
      goLabel: tr('예제 열기', 'Open example'),
    },
    {
      icon: 'play',
      title: tr('타임 스위치로 전등 자동 점멸', 'Lights on a 24-hour time switch'),
      desc: tr('24시간 다이얼 타임 스위치 · 전등 · 3로 스위치가 생겼습니다. 켜지는 시각을 정하고 시뮬레이션하면 1초에 1시간씩 흐르며 전등이 켜지고 꺼집니다. 타임차트는 0~24시로 나옵니다.', 'A 24-hour dial time switch, lights and 3-way switches. The simulation runs at 1 hour per second and the chart covers 0–24 h.'),
      go: () => F.openCircuitExample('tsw-light'),
      goLabel: tr('예제 열기', 'Open example'),
    },
    {
      icon: 'help',
      title: tr('부품 쓰는 법 · 따라 배선하기', 'How to use each part · follow-along wiring'),
      desc: tr('부품을 누르면 속성에 단자 뜻 · 잇는 순서 · 예제가 나옵니다. 결선표의 [따라 배선하기]는 전선을 한 가닥씩 안내하고, 그림에 선번호도 적을 수 있습니다.', 'Click a part to see what its terminals mean and how to wire it. The wiring list can guide you wire by wire and print wire numbers on the drawing.'),
    },
    {
      icon: 'wire',
      title: tr('제어반 실물 배선 · 결선표', 'Control panel wiring & wiring list'),
      desc: tr('8핀 릴레이·타이머 소켓, 셀렉터, 비상정지, 단자대를 실제 모양과 단자 번호로 그립니다. [결선표] 탭은 "MCB1 2 → X1 8" 처럼 전선 한 가닥씩 보여 주고, 누르면 그림에서 강조, 배선한 줄은 체크합니다.', '8-pin relay and timer sockets, selector, E-stop and terminal blocks drawn as the real thing. The Wiring tab lists every wire terminal to terminal; click to highlight, tick when done.'),
      go: () => F.openCircuitExample('panel'),
      goLabel: tr('예제 열기', 'Open example'),
    },
    {
      icon: 'circuit',
      title: tr('회로도 탭 (CADe SIMU 처럼 그리고 시뮬레이션)', 'Circuit tab (draw and simulate like CADe SIMU)'),
      desc: tr('푸시버튼·릴레이·타이머·MC·전동기·램프·공압 실린더로 결선도를 그리고 버튼을 눌러 움직여 봅니다. 조작 순서를 적으면 타임차트가, 그림에서 부품 리스트가 자동으로 나옵니다.', 'Draw relay, motor and pneumatic circuits and click buttons to run them. Write the operations and the timing chart and parts list come out automatically.'),
      go: () => F.openCircuitExample('self-hold'),
      goLabel: tr('예제 열기', 'Open example'),
    },
    {
      icon: 'table',
      title: tr('동작 순서 탭 (엑셀처럼 입력)', 'Sequence tab (spreadsheet-like)'),
      desc: tr('팝업 대신 한 페이지에 ① 설비 → ⑤ 확인까지. 표에 바로 입력하고, 엑셀의 동작 순서표·I/O 리스트를 복사해 붙여 넣으면 차트가 됩니다.', 'One page from ① machine to ⑤ review. Type into tables or paste your Excel sequence table and I/O list.'),
      go: () => setTab('sequence'),
      goLabel: tr('열어 보기', 'Open'),
    },
    {
      icon: 'open',
      title: tr('설비 하나 = 파일 하나 (차트 여러 장)', 'One machine, one file (several charts)'),
      desc: tr('위쪽 차트 탭의 [+ 차트 추가]로 자동 사이클, 원점 복귀, 유닛별 차트를 한 파일에 둡니다. 보고서에서 목차와 함께 한 번에 인쇄됩니다.', 'Use "+ Add chart" in the chart tabs to keep auto cycle, homing and unit charts in one file, and print them together.'),
    },
    {
      icon: 'print',
      title: tr('인쇄: 한 장으로 · 세로 · 흑백', 'Printing: one page, portrait, B&W'),
      desc: tr('보고서 탭에서 "한 장으로"를 고르면 요약·전체 차트·스텝 표가 한 장에 들어갑니다. 흑백 프린터용은 색 대신 무늬로 구분하고, 세로 용지와 짧은 표 모아 찍기도 됩니다.', 'Pick "One page" in the Report tab. Black & white uses patterns; portrait and packed tables are supported.'),
      go: () => setTab('report'),
      goLabel: tr('보고서 보기', 'Open report'),
    },
  ];
  return (
    <Modal title={tr('새로 생긴 기능', "What's new")} onClose={onClose} width={620}>
      <div className="whats-new">
        {items.map((it) => (
          <div key={it.title} className="wn-item">
            <Icon name={it.icon} size={20} />
            <div>
              <b>{it.title}</b>
              <p>{it.desc}</p>
            </div>
            {it.go && (
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  it.go!();
                  onClose();
                }}
              >
                {it.goLabel}
              </button>
            )}
          </div>
        ))}
        <div className="wn-foot">
          <button type="button" className="btn primary" onClick={onClose}>
            {tr('확인', 'OK')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function whatsNewPending(): boolean {
  try {
    return !localStorage.getItem(WHATS_NEW_KEY);
  } catch {
    return false;
  }
}

export function markWhatsNewSeen(): void {
  try {
    localStorage.setItem(WHATS_NEW_KEY, '1');
  } catch {
    /* 무시 */
  }
}

/** 처음 방문한 사람을 위한 시작 화면 */
export function WelcomeModal({ onClose, onTour }: { onClose: () => void; onTour: (id: TourId) => void }) {
  const setTab = useStore((s) => s.setTab);
  const lang = useStore((s) => s.lang);
  const choices: { icon: string; title: string; desc: string; go: () => void }[] = [
    {
      icon: 'circuit',
      title: tr('회로도 그리기', 'Draw a circuit'),
      desc: tr('푸시버튼·릴레이·MC·타이머·전동기·실린더로 결선도를 그리고 눌러서 움직여 봅니다. 타임차트와 부품 리스트는 자동으로 나옵니다.', 'Draw relay, motor and pneumatic circuits and run them. The timing chart and parts list are made for you.'),
      go: () => F.openCircuitExample('self-hold'),
    },
    {
      icon: 'chart',
      title: tr('예제 차트 둘러보기', 'Explore the example chart'),
      desc: tr('드릴 가공 설비의 타임차트가 열려 있습니다. 파형 에지를 끌어서 고쳐 보세요.', 'A drilling machine chart is open. Drag an edge to change it.'),
      go: () => setTab('editor'),
    },
    {
      icon: 'cpu',
      title: tr('PLC 프로그램으로 만들기', 'Generate from a PLC program'),
      desc: tr('XG5000 니모닉 인쇄 PDF, GX Works CSV, 지멘스 STL, ST 코드를 열면 시뮬레이션해서 차트를 자동으로 그립니다.', 'Open an XG5000 IL PDF, GX Works CSV, Siemens STL or ST code and simulate it into a chart.'),
      go: () => setTab('plc'),
    },
    {
      icon: 'table',
      title: tr('동작 순서표로 만들기', 'Build from a sequence table'),
      desc: tr('설비 → 동작 기기 → I/O → 동작 순서를 엑셀처럼 표에 적으면(엑셀에서 붙여넣기도 됨) 타임차트를 그려 줍니다. 실무에서 만드는 순서 그대로입니다.', 'Fill in machine, devices, I/O and sequence in spreadsheet-like tables (or paste from Excel) and the chart is drawn for you.'),
      go: () => void F.newSequenceChart(),
    },
  ];
  return (
    <Modal title="TimeChart Studio" onClose={onClose} width={680}>
      <div className="welcome">
        <p className="welcome-lead">
          {tr('제어 회로도를 그리고 시뮬레이션해서 타임차트와 부품 리스트를 자동으로 만들고, PLC 프로그램으로도 차트를 만들어 보고서로 출력하는 도구입니다. 설치나 회원가입 없이 바로 쓸 수 있습니다.', 'Draw and simulate control circuits to get the timing chart and parts list automatically, generate charts from PLC programs, and print reports. No install or sign-up.')}
        </p>
        <div className="welcome-tour">
          <div>
            <b>{tr('처음이세요? 따라 하기 튜토리얼 · 연습 문제', 'New here? Tutorials and practice')}</b>
            <span>{tr('튜토리얼은 버튼을 하나씩 짚어 알려 주고(각 3분), 연습 문제는 직접 그려 보고 채점받습니다.', 'Tutorials point at each button (3 min each); practice lets you draw and get graded.')}</span>
          </div>
          <div className="welcome-tour-btns">
            <TourButtons
              primary
              onTour={(id) => {
                onClose();
                onTour(id);
              }}
            />
          </div>
        </div>
        <div className="welcome-choices">
          {choices.map((c) => (
            <button
              type="button"
              key={c.title}
              className="welcome-choice"
              onClick={() => {
                c.go();
                onClose();
              }}
            >
              <Icon name={c.icon} size={20} />
              <b>{c.title}</b>
              <span>{c.desc}</span>
            </button>
          ))}
        </div>
        <p className="welcome-phone">{tr('휴대폰에서는 차트 보기와 간단한 수정에 알맞습니다. 편집과 보고서 출력은 PC가 편합니다.', 'On a phone, use it for viewing and small edits. Editing and printing are easier on a PC.')}</p>
        <p className="welcome-privacy">
          {tr('여는 파일(PLC 프로그램, 차트)은 서버로 보내지 않습니다. 모든 계산은 이 브라우저 안에서만 하고, 작업 내용은 이 브라우저에 자동 백업됩니다.', 'Files you open are never uploaded. Everything runs in this browser, and your work is auto-saved here.')}
        </p>
        <div className="welcome-foot">
          <PublicLinks />
          <button type="button" className="btn small" onClick={() => useStore.getState().setLang(lang === 'ko' ? 'en' : 'ko')}>
            <Icon name="globe" size={14} /> {lang === 'ko' ? 'English' : '한국어'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function HelpModal({ onClose, onWelcome, onTour }: { onClose: () => void; onWelcome: () => void; onTour: (id: TourId) => void }) {
  const keys: [string, string][] = [
    ['V / D / A / M / S / N / K', tr('선택 / 그리기 / 화살표 / 치수 / 스텝 / 메모 / 마커 도구', 'Tools: select, draw, arrow, dimension, step, note, marker')],
    [tr('회로도: V / W / R / Del', 'Circuit: V / W / R / Del'), tr('선택 / 선 긋기 / 회전 / 삭제 (단자를 끌면 선, 방향키로 한 칸 이동, Ctrl+C·V·D 복사)', 'Select / wire / rotate / delete (drag a terminal to wire, arrows nudge, Ctrl+C/V/D copy)')],
    ['Ctrl+Z, Ctrl+Y', tr('실행 취소, 다시 실행', 'Undo, redo')],
    ['Ctrl+PgUp / Ctrl+PgDn', tr('설비 파일의 이전 / 다음 차트', 'Previous / next chart in the file')],
    ['Ctrl+S, Ctrl+O', tr('저장, 열기', 'Save, open')],
    ['Ctrl+P', tr('보고서 인쇄 / PDF', 'Print report / PDF')],
    ['Ctrl+D', tr('선택 신호 복제', 'Duplicate signals')],
    ['Ctrl+C / Ctrl+X / Ctrl+V', tr('선택 신호 복사 · 잘라내기 · 붙여넣기 (다른 차트 탭으로도)', 'Copy, cut, paste signals (also into other charts)')],
    ['Delete', tr('선택 항목 삭제', 'Delete selection')],
    ['Alt+↑ / Alt+↓', tr('선택 신호 위/아래로 이동', 'Move signal up/down')],
    ['Ctrl+A', tr('모든 신호 선택', 'Select all signals')],
    ['+ / - / 0', tr('확대 / 축소 / 화면 맞춤 (Ctrl+휠: 마우스 위치 확대)', 'Zoom in/out/fit (Ctrl+wheel)')],
    ['G', tr('스냅 켜기/끄기', 'Toggle snap')],
    ['Esc', tr('선택 해제 · 선택 도구', 'Clear selection')],
    [tr('더블클릭', 'Double-click'), tr('파형 구간 반전 / 값 편집 / 이름 변경', 'Toggle segment / edit value / rename')],
    [tr('우클릭', 'Right-click'), tr('신호·구간 메뉴 (시간 삽입/삭제, 스텝 생성 등)', 'Context menu (insert/delete time, steps…)')],
    [tr('눈금자 클릭', 'Ruler click'), tr('커서 A, Shift+클릭 커서 B (Δt 측정)', 'Cursor A, Shift = cursor B')],
  ];
  return (
    <Modal title={tr('TimeChart Studio 도움말', 'TimeChart Studio help')} onClose={onClose} width={720}>
      <div className="help">
        <div className="help-top">
          <PublicLinks />
          <button
            type="button"
            className="btn small"
            onClick={() => {
              onClose();
              onWelcome();
            }}
          >
            <Icon name="play" size={14} /> {tr('시작 화면', 'Start screen')}
          </button>
        </div>
        <h4>{tr('따라 하기 튜토리얼', 'Tutorials')}</h4>
        <div className="help-tours">
          <TourButtons
            onTour={(id) => {
              onClose();
              onTour(id);
            }}
          />
        </div>
        <h4>{tr('주요 기능', 'Features')}</h4>
        <ul>
          <li>{tr('회로도 탭: 푸시버튼·센서·릴레이·타이머·MC·THR·전동기·램프·PLC 블록과 공압(밸브·실린더·배관)으로 결선도를 그리고 마우스로 눌러 시뮬레이션. 조작 순서를 적으면 타임차트, 그림에서 부품 리스트(접점 수·수량)가 자동으로 나옴', 'Circuit tab: draw relay, contactor, timer, motor and pneumatic circuits and simulate by clicking. Operations become the timing chart; the drawing becomes the parts list')}</li>
          <li>{tr('동작 순서 탭: 설비 → 동작 기기 → I/O → 동작 순서를 엑셀처럼 표에 적으면(엑셀 표 붙여넣기 가능) 타임차트·사이클 타임·인터록 검토가 바로 나옴', 'Sequence tab: fill in devices, I/O and sequence in spreadsheet-like tables (paste from Excel) to get the chart, cycle time and interlock checks')}</li>
          <li>{tr('설비 파일: 한 설비의 차트 여러 장(자동 사이클, 원점 복귀, 유닛별 …)을 한 파일에 두고, 목차와 함께 한 번에 인쇄', 'Machine file: keep all charts of one machine in one file and print them together with a contents page')}</li>
          <li>{tr('PLC 프로그램(미쓰비시 GX Works 니모닉/CSV, LS XG5000, 지멘스 STL, IEC ST/SCL)을 불러와 스캔 시뮬레이션으로 타임차트 자동 생성', 'Generate charts from PLC programs (Mitsubishi, LS, Siemens STL, IEC ST) by scan simulation')}</li>
          <li>{tr('실린더/지연 설비 모델로 센서 응답을 자동 생성 → 전체 사이클 타임 산출', 'Equipment models auto-respond to outputs for full cycle-time simulation')}</li>
          <li>{tr('마우스로 파형 그리기, 에지 드래그, 실린더 동작 경사, 인과 화살표, 치수선, 공정 스텝', 'Draw waveforms, drag edges, sloped actuator motion, arrows, dimensions, steps')}</li>
          <li>{tr('타이밍 규칙 검증: 응답 시간, 인터록(동시 ON 금지), 펄스 폭, 목표 사이클 타임', 'Rule checks: response time, interlock, pulse width, cycle target')}</li>
          <li>{tr('표제란이 있는 보고서 인쇄/PDF: 한 장 요약, 가로·세로, 흑백 프린터용 무늬, 여러 장 보고서 / PNG·SVG, 엑셀 CSV, WaveDrom, 텍스트 코드', 'Reports with title block: one-page, portrait or landscape, black & white patterns, full report / PNG, SVG, Excel CSV, WaveDrom, text code')}</li>
          <li>{tr('설치 없이 오프라인 단일 HTML 파일로 실행, 작업 내용 자동 백업', 'Runs offline as a single HTML file, auto-backup')}</li>
        </ul>
        <h4>{tr('단축키 · 조작', 'Shortcuts')}</h4>
        <table className="tbl compact">
          <tbody>
            {keys.map(([k, v]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

/** 전역 단축키 */
export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.modal-back')) return;
      const s = useStore.getState();
      const t = e.target as HTMLElement;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') {
        e.preventDefault();
        F.saveProject(e.shiftKey);
        return;
      }
      if (mod && k === 'o') {
        e.preventDefault();
        F.openProject();
        return;
      }
      if (mod && k === 'p') {
        e.preventDefault();
        F.printReport();
        return;
      }
      if (typing) return;
      // 설비 파일의 차트 넘기기 (엑셀과 같은 키)
      if (mod && (e.key === 'PageUp' || e.key === 'PageDown')) {
        e.preventDefault();
        s.switchSheet(s.activeSheet + (e.key === 'PageUp' ? -1 : 1));
        return;
      }
      if (mod && k === 'z' && !e.shiftKey) {
        e.preventDefault();
        s.undo();
        return;
      }
      if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) {
        e.preventDefault();
        s.redo();
        return;
      }
      if (s.tab !== 'editor') return;
      const ids = selectedSignalIds(s.selection);
      if (mod && k === 'd') {
        e.preventDefault();
        if (ids.length) s.duplicateSignals(ids);
        return;
      }
      if (mod && k === 'a') {
        e.preventDefault();
        s.select({ type: 'signals', ids: s.project.signals.map((x) => x.id) });
        return;
      }
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && ids.length === 1) {
        e.preventDefault();
        const i = s.project.signals.findIndex((x) => x.id === ids[0]);
        s.moveSignal(ids[0], i + (e.key === 'ArrowUp' ? -1 : 1));
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const sel = s.selection;
        if (!sel) return;
        e.preventDefault();
        if (sel.type === 'signals') s.removeSignals(sel.ids);
        else if (sel.type === 'annotation') s.removeAnnotation(sel.id);
        else if (sel.type === 'step') s.removeStep(sel.id);
        else if (sel.type === 'rule') s.removeRule(sel.id);
        return;
      }
      if (e.key === 'Escape') {
        s.select(null);
        s.setRange(null);
        s.setTool('select');
        return;
      }
      if (mod || e.altKey) return;
      const tool = TOOLS.find((x) => x.key.toLowerCase() === k);
      if (tool) {
        s.setTool(tool.id);
        return;
      }
      if (e.key === '+' || e.key === '=') s.setZoom(s.zoom * 1.4);
      else if (e.key === '-') s.setZoom(s.zoom / 1.4);
      else if (e.key === '0') s.fitZoom();
      else if (k === 'g') s.setSnap(!s.snap);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
