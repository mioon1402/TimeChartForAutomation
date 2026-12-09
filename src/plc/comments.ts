import type { PlcDialect } from './types';
import { normDevice } from './devices';
import { detectDelimiter, splitCsvLine, splitLines } from './text';
import { isLsDevice } from './lsStream';

const DEVICE_RE = /^(%?[A-Z]{1,3}[0-9][0-9A-F]*(\.[0-9A-F]+)?|%[IQM][XBWD]?\d+(\.\d+)?|[A-Z]{1,2}\s?\d+(\.\d+)?|DB\d+\.DB[XBWD]\d+(\.\d+)?)$/i;
const NOISE_RE = /^(BOOL|BIT|WORD|DWORD|BIT\/WORD|INT|DINT|UINT|REAL|LREAL|TIME|BYTE|STRING|O|X|-|사용|미사용|VAR|VAR_GLOBAL|\d+)$/i;
/** 자동으로 붙은 의미 없는 변수 이름 (M_1041, X10, Y0) - 설명으로 쓰지 않음 */
const AUTO_NAME_RE = /^[A-Z]{1,2}_?\d+$/i;

/** XG5000 설명문은 16바이트에서 잘리며 한글 한 글자가 반쯤 잘리면 '?' 로 남는다 */
function cleanComment(c: string): string {
  return c.replace(/([가-힣])\?$/, '$1').trim();
}

/**
 * 디바이스 코멘트 파일 파싱 (GX Works 코멘트 CSV, XG5000 변수/코멘트, TIA 태그 테이블, "X0 시작버튼" 텍스트)
 * → 디바이스 → 설명
 */
export function parseDeviceComments(text: string, dialect: PlcDialect): Map<string, string> {
  const out = new Map<string, string>();
  const lines = splitLines(text).filter((l) => l.trim());
  if (!lines.length) return out;
  const delim = detectDelimiter(lines);
  const hasDelim = lines.some((l) => l.includes(delim));
  for (const line of lines) {
    let cells: string[] = [];
    const pickDev = (cs: string[]) => {
      if (dialect === 'ls') {
        const i = cs.findIndex((c) => isLsDevice(c));
        if (i >= 0) return i;
      }
      if (dialect === 'st') {
        const i = cs.findIndex((c) => /^%[IQM][XBWDL]?\d+(\.\d+)*$/i.test(c));
        if (i >= 0) return i;
      }
      return cs.findIndex((c) => DEVICE_RE.test(c) && !NOISE_RE.test(c));
    };
    let devIdx = -1;
    if (hasDelim && line.includes(delim)) {
      const csvCells = splitCsvLine(line, delim).map((c) => c.replace(/^"|"$/g, '').trim());
      devIdx = pickDev(csvCells);
      if (devIdx >= 0) cells = csvCells;
    }
    if (devIdx < 0) {
      if (/\S\s{2,}\S/.test(line)) {
        // PDF 에서 추출한 표: 넓은 공백이 열 구분
        cells = line.trim().split(/\s{2,}/).map((c) => c.replace(/^"|"$/g, '').trim());
      } else {
        const m = /^\s*(\S+)\s+(.+)$/.exec(line);
        if (!m) continue;
        cells = [m[1], m[2].trim()].map((c) => c.replace(/^"|"$/g, '').trim());
      }
      devIdx = pickDev(cells);
      if (devIdx < 0) continue;
    }
    const dev = normDevice(cells[devIdx], dialect === 'st' ? 'st' : dialect);
    const cand = (c: string, i: number) => i !== devIdx && c && !NOISE_RE.test(c) && !DEVICE_RE.test(c);
    const after = cells.map((c, i) => ({ c, i })).filter(({ c, i }) => i > devIdx && cand(c, i));
    const before = cells.map((c, i) => ({ c, i })).filter(({ c, i }) => i < devIdx && cand(c, i));
    const named = before.filter(({ c }) => !AUTO_NAME_RE.test(c));
    let rawComment = after.length ? after[after.length - 1].c : named.length ? named[0].c : '';
    // 2열("Y0","SOL1" 또는 "Y0 SOL1")에서는 두 번째 열이 기기 기호처럼 보여도 설명으로 인정
    if (!rawComment && cells.length === 2 && devIdx === 0 && cells[1] && !NOISE_RE.test(cells[1])) rawComment = cells[1];
    const comment = cleanComment(rawComment);
    if (comment && !out.has(dev)) out.set(dev, comment);
    // ST: 변수 이름으로도 조회 가능하게
    if (dialect === 'st' && named.length && comment) out.set(named[0].c.toUpperCase(), comment);
  }
  return out;
}
