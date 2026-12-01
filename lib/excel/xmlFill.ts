// ============================================================
// lib/excel/xmlFill.ts
// 점검표 생성 엔진 — 원본 xlsx의 XML에서 "값만" 직접 교체한다.
// ExcelJS로 다시 저장하지 않으므로 테두리/서식(셀의 s= 스타일)이 100% 보존된다.
// 입력 템플릿은 normalize.ts로 네임스페이스가 표준화된(=x: 프리픽스 없는) 상태를 가정.
// ============================================================
import JSZip from 'jszip';

export interface FillData {
  station_name: string;
  voltage: string;             // "22900V"
  capacity: string;            // "950KW"
  is_high_voltage: boolean;
  date: string;                // YYYY-MM-DD
  inspection_type: '월차' | '분기' | '반기' | '연차';
  count: number;
  inspector_name: string;
  company_name?: string;
  measure_sets?: Array<{
    voltage_A?: any; voltage_B?: any; voltage_C?: any; voltage_N?: any;
    current_A?: any; current_B?: any; current_C?: any; remarks?: string;
  }>;
  ground_resistance?: any[];   // 접지저항 측정값 (별지2-접지저항 D5↓)
  replace_names?: string[];     // 양식에 인쇄된 기존 안전관리자명 → inspector_name 으로 치환
  signature_b64?: string;       // 점검자 서명 이미지(data:image/png;base64,...) — 별지1·별지14 서명칸에 삽입
  weather?: string;             // 날씨/일기: 맑음·흐림·우천 — 별지14 D4 "(일기:OO)"
  remarks: string;
  // 별지7 열화상: 수배전반 순서(= 별지7 시트 순서)별 부위 데이터.
  //  temps = Point1~3 중심온도(촬영순), photo_y/photo_x = 최고온도 사진(실화상/열화상, base64 JPEG)
  //  키 = 계정별 부위 이름(기본 PF/PT/CH), 키 순서 = 양식 라벨과 안 맞을 때의 행 순서
  b7_panels?: Array<Record<string, { temps: number[]; photo_y?: string; photo_x?: string }> | null>;
  b7_mode?: 'high' | 'low';     // 별지7 기입 방식 — 고압: 시트=수배전반·행=부위 / 저압: 온도 행 하나=저압반 하나 (미지정 시 is_high_voltage)
  b7_labels?: string[] | null;  // 현장별 부위 이름(행 순서) — 있으면 라벨 매칭 대신 이 순서로 넣고, 행·사진 라벨 셀도 이 이름으로 교체
  // 이 생성에 쓴 양식의 종별(분기/반기/연차). 연차 양식 하나로 분기·반기도 만들 때
  //  연차 전용 시트(전원품질·변압기점검·고압) 삭제 + 점검종별 동그라미 위치 이동에 쓴다. 미지정 = '분기'(구버전 동작)
  template_group?: '분기' | '반기' | '연차';
  // 저압 수전 현장: 한전ON에 최대수요전력·역률이 나오지 않아 전원품질 최대전력(E)·역률(I)을 임의값으로 채움
  auto_power?: boolean;
  // 충전기 시리얼넘버(관리구역에 등록) — 별지14 '모델명(일련번호)' 칸(H13·H14)에 "모델 (1번 SN, 2번 SN…)"으로 기입
  chargers?: Array<{ name: string; serial: string }>;
}

// 별지1 수배전반별 측정값 셀(병합셀 앵커). 개소마다 병합 행높이가 달라
// '개소#1 + 10행' 식의 균등 간격이 아니다. 각 셀은 R{n}:S{m}/T{n}:V{m} 병합의
// 좌상단(앵커)이어야 값이 보인다. 앵커가 아닌 칸(예: R24)에 쓰면 병합에 가려 누락된다.
// 모든 충전소 양식 + 공용 고압/저압 템플릿에서 동일 확인.
const PANEL = [
  { v: { A: 'R13', B: 'R14', C: 'R16', N: 'R19' }, i: { A: 'T13', B: 'T14', C: 'T16' } },
  { v: { A: 'R23', B: 'R26', C: 'R28', N: 'R30' }, i: { A: 'T23', B: 'T26', C: 'T28' } },
  { v: { A: 'R32', B: 'R33', C: 'R35', N: 'R37' }, i: { A: 'T32', B: 'T33', C: 'T35' } },
];

function ymd(d: string) {
  const [y, m, day] = d.split('-');
  return { yyyy: y, yy: y.slice(2), m: String(+m), mm: m, d: String(+day), dd: day, int: +d.replace(/-/g, '') };
}
export function xmlEsc(s: string) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
export function colToNum(col: string) { let n = 0; for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64); return n; }
function refParts(ref: string) { const m = ref.match(/^([A-Z]+)(\d+)$/)!; return { col: m[1], colN: colToNum(m[1]), row: +m[2] }; }

// ── 셀 하나의 값을 교체(없으면 삽입). 기존 s= 스타일 보존 ──
export function setCell(xml: string, ref: string, value: any, isNum: boolean): string {
  const { row } = refParts(ref);
  const cellRe = new RegExp(`<c r="${ref}"([^>]*?)(/>|>[\\s\\S]*?</c>)`);
  const inner = isNum
    ? `<v>${value}</v>`
    : `<is><t xml:space="preserve">${xmlEsc(value)}</t></is>`;
  const m = xml.match(cellRe);
  if (m) {
    const attrs = m[1];
    const sMatch = attrs.match(/\ss="\d+"/);
    const s = sMatch ? sMatch[0] : '';
    const t = isNum ? '' : ' t="inlineStr"';
    return xml.replace(cellRe, `<c r="${ref}"${s}${t}>${inner}</c>`);
  }
  // 셀이 없으면 해당 행에 컬럼 순서로 삽입
  const newCell = `<c r="${ref}"${isNum ? '' : ' t="inlineStr"'}>${inner}</c>`;
  const rowRe = new RegExp(`(<row r="${row}"[^>]*>)([\\s\\S]*?)(</row>)`);
  const rm = xml.match(rowRe);
  if (rm) {
    const cells = rm[2];
    const targetN = refParts(ref).colN;
    // 기존 셀들의 위치를 보고 삽입 지점 결정
    const cellTags = [...cells.matchAll(/<c r="([A-Z]+\d+)"[\s\S]*?(?:\/>|<\/c>)/g)];
    let insertAt = cells.length;
    for (const ct of cellTags) {
      if (refParts(ct[1]).colN > targetN) { insertAt = ct.index!; break; }
    }
    const newCells = cells.slice(0, insertAt) + newCell + cells.slice(insertAt);
    return xml.replace(rowRe, `${rm[1]}${newCells}${rm[3]}`);
  }
  // 행 자체가 없으면 sheetData에 행 순서로 삽입
  const newRow = `<row r="${row}">${newCell}</row>`;
  const rowTags = [...xml.matchAll(/<row r="(\d+)"/g)];
  let insertPos = -1;
  for (const rt of rowTags) { if (+rt[1] > row) { insertPos = rt.index!; break; } }
  if (insertPos >= 0) return xml.slice(0, insertPos) + newRow + xml.slice(insertPos);
  return xml.replace(/<\/sheetData>/, `${newRow}</sheetData>`);
}

// ── sharedStrings 파싱 (인덱스→텍스트) ──
export function parseShared(ss: string): string[] {
  const out: string[] = [];
  for (const si of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    const texts = [...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]);
    out.push(texts.join('')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  }
  return out;
}

// ── 상단 영역 날짜 토큰 치환 (위치/연도표기 달라도 동작) ──
function replaceDates(xml: string, shared: string[], date: string, maxRow: number): string {
  const t = ymd(date);
  // 대상: rows 1..maxRow 의 문자열 셀(t="s")
  return xml.replace(/<c r="([A-Z]+)(\d+)"([^>]*?)t="s"[^>]*>\s*<v>(\d+)<\/v>\s*<\/c>/g,
    (full, col, rowStr, attrs, idx) => {
      if (+rowStr > maxRow) return full;
      let s = shared[+idx]; if (s == null) return full;
      const before = s;
      s = s.replace(/\d{4}\s*년/g, `${t.yyyy}년`);
      if (s === before) s = s.replace(/(?<!\d)\d{2}\s*년/g, `${t.yy}년`);
      s = s.replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, `${t.m}월 ${t.dd}일`);
      s = s.replace(/(?<!\d)\d{1,2}\s*월(?!\s*\d)/g, `${t.m}월`);
      s = s.replace(/(?<!\d)\d{1,2}\s*일/g, `${t.dd}일`);
      if (s === before) return full;
      const sMatch = attrs.match(/\ss="\d+"/);
      const sAttr = sMatch ? sMatch[0] : '';
      return `<c r="${col}${rowStr}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(s)}</t></is></c>`;
    });
}

// 헤더의 '년'/'월'/'일' 라벨 옆 숫자 날짜셀 채우기.
//  · 정부 표준 별지는 [연(2칸)] 년 [월(2칸)] 월 [일(2칸)] 일 구조 → 라벨 2칸 왼쪽이 숫자값.
//  · 텍스트형 날짜는 replaceDates가, 숫자형(전원품질 AA3/AE3/AI3, 고압 AA5/AE5/AI5 등)은 이 함수가 처리.
//  → 전원품질·변압기·고압처럼 별도 채우기 함수가 없던 시트의 날짜가 양식 원본값으로 남던 문제 해결.
function fillHeaderDateNumbers(xml: string, shared: string[], date: string): string {
  const t = ymd(date);
  const labels: Array<[string, number]> = [['년', +t.yy], ['월', +t.m], ['일', +t.d]];
  const found = [...xml.matchAll(/<c r="([A-Z]+)(\d+)"[^>]*?t="s"[^>]*?><v>(\d+)<\/v>/g)];
  for (const m of found) {
    const col = m[1], row = +m[2];
    if (row > 10) continue;                       // 헤더 영역 한정
    const txt = (shared[+m[3]] || '').trim();
    const lab = labels.find(([l]) => txt === l);
    if (!lab) continue;
    const numColNum = colToNum(col) - 2;
    if (numColNum < 1) continue;
    xml = setCell(xml, `${numToCol(numColNum)}${row}`, lab[1], true);
  }
  return xml;
}

function num(v: any) { return v !== '' && v !== null && v !== undefined && !isNaN(Number(v)) ? Number(v) : null; }

// 컬럼 번호(1-base) → 문자 (8 → "H", 31 → "AE")
export function numToCol(n: number): string { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }

// 셀 내용만 비우고 스타일(s=)은 보존 (병합/테두리 유지). 없으면 그대로.
export function clearCell(xml: string, ref: string): string {
  const cellRe = new RegExp(`<c r="${ref}"([^>]*?)(/>|>[\\s\\S]*?</c>)`);
  return xml.replace(cellRe, (_full, attrs) => {
    const s = (attrs.match(/\ss="\d+"/) || [''])[0];
    return `<c r="${ref}"${s}/>`;
  });
}

// ── 양식에 고정 인쇄된 안전관리자/점검자/서명 이름을 로그인 계정명으로 치환 ──
// sharedStrings.xml(<t> 내부) 및 시트 inline 문자열(<t> 내부) 모두에 적용.
// 부분 문자열도 치환하므로 별지14의 "(성 명) 황건우 (서명)" 같은 결합 셀도 처리된다.
function replaceNamesInXml(xml: string, names: string[], replacement: string): string {
  if (!replacement || !names || !names.length) return xml;
  return xml.replace(/(<t[^>]*>)([\s\S]*?)(<\/t>)/g, (full, open, inner, close) => {
    let s = inner;
    for (const nm of names) {
      if (!nm) continue;
      // XML 이스케이프된 형태/원문 모두 안전하게 단순 치환
      s = s.split(nm).join(xmlEsc(replacement));
    }
    return s === inner ? full : `${open}${s}${close}`;
  });
}

function fillByeolji1(xml: string, d: FillData): string {
  const t = ymd(d.date);
  xml = setCell(xml, 'B2', d.station_name, false);
  xml = setCell(xml, 'T3', d.inspector_name, false);
  xml = setCell(xml, 'B5', d.voltage, false);
  xml = setCell(xml, 'D5', d.capacity, false);
  xml = setCell(xml, 'B6', t.int, true);
  xml = setCell(xml, 'H6', d.inspection_type, false);
  xml = setCell(xml, 'J6', d.count || 1, true);
  (d.measure_sets || []).forEach((set, i) => {
    const p = PANEL[i]; if (!p) return;
    const map: [string, any][] = [
      [p.v.A, set.voltage_A], [p.v.B, set.voltage_B], [p.v.C, set.voltage_C], [p.v.N, set.voltage_N],
      [p.i.A, set.current_A], [p.i.B, set.current_B], [p.i.C, set.current_C],
    ];
    for (const [ref, val] of map) { const n = num(val); if (n !== null) xml = setCell(xml, ref, n, true); }
  });
  const rem = (d.measure_sets || []).map((s, i) => s.remarks ? `#${i + 1}: ${s.remarks}` : '').filter(Boolean).join(' / ')
    || d.remarks || '특이사항없음';
  xml = setCell(xml, 'A50', rem, false);
  return xml;
}

function fillByeolji14(xml: string, shared: string[], d: FillData): string {
  const t = ymd(d.date);
  xml = setCell(xml, 'G4', `${t.yy}년${t.mm}월${t.dd}일`, false);
  xml = setCell(xml, 'D4', `(일기:${d.weather || '맑음'})`, false);   // 날씨/일기
  xml = setCell(xml, 'C7', d.station_name, false);
  const vNum = parseInt(d.voltage.replace(/[^0-9]/g, '') || '0', 10);
  const cNum = d.capacity.replace(/[^0-9]/g, '');
  xml = setCell(xml, 'C8', d.is_high_voltage ? `${vNum.toLocaleString()}[V] / ${cNum}[㎾]` : `${vNum}[V]/ ${cNum}[㎾]`, false);
  // 종합의견(C38): 직접 입력값 우선. 비어 있고 개소별 특이사항이 하나라도 있으면
  // '특이사항없음'을 적지 않고 공란으로 둔다. 모두 없을 때만 '특이사항없음'.
  const hasPanelRemark14 = (d.measure_sets || []).some((s) => s.remarks && String(s.remarks).trim());
  const overall14 = (d.remarks && d.remarks.trim()) ? d.remarks : (hasPanelRemark14 ? '' : '특이사항없음');
  xml = setCell(xml, 'C38', overall14, false);
  if (d.chargers?.length) xml = fillB14Serials(xml, shared, d.chargers);
  return xml;
}

// 별지14 모델명(일련번호): H13·H14 의 기존 모델 글자는 살리고 뒤에 "(1번 SN, 2번 SN…)"를 붙인다.
//  · 모델이 두 줄이고 시리얼 종류(앞 글자: Q / DP / EV …)도 두 가지면 줄마다 한 종류씩
//    (번호가 빠른 종류 = 윗줄. 예: 1번 200kW Q…, 2~N번 350kW DP…)
//  · 그 밖에는 번호 순으로 반씩 나눠 두 줄에 적는다
//  · 줄 수에 맞춰 13·14행 높이를 늘린다(셀은 줄바꿈 서식)
export function fillB14Serials(xml: string, shared: string[], chargers: Array<{ name: string; serial: string }>): string {
  const list = chargers.filter((c) => c.serial).map((c, i) => {
    const n = parseInt(String(c.name).replace(/[^0-9]/g, ''), 10);
    return { no: Number.isFinite(n) ? n : i + 1, label: c.name || `${i + 1}번`, serial: c.serial };
  }).sort((a, b) => a.no - b.no);
  if (!list.length) return xml;
  const stripSerials = (t: string) => t.replace(/\s*\([^)]*\d{6,}[^)]*\)\s*/g, ' ').trim();
  const m1 = stripSerials(cellText(xml, shared, 'H13'));
  const m2 = stripSerials(cellText(xml, shared, 'H14'));
  const fmt = (xs: typeof list) => xs.map((c) => `${c.label} ${c.serial}`).join(', ');
  const kind = (sn: string) => (sn.match(/^[A-Za-z]+/) || [sn.slice(0, 2)])[0].toUpperCase();
  const groups: Array<typeof list> = [];
  const byKind = new Map<string, typeof list>();
  for (const c of list) { const k = kind(c.serial); if (!byKind.has(k)) { byKind.set(k, []); groups.push(byKind.get(k)!); } byKind.get(k)!.push(c); }
  let a: typeof list, b: typeof list;
  if (m1 && m2 && groups.length === 2) { [a, b] = groups; }
  else { const h = Math.ceil(list.length / 2); a = list.slice(0, h); b = list.slice(h); }
  const line = (model: string, xs: typeof list) => (xs.length ? `${model ? model + ' ' : ''}(${fmt(xs)})` : model);
  const t13 = line(m1, a);
  const t14 = line(m2, b);
  xml = setCell(xml, 'H13', t13, false);
  xml = setCell(xml, 'H14', t14, false);
  // 행 높이: H~L 병합 폭 ≈ 영문 45자/줄, 한 줄 16.4pt
  const lines = (t: string) => Math.max(1, Math.ceil(t.length / 42));
  for (const [r, t] of [[13, t13], [14, t14]] as const) {
    const ht = (lines(t) * 15 + 2).toFixed(1);
    if (lines(t) < 2) continue;
    xml = xml.replace(new RegExp(`<row r="${r}"([^>]*?)(/?)>`), (_m, attrs: string, sl: string) => {
      const a2 = attrs.replace(/\s(ht|customHeight)="[^"]*"/g, '');
      return `<row r="${r}"${a2} ht="${ht}" customHeight="1"${sl}>`;
    });
  }
  return xml;
}

// 셀의 표시 문자열(공유문자열/인라인) — 라벨 판독용
export function cellText(xml: string, shared: string[], ref: string): string {
  const m = xml.match(new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`));
  if (!m) return '';
  const inner = m[2] || '';
  const v = inner.match(/<v>([\s\S]*?)<\/v>/);
  if (/t="s"/.test(m[1]) && v) return shared[+v[1]] || '';
  const t = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
  return t ? t[1] : v ? v[1] : '';
}

// ── 별지7 양식 구조 자동 탐지 ──
// 양식마다 온도 행·사진 칸 위치가 다르다(로컬 양식 전수 조사):
//  · 고압: 온도 13·15·17행(라벨 PF/PT/CH 등) + 사진 A19:S27·A29:S37·A39:S47
//  · 저압: 온도 13행 1개 / 13·14행 / 13·15행 (라벨 '측정부위') + 사진 A16:S24, A17:S25 등 1~2칸
// → A열 '온도측정' 행 = 온도 행(라벨 = 위쪽 첫 텍스트 행), 'A{r1}:S{r2}'(6행 이상) 병합 = 사진 칸(라벨 = 바로 아래 행).
//   첫 페이지('종합의견' 행 이전)만 사용. 못 찾으면 고압 기본 구조.
interface B7Layout {
  rows: { row: number; labelRef: string | null }[];
  photos: { r1: number; r2: number; labelRef: string }[];
}
const B7_DEFAULT_LAYOUT: B7Layout = {
  rows: [{ row: 13, labelRef: 'A12' }, { row: 15, labelRef: 'A14' }, { row: 17, labelRef: 'A16' }],
  photos: [{ r1: 19, r2: 27, labelRef: 'A28' }, { r1: 29, r2: 37, labelRef: 'A38' }, { r1: 39, r2: 47, labelRef: 'A48' }],
};

// 한 시트 안의 페이지들: '종합의견' 행마다 한 페이지가 끝난다 (KINTEX 고압처럼 한 시트에 수배전반 3페이지)
function detectB7Pages(xml: string, shared: string[]): B7Layout[] {
  const aText = new Map<number, string>();
  for (const m of xml.matchAll(/<c r="A(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const inner = m[3] || '';
    const v = inner.match(/<v>([\s\S]*?)<\/v>/);
    const t = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
    const s = (/t="s"/.test(m[2]) && v) ? (shared[+v[1]] || '') : t ? t[1] : v ? v[1] : '';
    if (s.trim()) aText.set(+m[1], s.trim());
  }
  const compact = (s: string) => s.replace(/\s+/g, '');
  const ends = [...aText].filter(([, s]) => s.includes('종합의견')).map(([r]) => r).sort((a, b) => a - b);
  if (!ends.length) ends.push(60);
  const merges = [...xml.matchAll(/<mergeCell ref="A(\d+):S(\d+)"/g)].map((m) => ({ r1: +m[1], r2: +m[2] })).filter((p) => p.r2 - p.r1 >= 5);
  const pages: B7Layout[] = [];
  let start = 0;
  for (const end of ends) {
    const rows = [...aText]
      .filter(([r, s]) => r > start && r < end && compact(s) === '온도측정')
      .map(([r]) => r).sort((a, b) => a - b)
      .map((r) => {
        let lr: number | null = null;
        for (let k = r - 1; k > start; k--) { const s = aText.get(k); if (s && compact(s) !== '온도측정') { lr = k; break; } }
        return { row: r, labelRef: lr ? `A${lr}` : null };
      });
    const photos = merges.filter((p) => p.r1 > start && p.r1 < end).sort((a, b) => a.r1 - b.r1).map((p) => ({ ...p, labelRef: `A${p.r2 + 1}` }));
    if (rows.length || photos.length) pages.push({ rows, photos });
    start = end;
  }
  return pages.length ? pages : [B7_DEFAULT_LAYOUT];
}
// 첫 페이지 (예전 동작)
function detectB7Layout(xml: string, shared: string[]): B7Layout { return detectB7Pages(xml, shared)[0]; }

// 라벨 셀(A12/A14/A16 = 측정 행 라벨, A28/A38/A48 = 사진 라벨) → 각 행에 들어갈 부위 이름.
//  · 라벨과 부위 이름이 같으면(공백·대소문자 무시, 포함관계 허용) 그 행에 배치
//  · 못 맞춘 행(예: 라벨이 '측정부위'뿐인 양식)은 남은 부위를 계정 목록 순서대로 채움
function b7RowParts(xml: string, shared: string[], refs: (string | null)[], panel: Record<string, unknown> | null): (string | null)[] {
  const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();
  const keys = Object.keys(panel || {});
  const used = new Set<string>();
  const rows = refs.map((r) => {
    const label = norm(r ? cellText(xml, shared, r) : '');
    if (!label) return null;
    const k = keys.find((k) => !used.has(k) && (norm(k) === label || (norm(k).length >= 2 && label.length <= 12 && (label.includes(norm(k)) || norm(k).includes(label)))));
    if (k) used.add(k);
    return k || null;
  });
  const rest = keys.filter((k) => !used.has(k));
  return rows.map((k) => k ?? rest.shift() ?? null);
}

// 3점 온도차(최고−최저) 판정
function b7Verdict(temps: number[]): string {
  if (temps.length < 2) return '5℃ 이하';
  const diff = Math.max(...temps) - Math.min(...temps);
  return diff <= 5 ? '5℃ 이하' : diff < 10 ? '5℃ 초과 ~ 10℃' : '10℃ 이상';
}

function fillByeolji7(xml: string, shared: string[], d: FillData): string {
  const t = ymd(d.date);
  xml = setCell(xml, 'AC3', `${t.yy}년`, false);
  xml = setCell(xml, 'AE3', +t.m, true);
  xml = setCell(xml, 'AI3', +t.d, true);
  xml = replaceDates(xml, shared, d.date, 5);
  // 양식에서 찾은 온도 행(고압 13·15·17 / 저압 13, 13·14, 13·15 등)의 잔존 값 비우기 + 판정 기본값.
  // (예전엔 13·15·17 고정이라 저압 양식의 15행(제목)·17행(사진칸)에 판정이 잘못 들어갔다)
  // 사진에서 뽑은 온도·사진은 미디어 정리 후 planB7/executeB7Plan 에서 기입한다.
  for (const pg of detectB7Pages(xml, shared)) for (const { row } of pg.rows) xml = writeB7Row(xml, row, []);
  return xml;
}

type B7Panel = NonNullable<NonNullable<FillData['b7_panels']>[number]>;
type B7Data = B7Panel[string];

// 온도 행 하나 기입: Point1~3(H/P/X 병합 앵커) + AF 판정. 온도가 없으면 비우고 '5℃ 이하'
function writeB7Row(xml: string, row: number, temps: number[]): string {
  for (let c = 8; c <= 31; c++) xml = clearCell(xml, `${numToCol(c)}${row}`);
  const t = temps.filter((v) => typeof v === 'number' && isFinite(v)).slice(0, 3);
  t.forEach((v, i) => { xml = setCell(xml, `${['H', 'P', 'X'][i]}${row}`, v, true); });
  return setCell(xml, `AF${row}`, b7Verdict(t), false);
}

interface B7SheetPlan {
  path: string;
  rows: { row: number; data: B7Data | null; labelRef?: string | null; name?: string | null }[];
  photos: { r1: number; r2: number; data: B7Data | null; labelRef?: string | null; name?: string | null }[];
}

// 수배전반 데이터 → 시트별 기입 계획
//  · 고압(high): 별지7 시트 i = 수배전반 i. 시트 안 온도 행·사진 칸은 부위 이름↔라벨 매칭(못 맞추면 계정 부위 순서)
//  · 저압(low): 온도 행 하나 = 저압반 하나. 시트 순서 × 행 순서로 수배전반 순서대로 채움
//               (KINTEX 저압처럼 한 시트 13·14행에 저압반 2개). 사진 칸은 같은 시트의 같은 순번 저압반 사진
//  · 현장별 부위(labels): 라벨 매칭 없이 labels 순서대로 행·사진 칸에 넣고, 라벨 셀을 그 이름으로 교체
//    (행 라벨이 행마다 따로 있을 때만 교체 — 저압처럼 '측정부위' 머리글 하나를 공유하면 행 라벨은 그대로)
async function planB7(zip: JSZip, sheets: string[], shared: string[], panels: NonNullable<FillData['b7_panels']>, mode: 'high' | 'low', labels?: string[] | null): Promise<B7SheetPlan[]> {
  const plans: B7SheetPlan[] = [];
  let slot = 0;      // 고압: 페이지 순번 = 수배전반 순번 / 저압: 온도 행 순번 = 저압반 순번
  for (let s = 0; s < sheets.length; s++) {
    const xml = await zip.file(sheets[s])?.async('string'); if (!xml) continue;
    for (const lay of detectB7Pages(xml, shared)) {
      if (labels?.length) {
        const panel = panels[slot++] || null;
        const nameAt = (k: number) => (k < labels.length ? labels[k] : null);
        const pick = (k: string | null) => (panel && k ? panel[k] ?? null : null);
        const rowLabelsDistinct = new Set(lay.rows.map((r) => r.labelRef)).size === lay.rows.length;
        plans.push({
          path: sheets[s],
          rows: lay.rows.map((r, k) => ({ row: r.row, data: pick(nameAt(k)), labelRef: rowLabelsDistinct ? r.labelRef : null, name: nameAt(k) })),
          photos: lay.photos.map((p, k) => ({ r1: p.r1, r2: p.r2, data: pick(nameAt(k)), labelRef: p.labelRef, name: nameAt(k) })),
        });
      } else if (mode === 'low') {
        const rows = lay.rows.map((r) => { const p = panels[slot++]; return { row: r.row, data: p ? (Object.values(p)[0] ?? null) : null }; });
        plans.push({ path: sheets[s], rows, photos: lay.photos.map((ph, k) => ({ r1: ph.r1, r2: ph.r2, data: rows[k]?.data ?? null })) });
      } else {
        const panel = panels[slot++] || null;
        const rowParts = b7RowParts(xml, shared, lay.rows.map((r) => r.labelRef), panel);
        const photoParts = b7RowParts(xml, shared, lay.photos.map((p) => p.labelRef), panel);
        const pick = (k: string | null) => (panel && k ? panel[k] ?? null : null);
        plans.push({
          path: sheets[s],
          rows: lay.rows.map((r, k) => ({ row: r.row, data: pick(rowParts[k]) })),
          photos: lay.photos.map((p, k) => ({ r1: p.r1, r2: p.r2, data: pick(photoParts[k]) })),
        });
      }
    }
  }
  return plans;
}

const planHasData = (p: B7SheetPlan) => p.rows.some((r) => r.data) || p.photos.some((ph) => ph.data);

// 계획 실행: 온도 행 기입 + 사진 칸에 실화상(A:S)/열화상(T:AL) 삽입
//  clearEmptyRows=true 면 데이터가 들어가는 시트의 나머지 온도 행은 비운다(고압 재반영 시 옛 값 제거)
async function executeB7Plan(zip: JSZip, plans: B7SheetPlan[], clearEmptyRows: boolean) {
  const toBuf = (b64?: string) => (b64 ? Buffer.from(b64.replace(/^data:image\/[a-zA-Z+]+;base64,/, ''), 'base64') : null);
  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    if (!planHasData(plan)) continue;
    let xml = await zip.file(plan.path)!.async('string');
    for (const r of plan.rows) if (r.data || clearEmptyRows) xml = writeB7Row(xml, r.row, r.data?.temps || []);
    // 현장별 부위: 행·사진 라벨 셀을 부위 이름으로 교체
    for (const it of [...plan.rows, ...plan.photos]) if (it.name && it.labelRef) xml = setCell(xml, it.labelRef, it.name, false);
    zip.file(plan.path, xml);
    const pics: SheetPic[] = [];
    for (const ph of plan.photos) {
      const y = toBuf(ph.data?.photo_y), x = toBuf(ph.data?.photo_x);
      if (y) pics.push({ buf: y, c1: 0, r1: ph.r1 - 1, c2: 19, r2: ph.r2 });    // 실화상 A:S (0기반 시작 행, 끝 다음 행)
      if (x) pics.push({ buf: x, c1: 19, r1: ph.r1 - 1, c2: 38, r2: ph.r2 });   // 열화상 T:AL
    }
    try { await addSheetPictures(zip, plan.path, pics, `b7s${i + 1}_${Date.now().toString(36)}`); }
    catch (e) { console.error('별지7 사진 삽입 실패:', e); }
  }
}

// ── 별지7 사진 삽입 ──
// 병합 사진칸(실화상 A19:S27 / 열화상 T19:AL27, 10행 간격)에 비율 유지·가운데 정렬로 떠있는 그림을 넣는다.
// (엑셀 365 셀-안-그림 대신 드로잉 앵커 → 구버전 엑셀·PDF 변환에서도 표시)
const EMU_PX = 9525, EMU_PT = 12700;

function jpegSize(buf: Buffer): { w: number; h: number } | null {
  let i = 2;
  while (i + 9 < buf.length && buf[i] === 0xff) {
    const m = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

// 시트의 열 너비(EMU)·행 높이(EMU) 조회기
function sheetMetrics(sx: string) {
  const fmt = sx.match(/<sheetFormatPr\b[^>]*>/)?.[0] || '';
  const defW = +(fmt.match(/defaultColWidth="([\d.]+)"/)?.[1] || 0) || (+(fmt.match(/baseColWidth="([\d.]+)"/)?.[1] || 8) + 0.71);
  const defH = +(fmt.match(/defaultRowHeight="([\d.]+)"/)?.[1] || 15);
  const cols: Array<{ min: number; max: number; w: number; hidden: boolean }> = [];
  for (const m of sx.matchAll(/<col\b[^>]*\/>/g)) {
    const a = m[0];
    cols.push({ min: +(a.match(/min="(\d+)"/)?.[1] || 0), max: +(a.match(/max="(\d+)"/)?.[1] || 0), w: +(a.match(/width="([\d.]+)"/)?.[1] || defW), hidden: /hidden="(1|true)"/.test(a) });
  }
  const rows = new Map<number, number>();
  for (const m of sx.matchAll(/<row\b[^>]*>/g)) {
    const r = +(m[0].match(/\br="(\d+)"/)?.[1] || 0);
    const ht = m[0].match(/\bht="([\d.]+)"/)?.[1];
    if (r) rows.set(r, /hidden="(1|true)"/.test(m[0]) ? 0 : ht ? +ht : defH);
  }
  const charsToPx = (w: number) => Math.trunc(((256 * w + Math.trunc(128 / 7)) / 256) * 7);
  // 0기반 열/행 인덱스
  const colW = (c: number) => { const e = cols.find((x) => c + 1 >= x.min && c + 1 <= x.max); return e?.hidden ? 0 : charsToPx(e ? e.w : defW) * EMU_PX; };
  const rowH = (r: number) => (rows.has(r + 1) ? rows.get(r + 1)! : defH) * EMU_PT;
  return { colW, rowH };
}

// 0기반 시작 인덱스에서 거리(EMU)만큼 떨어진 셀+오프셋
function walk(start: number, dist: number, size: (i: number) => number): { idx: number; off: number } {
  let i = start, rest = dist;
  while (rest >= size(i) && size(i) >= 0 && i < start + 500) { rest -= size(i); i++; }
  return { idx: i, off: Math.max(0, Math.round(rest)) };
}

interface SheetPic { buf: Buffer; c1: number; r1: number; c2: number; r2: number } // 0기반, c2/r2 = 병합 끝 다음 칸

async function addSheetPictures(zip: JSZip, sheetPath: string, pics: SheetPic[], tag: string) {
  if (!pics.length) return;
  let sx = await zip.file(sheetPath)!.async('string');
  const relsPath = sheetPath.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels');
  let srels = (await zip.file(relsPath)?.async('string')) ||
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  let ct = (await zip.file('[Content_Types].xml')!.async('string'));

  // 드로잉 파트 찾기(없으면 생성)
  let drawPath: string | null = null;
  const dm = sx.match(/<drawing r:id="([^"]+)"/);
  if (dm) {
    const tm = srels.match(new RegExp(`Id="${dm[1]}"[^>]*Target="([^"]+)"`)) || srels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${dm[1]}"`));
    if (tm) drawPath = 'xl/' + tm[1].replace(/^\.\.\//, '').replace(/^\/?xl\//, '');
  }
  if (!drawPath || !zip.file(drawPath)) {
    let n = 1; while (zip.file(`xl/drawings/drawing${n}.xml`)) n++;
    drawPath = `xl/drawings/drawing${n}.xml`;
    zip.file(drawPath, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"></xdr:wsDr>');
    ct = ct.replace(/<\/Types>/, `<Override PartName="/${drawPath}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`);
    const rid = `rIdB7d${n}`;
    srels = srels.replace(/<\/Relationships>/, `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${n}.xml"/></Relationships>`);
    if (!/xmlns:r=/.test(sx.match(/<worksheet\b[^>]*>/)?.[0] || '')) sx = sx.replace(/<worksheet\b/, '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
    // 스키마 순서: drawing 은 legacyDrawing/picture/oleObjects/controls/tableParts/extLst 앞
    const before = sx.match(/<(legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/);
    sx = before ? sx.replace(before[0], `<drawing r:id="${rid}"/>${before[0]}`) : sx.replace(/<\/worksheet>/, `<drawing r:id="${rid}"/></worksheet>`);
    zip.file(sheetPath, sx);
  }
  zip.file(relsPath, srels);

  const drelsPath = drawPath.replace(/drawings\/(drawing\d+)\.xml$/, 'drawings/_rels/$1.xml.rels');
  let drels = (await zip.file(drelsPath)?.async('string')) ||
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  let dx = await zip.file(drawPath)!.async('string');
  const wsDrOpen = dx.match(/<xdr:wsDr\b[^>]*>/)?.[0] || '';
  let open2 = wsDrOpen;
  if (!/xmlns:a=/.test(open2)) open2 = open2.replace('<xdr:wsDr', '<xdr:wsDr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"');
  if (!/xmlns:r=/.test(open2)) open2 = open2.replace('<xdr:wsDr', '<xdr:wsDr xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
  if (open2 !== wsDrOpen) dx = dx.replace(wsDrOpen, open2);
  if (/<xdr:wsDr\b[^>]*\/>/.test(dx)) dx = dx.replace(/<xdr:wsDr\b([^>]*)\/>/, '<xdr:wsDr$1></xdr:wsDr>');

  if (!/<Default\s+Extension\s*=\s*"jpeg"/i.test(ct)) ct = ct.replace(/(<Types\b[^>]*>)/, '$1<Default Extension="jpeg" ContentType="image/jpeg"/>');
  zip.file('[Content_Types].xml', ct);

  const { colW, rowH } = sheetMetrics(sx);
  let nextId = Math.max(0, ...[...dx.matchAll(/<xdr:cNvPr\b[^>]*\bid="(\d+)"/g)].map((m) => +m[1])) + 1;
  let anchors = '';
  pics.forEach((p, k) => {
    const size = jpegSize(p.buf) || { w: 4, h: 3 };
    let boxW = 0, boxH = 0;
    for (let c = p.c1; c < p.c2; c++) boxW += colW(c);
    for (let r = p.r1; r < p.r2; r++) boxH += rowH(r);
    const pad = 0.04;
    const scale = Math.min((boxW * (1 - 2 * pad)) / size.w, (boxH * (1 - 2 * pad)) / size.h);
    const cx = Math.round(size.w * scale), cy = Math.round(size.h * scale);
    const from = { c: walk(p.c1, (boxW - cx) / 2, colW), r: walk(p.r1, (boxH - cy) / 2, rowH) };
    let media = 1; while (zip.file(`xl/media/${tag}_${media}.jpeg`)) media++;
    const mediaName = `${tag}_${media}.jpeg`;
    zip.file(`xl/media/${mediaName}`, p.buf);
    let rn = nextId; while (new RegExp(`Id="rIdB7p${rn}"`).test(drels)) rn++;   // 기존 관계 ID와 충돌 방지(재반영 시)
    const rid = `rIdB7p${rn}`;
    drels = drels.replace(/<\/Relationships>/, `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/></Relationships>`);
    anchors += `<xdr:oneCellAnchor><xdr:from><xdr:col>${from.c.idx}</xdr:col><xdr:colOff>${from.c.off}</xdr:colOff><xdr:row>${from.r.idx}</xdr:row><xdr:rowOff>${from.r.off}</xdr:rowOff></xdr:from>` +
      `<xdr:ext cx="${cx}" cy="${cy}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${nextId}" name="열화상사진 ${k + 1}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
      `<xdr:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
      `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`;
    nextId++;
  });
  dx = dx.replace(/<\/xdr:wsDr>/, `${anchors}</xdr:wsDr>`);
  zip.file(drawPath, dx);
  zip.file(drelsPath, drels);
}

function fillByeolji2Ground(xml: string, shared: string[], d: FillData): string {
  xml = replaceDates(xml, shared, d.date, 8);
  // 접지저항 측정값: D5, D6, D7 ...
  (d.ground_resistance || []).forEach((v, i) => {
    const n = num(v);
    if (n !== null) xml = setCell(xml, `D${5 + i}`, n, true);
  });
  return xml;
}

function fillByeolji2(xml: string, shared: string[], d: FillData): string {
  return replaceDates(xml, shared, d.date, 8);
}

// 전원품질측정기록표: 전압(L열)·전류(V열)를 별지1 측정값(measure_sets)으로 복사.
//  · A열에 'TR…KVA' 라벨이 있는 행이 각 변압기 블록의 시작(상 R/S/T = +0/+1/+2 행).
//  · 수배전반#k → k번째 TR 블록, 상 A/B/C 순서로 전압→L, 전류→V.
//  → "전원품질 전압/전류 = 별지1 값" 요구 반영(별지1에 입력하면 전원품질에 자동 반영).
function fillPowerQuality(xml: string, shared: string[], d: FillData): string {
  const trRows: number[] = [];
  // 공유문자열(t="s")·인라인문자열(도면→연차양식 생성기가 쓴 셀) 모두 인식
  for (const m of xml.matchAll(/<c r="A(\d+)"[^>]*?t="(?:s|inlineStr)"/g)) {
    const txt = cellText(xml, shared, `A${m[1]}`);
    if ((/KVA|KVＡ|TR/i.test(txt) || /^저압/.test(txt.trim())) && !trRows.includes(+m[1])) trRows.push(+m[1]);
  }
  trRows.sort((a, b) => a - b);
  // 라벨 없는 양식(예: 농수산물): 6·9·12… 행 중 전압 칸이 있는 행을 블록으로
  if (!trRows.length) for (let r = 6; r <= 15; r += 3) if (cellText(xml, shared, `L${r}`) || cellText(xml, shared, `AK${r}`)) trRows.push(r);
  if (d.auto_power && trRows.length) {
    // 블록당 용량 = 수전용량 ÷ 블록 수, 최대전력 = 그 15~35%, 역률 95~99%
    const cap = Number(String(d.capacity || '').replace(/[^\d.]/g, '')) || 0;
    const per = cap ? cap / trRows.length : 300;
    // 양식에 남아 있는 작년 값도 매번 새 값으로 바꾼다
    for (const r of trRows) {
      xml = setCell(xml, `E${r}`, Math.max(1, Math.round(per * (0.15 + Math.random() * 0.2))), true);
      xml = setCell(xml, `I${r}`, 95 + Math.floor(Math.random() * 5), true);
    }
  }
  (d.measure_sets || []).forEach((set, k) => {
    const base = trRows[k]; if (!base) return;
    const map: [string, any][] = [
      [`L${base}`, set.voltage_A], [`L${base + 1}`, set.voltage_B], [`L${base + 2}`, set.voltage_C],
      [`V${base}`, set.current_A], [`V${base + 1}`, set.current_B], [`V${base + 2}`, set.current_C],
    ];
    for (const [ref, v] of map) { const n = num(v); if (n !== null) xml = setCell(xml, ref, n, true); }
  });
  return xml;
}

// 인쇄/PDF 저장 시 잘림 방지: 시트를 "한 페이지에 맞춤"으로 설정.
//  · pageSetup fitToWidth="1" + fitToHeight="1" (가로·세로 모두 1페이지)
//  · sheetPr 안에 pageSetUpPr fitToPage="1" (맞춤 활성화) — 없으면 추가
// (인쇄영역을 실제 내용까지만 잡은 뒤 호출하므로 시트당 깔끔하게 한 장으로 나온다)
function fitSheetToWidth(xml: string): string {
  // pageSetup
  xml = xml.replace(/<(x:)?pageSetup\b([^>]*?)\s*\/>/, (_m, px = '', attrs) => {
    let a: string = attrs;
    a = /\bfitToWidth=/.test(a) ? a.replace(/fitToWidth="[^"]*"/, 'fitToWidth="1"') : a + ' fitToWidth="1"';
    a = /\bfitToHeight=/.test(a) ? a.replace(/fitToHeight="[^"]*"/, 'fitToHeight="1"') : a + ' fitToHeight="1"';
    return `<${px}pageSetup${a}/>`;
  });
  // pageSetUpPr fitToPage="1"
  if (/<(x:)?pageSetUpPr\b/.test(xml)) {
    xml = xml.replace(/<(x:)?pageSetUpPr\b([^>]*?)(\/?)>/, (_m, px = '', attrs, sl) =>
      `<${px}pageSetUpPr${/\bfitToPage=/.test(attrs) ? attrs.replace(/fitToPage="[^"]*"/, 'fitToPage="1"') : attrs + ' fitToPage="1"'}${sl}>`);
  } else if (/<(x:)?sheetPr\b[^>]*\/>/.test(xml)) {
    xml = xml.replace(/<(x:)?sheetPr\b([^>]*?)\s*\/>/, (_m, px = '', attrs) => `<${px}sheetPr${attrs}><${px}pageSetUpPr fitToPage="1"/></${px}sheetPr>`);
  } else if (/<(x:)?sheetPr\b[^>]*>/.test(xml)) {
    xml = xml.replace(/(<(x:)?sheetPr\b[^>]*>)/, (_m, open, px = '') => `${open}<${px}pageSetUpPr fitToPage="1"/>`);
  } else {
    xml = xml.replace(/(<(x:)?worksheet\b[^>]*>)/, (_m, open, px = '') => `${open}<${px}sheetPr><${px}pageSetUpPr fitToPage="1"/></${px}sheetPr>`);
  }
  return xml;
}

// 대형 블로트 시트 슬림화.
//  · 일부 양식(특히 별지2-절연)은 dimension A1:XFD265 에 빈 자기닫음 셀이 수백만 개 깔려
//    압축해제 시 수십 MB가 된다(예: 378만 셀, 75MB). 이를 그대로 처리하면 Vercel 함수가
//    폭주/타임아웃("An error..." 크래시)한다.
//  · 양식 본문은 100열 이내이므로, 값 없는 자기닫음 셀 중 열 100 초과를 제거하고 dimension을 줄인다.
//    (값 셀<v>/<is>/<f> 및 100열 이내 서식 셀은 모두 보존 → 양식 레이아웃 유지)
function deBloatSheet(xml: string): string {
  if (xml.length < 1_000_000) return xml;            // 정상 시트(<1MB)는 건드리지 않음
  xml = xml.replace(/<(?:x:)?c r="([A-Z]+)\d+"[^>]*?\/>/g, (m, col) => colToNum(col) > 100 ? '' : m);
  xml = xml.replace(/(<(?:x:)?dimension ref="[A-Z]+\d+:)[A-Z]+(\d+")/, '$1CV$2');
  return xml;
}

// 드로잉에서 임베드 이미지(<xdr:pic>)를 포함한 앵커를 제거 → 기본 사진 공란화.
// 도형(<xdr:sp>: 격자/타원 등)은 보존한다. (앵커는 중첩되지 않으므로 lazy 매칭 안전)
export function removeDrawingPics(dx: string): string {
  // 사진(<xdr:pic ...>) 또는 이미지 채우기(<a:blip>)를 가진 앵커를 제거.
  // 주의: 양식에 따라 <xdr:pic> 에 속성이 붙어 있어(<xdr:pic macro="">) 정확 문자열 매칭은 누락된다.
  // 종별 타원 등 이미지 없는 도형 앵커는 보존된다.
  return dx.replace(/<xdr:(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[\s\S]*?<\/xdr:\1>/g,
    (block, _t) => (/<xdr:pic[\s>]/.test(block) || /<a:blip\b/.test(block)) ? '' : block);
}

// 점검종별 타원(prst="ellipse") 앵커의 from/to 열·열오프셋을 지정 좌표로 교체 → 타원을 가로 이동.
function moveTitleEllipse(dx: string, from: { col: number; colOff: number }, to: { col: number; colOff: number }): string {
  return dx.replace(/<xdr:(twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/xdr:\1>/g, (block) => {
    if (!/prst="ellipse"/.test(block)) return block;
    let b = block.replace(/(<xdr:from>\s*<xdr:col>)\d+(<\/xdr:col>\s*<xdr:colOff>)\d+(<\/xdr:colOff>)/, `$1${from.col}$2${from.colOff}$3`);
    b = b.replace(/(<xdr:to>\s*<xdr:col>)\d+(<\/xdr:col>\s*<xdr:colOff>)\d+(<\/xdr:colOff>)/, `$1${to.col}$2${to.colOff}$3`);
    return b;
  });
}

// 시트에 연결된 드로잉 파트 경로
export async function sheetDrawingPath(zip: JSZip, sheetPath: string): Promise<string | null> {
  const sx = await zip.file(sheetPath)?.async('string'); if (!sx) return null;
  const dm = sx.match(/<drawing r:id="([^"]+)"/); if (!dm) return null;
  const relsPath = sheetPath.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels');
  const dr = await zip.file(relsPath)?.async('string'); if (!dr) return null;
  const tm = dr.match(new RegExp(`Id="${dm[1]}"[^>]*Target="([^"]+)"`)) || dr.match(new RegExp(`Target="([^"]+)"[^>]*Id="${dm[1]}"`));
  return tm ? 'xl/' + tm[1].replace(/^\.\.\//, '').replace(/^\/?xl\//, '') : null;
}

// ── 미디어 정리(GC) ──
// 사진 앵커 제거 후, 어떤 드로잉에서도 더 이상 참조되지 않는 이미지 관계·파일을 삭제한다.
// → 사진이 화면에서 사라질 뿐 아니라 파일 안에서도 완전히 제거되어 용량이 줄어든다.
//   (다른 별지의 실제 사용 중인 이미지는 참조가 남아 있으므로 보존된다.)
export async function gcMedia(zip: JSZip) {
  const usedMedia = new Set<string>();
  const drawingRelsPaths = Object.keys(zip.files).filter((n) => /^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/.test(n));
  for (const relsP of drawingRelsPaths) {
    const drawXmlP = relsP.replace(/_rels\/(drawing\d+)\.xml\.rels$/, '$1.xml');
    const drawXml = await zip.file(drawXmlP)?.async('string');
    const relsXml = await zip.file(relsP)?.async('string');
    if (!relsXml) continue;
    const usedRids = new Set([...(drawXml || '').matchAll(/r:embed="([^"]+)"/g)].map((m) => m[1]));
    let newRels = relsXml;
    for (const rm of relsXml.matchAll(/<Relationship\b[^>]*\/>/g)) {
      const tag = rm[0];
      if (!/Type="[^"]*\/image"/.test(tag)) continue;
      const rid = (tag.match(/Id="([^"]+)"/) || [])[1];
      const tgt = (tag.match(/Target="([^"]+)"/) || [])[1];
      const mediaPath = 'xl/' + (tgt || '').replace(/^\.\.\//, '').replace(/^\//, '');
      if (rid && usedRids.has(rid)) usedMedia.add(mediaPath);
      else newRels = newRels.replace(tag, ''); // 미참조 이미지 관계 제거
    }
    if (newRels !== relsXml) zip.file(relsP, newRels);
  }
  for (const name of Object.keys(zip.files)) {
    if (/^xl\/media\/./.test(name) && !usedMedia.has(name)) zip.remove(name);
  }
}

// ── 이미 생성된 점검표에 별지7 열화상(온도·판정·사진)만 나중에 반영 ──
// 현장에서는 사진 없이 생성 → 노트북에 사진 옮긴 뒤 점검 이력에서 추가하는 흐름용.
// 기존 별지7 사진은 교체되고, 다른 시트는 건드리지 않는다.
export async function applyByeolji7(xlsxBuf: ArrayBuffer | Buffer, panels: NonNullable<FillData['b7_panels']>, mode: 'high' | 'low' = 'high', labels?: string[] | null): Promise<{ buffer: Buffer; sheets: number; applied: number }> {
  const zip = await JSZip.loadAsync(xlsxBuf);
  // 고압: 수배전반마다 별지7 시트 1장 → 모자라면 복사해서 맞춤
  if (mode === 'high') await ensureB7Sheets(zip, lastPanelCount(panels));
  const wbx = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const ssRaw = (await zip.file('xl/sharedStrings.xml')?.async('string')) || '';
  const shared = ssRaw ? parseShared(ssRaw) : [];

  const b7Sheets: string[] = [];
  for (const m of wbx.matchAll(/<sheet\b[^>]*\/>/g)) {
    const name = (m[0].match(/name="([^"]+)"/) || [])[1] || '';
    const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
    if (!name.includes('별지7') || !rid) continue;
    const tm = rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`)) || rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`));
    if (tm) b7Sheets.push('xl/' + tm[1].replace(/^\//, '').replace(/^xl\//, ''));
  }
  if (!b7Sheets.length) throw new Error('이 점검표에는 별지7(적외선 열화상) 시트가 없습니다');

  // ① 기입 계획 → ② 대상 시트의 이전 사진 제거 → ③ 미참조 이미지 정리 → ④ 온도 기입 + 새 사진 삽입
  //   (순서 중요: 옛 이미지 관계가 남아 새 사진과 충돌하지 않게)
  const plans = await planB7(zip, b7Sheets, shared, panels, mode, labels);
  const targets = plans.filter(planHasData);
  for (const p of targets) {
    const dp = await sheetDrawingPath(zip, p.path);
    if (dp && zip.file(dp)) zip.file(dp, removeDrawingPics(await zip.file(dp)!.async('string')));
  }
  await gcMedia(zip);
  await executeB7Plan(zip, plans, mode === 'high' || !!labels?.length);
  return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), sheets: b7Sheets.length, applied: targets.length };
}

// ── 워크북 구조 도우미 ──
export interface SheetRef { name: string; rid: string; path: string }
export async function listSheets(zip: JSZip): Promise<SheetRef[]> {
  const wbx = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const rid2t = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*\/>/g)) {
    const id = (m[0].match(/Id="([^"]+)"/) || [])[1]; const t = (m[0].match(/Target="([^"]+)"/) || [])[1];
    if (id && t) rid2t.set(id, t);
  }
  return [...wbx.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => {
    const name = (m[0].match(/name="([^"]+)"/) || [])[1];
    const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
    const t = rid2t.get(rid) || '';
    return { name, rid, path: 'xl/' + t.replace(/^\//, '').replace(/^xl\//, '') };
  });
}

// 시트 복제(별지7 3번째 변압기용). 드로잉은 사진을 뺀 사본(종별 타원 등 도형 유지)
export async function cloneSheetAfter(zip: JSZip, src: SheetRef, newName: string) {
  const files = Object.keys(zip.files);
  const nextIdx = (re: RegExp) => Math.max(0, ...files.map((f) => +(f.match(re)?.[1] || 0))) + 1;
  const sIdx = nextIdx(/^xl\/worksheets\/sheet(\d+)\.xml$/);
  const newPath = `xl/worksheets/sheet${sIdx}.xml`;
  let sx = await zip.file(src.path)!.async('string');
  sx = sx.replace(/\stabSelected="1"/, '');
  zip.file(newPath, sx);
  let ct = await zip.file('[Content_Types].xml')!.async('string');
  ct = ct.replace('</Types>', `<Override PartName="/${newPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);

  const srcRelsPath = src.path.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels');
  const srcRels = await zip.file(srcRelsPath)?.async('string');
  const srcDrawing = await sheetDrawingPath(zip, src.path);
  if (srcRels) {
    let nr = srcRels;
    if (srcDrawing) {
      const dIdx = nextIdx(/^xl\/drawings\/drawing(\d+)\.xml$/);
      const newDrawing = `xl/drawings/drawing${dIdx}.xml`;
      zip.file(newDrawing, removeDrawingPics(await zip.file(srcDrawing)!.async('string')));
      const sdr = srcDrawing.replace(/drawings\/(drawing\d+)\.xml$/, 'drawings/_rels/$1.xml.rels');
      const dr = await zip.file(sdr)?.async('string');
      if (dr) zip.file(`xl/drawings/_rels/drawing${dIdx}.xml.rels`, dr);   // 미사용 이미지 관계는 gcMedia가 정리
      nr = nr.replace(srcDrawing.replace(/^xl\/drawings\//, ''), `drawing${dIdx}.xml`);
      ct = ct.replace('</Types>', `<Override PartName="/${newDrawing}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`);
    }
    zip.file(`xl/worksheets/_rels/sheet${sIdx}.xml.rels`, nr);
  }
  zip.file('[Content_Types].xml', ct);

  let rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const ids = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => +m[1]);
  const newRid = `rId${Math.max(0, ...ids) + 1}`;
  const srcTag = rels.match(new RegExp(`<Relationship\\b[^>]*Id="${src.rid}"[^>]*/>`))![0];
  const srcTarget = (srcTag.match(/Target="([^"]+)"/) || [])[1];
  const newTarget = srcTarget.replace(/sheet\d+\.xml$/, `sheet${sIdx}.xml`);
  rels = rels.replace('</Relationships>', `<Relationship Id="${newRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${newTarget}"/></Relationships>`);
  zip.file('xl/_rels/workbook.xml.rels', rels);

  let wbx = await zip.file('xl/workbook.xml')!.async('string');
  const sheetIds = [...wbx.matchAll(/sheetId="(\d+)"/g)].map((m) => +m[1]);
  const srcSheetTag = wbx.match(new RegExp(`<sheet\\b[^>]*r:id="${src.rid}"[^>]*/>`))![0];
  wbx = wbx.replace(srcSheetTag, `${srcSheetTag}<sheet name="${xmlEsc(newName)}" sheetId="${Math.max(0, ...sheetIds) + 1}" r:id="${newRid}"/>`);
  zip.file('xl/workbook.xml', wbx);
}


// 사진이 있는 마지막 수배전반 번호 (= 필요한 별지7 시트 수)
const lastPanelCount = (panels: any[]) => { let n = 0; panels.forEach((p, i) => { if (p) n = i + 1; }); return n; };

export async function removeSheet(zip: JSZip, s: SheetRef) {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const drawing = await sheetDrawingPath(zip, s.path);
  let wbx = await zip.file('xl/workbook.xml')!.async('string');
  wbx = wbx.replace(new RegExp(`<sheet\\b[^>]*r:id="${esc(s.rid)}"[^>]*/>`), '');
  // activeTab이 범위를 벗어나지 않게
  wbx = wbx.replace(/\sactiveTab="\d+"/, ' activeTab="0"');
  zip.file('xl/workbook.xml', wbx);
  let rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  rels = rels.replace(new RegExp(`<Relationship\\b[^>]*Id="${esc(s.rid)}"[^>]*/>`), '');
  zip.file('xl/_rels/workbook.xml.rels', rels);
  let ct = await zip.file('[Content_Types].xml')!.async('string');
  ct = ct.replace(new RegExp(`<Override\\b[^>]*PartName="/${esc(s.path)}"[^>]*/>`), '');
  zip.remove(s.path);
  zip.remove(s.path.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels'));
  if (drawing) {
    ct = ct.replace(new RegExp(`<Override\\b[^>]*PartName="/${esc(drawing)}"[^>]*/>`), '');
    zip.remove(drawing);
    zip.remove(drawing.replace(/drawings\/(drawing\d+)\.xml$/, 'drawings/_rels/$1.xml.rels'));
  }
  zip.file('[Content_Types].xml', ct);
}

// 별지7 페이지(시트 × 시트 안 페이지)가 수배전반 수보다 적으면 마지막 별지7을 복사해 맞춘다 (사진 없는 사본)
//  · KINTEX 고압처럼 한 시트에 3페이지면 복사하지 않는다
//  · 예전에 복사해 둔 시트('… 2', '… 3')가 이제 필요 없으면 지운다
export async function ensureB7Sheets(zip: JSZip, count: number): Promise<number> {
  const ssRaw = (await zip.file('xl/sharedStrings.xml')?.async('string')) || '';
  const shared = ssRaw ? parseShared(ssRaw) : [];
  const b7 = async () => (await listSheets(zip)).filter((s) => s.name.includes('별지7'));
  const pagesOf = async (s: SheetRef) => detectB7Pages((await zip.file(s.path)?.async('string')) || '', shared).length;
  let sheets = await b7();
  if (!sheets.length || count <= 0) return 0;
  const stem = sheets[0].name.replace(/\s*\d*\s*$/, '').trim().slice(0, 27);
  // 복사본 정리: 원본 시트들만으로 페이지가 충분하면 '<원래이름> 2~9' 사본 삭제
  const clones = sheets.filter((s, i) => i > 0 && new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s[2-9]$`).test(s.name));
  const originals = sheets.filter((s) => !clones.includes(s));
  let origPages = 0; for (const s of originals) origPages += await pagesOf(s);
  if (clones.length && origPages >= count) { for (const c of clones) await removeSheet(zip, c); sheets = await b7(); }
  let pages = 0; for (const s of sheets) pages += await pagesOf(s);
  let added = 0;
  const names = new Set((await listSheets(zip)).map((s) => s.name));
  let i = sheets.length + 1;
  while (pages < count) {
    let nm = `${stem} ${i}`; while (names.has(nm)) nm = `${stem} ${++i}`;
    const last = (await b7()).pop()!;
    await cloneSheetAfter(zip, last, nm);
    names.add(nm); added++; i++;
    pages += await pagesOf(last);
  }
  return added;
}

// ── 메인 ──
export async function buildInspectionXlsx(templateBuf: ArrayBuffer | Buffer, d: FillData): Promise<Buffer> {
  const zip = await JSZip.loadAsync(templateBuf);
  // 고압 열화상: 수배전반 수만큼 별지7 시트 확보 (양식에 별지7이 모자라면 복사)
  if (d.b7_panels?.length && (d.b7_mode || (d.is_high_voltage ? 'high' : 'low')) === 'high') await ensureB7Sheets(zip, lastPanelCount(d.b7_panels));

  // workbook.xml: 시트명 → rId
  const wbx = await zip.file('xl/workbook.xml')!.async('string');
  const nameToRid = new Map<string, string>();
  for (const m of wbx.matchAll(/<sheet[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g)) nameToRid.set(m[1], m[2]);
  // rels: rId → target (속성 순서 무관)
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const ridToTarget = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*\/>/g)) {
    const tag = m[0];
    const id = (tag.match(/Id="([^"]+)"/) || [])[1];
    const tg = (tag.match(/Target="([^"]+)"/) || [])[1];
    if (id && tg) ridToTarget.set(id, tg);
  }

  const ssFile = zip.file('xl/sharedStrings.xml');
  const ssRaw = ssFile ? await ssFile.async('string') : '';
  const shared = ssRaw ? parseShared(ssRaw) : [];

  const names = d.replace_names || [];
  const repl = d.inspector_name || '';

  // 분기점검은 접지저항·절연저항 측정 제외 → 별지2 시트(접지저항+절연저항)를 출력에서 완전히 삭제.
  // (반기점검은 같은 양식을 폴백으로 쓰므로 별지2 시트를 모두 유지한다)
  const removeB2 = d.inspection_type === '분기';
  const tplGroup = d.template_group || '분기';
  // 연차 양식으로 분기·반기를 만들 때: 연차에만 있는 시트는 빼고 출력
  const removeAnnualOnly = tplGroup === '연차' && (d.inspection_type === '분기' || d.inspection_type === '반기');
  const isAnnualOnlySheet = (n: string) => n.includes('전원품질') || n.includes('변압기점검') || n.includes('고압전기설비');
  const toRemove: Array<{ rid: string; target: string }> = [];
  // 드로잉 후처리 대상: 별지7(사진 제거 + 반기 타원이동), 별지2-절연(반기 타원이동)
  const drawingTargets: Array<{ path: string; kind: 'b7' | 'b2' }> = [];
  const b7Sheets: string[] = [];   // 별지7 시트 경로(워크북 순서) → 수배전반 #1, #2 ... 순으로 대응

  for (const [name, rid] of nameToRid) {
    const target = ridToTarget.get(rid); if (!target) continue;
    const path = 'xl/' + target.replace(/^\//, '').replace(/^xl\//, '');
    const f = zip.file(path); if (!f) continue;
    let xml = await f.async('string');

    const isB14 = name.includes('별지14');
    const isB1 = name.includes('별지1') && !isB14;
    const isB7 = name.includes('별지7');
    const isB2 = name.includes('별지2');
    const isGround = isB2 && name.includes('접지');

    if (isB7) drawingTargets.push({ path, kind: 'b7' });
    else if (isB2 && !removeB2 && name.includes('절연')) drawingTargets.push({ path, kind: 'b2' });

    if ((isB2 && removeB2) || (removeAnnualOnly && isAnnualOnlySheet(name))) {
      // 분기: 별지2(접지저항/절연저항) 삭제 / 연차 양식으로 분기·반기 생성: 연차 전용 시트 삭제
      toRemove.push({ rid, target });
      continue;
    }

    // 대형 블로트 시트(별지2-절연 A1:XFD265 등, 수백만 빈셀·수십MB) 슬림화 → 처리 폭주/타임아웃 방지
    xml = deBloatSheet(xml);

    if (isB1) xml = fillByeolji1(xml, d);
    else if (isB14) xml = fillByeolji14(xml, shared, d);
    else if (isB7) { xml = fillByeolji7(xml, shared, d); b7Sheets.push(path); }
    else if (isGround) xml = fillByeolji2Ground(xml, shared, d);
    else if (isB2) xml = fillByeolji2(xml, shared, d);
    else {
      // 별지 매핑이 없는 시트(전원품질·변압기·고압 등): 날짜를 점검일자로 동기화 + 이름 치환
      //  → 시트별 날짜 불일치(이 시트들만 양식 원본 날짜로 남던 문제) 해결
      xml = replaceDates(xml, shared, d.date, 10);            // 텍스트형 날짜
      xml = fillHeaderDateNumbers(xml, shared, d.date);       // 숫자형 날짜(년/월/일 라벨 옆)
      if (name.includes('전원품질')) xml = fillPowerQuality(xml, shared, d);  // 전압/전류 = 별지1 값
      xml = replaceNamesInXml(xml, names, repl);
      zip.file(path, xml);
      continue;
    }

    // 채운 시트의 inline 문자열에 대해서도 이름 치환 적용
    xml = replaceNamesInXml(xml, names, repl);
    zip.file(path, xml);
  }

  // 시트 실제 삭제 (workbook.xml / rels / 시트파일 / Content_Types / calcChain)
  if (toRemove.length) {
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let curWbx = wbx;
    let curRels = rels;
    let ct = (zip.file('[Content_Types].xml')) ? await zip.file('[Content_Types].xml')!.async('string') : '';

    for (const { rid, target } of toRemove) {
      curWbx = curWbx.replace(new RegExp(`<sheet\\b[^>]*r:id="${esc(rid)}"[^>]*/>`), '');
      curRels = curRels.replace(new RegExp(`<Relationship\\b[^>]*Id="${esc(rid)}"[^>]*/>`), '');
      const gp = 'xl/' + target.replace(/^\//, '').replace(/^xl\//, '');
      zip.remove(gp);
      if (ct) ct = ct.replace(new RegExp(`<Override\\b[^>]*PartName="/${esc(gp)}"[^>]*/>`), '');
    }

    // 시트 인덱스가 바뀌면 calcChain 참조가 깨질 수 있으므로 제거(엑셀이 자동 재생성)
    if (zip.file('xl/calcChain.xml')) {
      zip.remove('xl/calcChain.xml');
      if (ct) ct = ct.replace(/<Override\b[^>]*PartName="\/xl\/calcChain\.xml"[^>]*\/>/, '');
      curRels = curRels.replace(/<Relationship\b[^>]*Target="calcChain\.xml"[^>]*\/>/, '');
    }

    zip.file('xl/workbook.xml', curWbx);
    zip.file('xl/_rels/workbook.xml.rels', curRels);
    if (ct) zip.file('[Content_Types].xml', ct);
  }

  // ── 드로잉 후처리 ──
  //  · 별지7: 양식에 박혀 있던 기본 열화상 사진(임베드 이미지)을 제거 → 사진 미첨부 시 공란 생성
  //  · 반기: 점검종별 동그라미(타원 도형)가 양식상 '분기' 위에 그려져 있어, '반기' 위로 이동
  //    (분기·반기·연차 균등 간격, 별지7/별지2-절연 각각 측정한 좌표로 보정)
  //  · 양식 종별과 점검 종별이 다르면 동그라미를 점검 종별 위치로 이동 (예: 분기 양식→반기, 연차 양식→분기/반기)
  const ELLIPSE_POS: Record<string, Record<'b7' | 'b2', [{ col: number; colOff: number }, { col: number; colOff: number }] | null>> = {
    '분기': { b7: [{ col: 24, colOff: 38100 }, { col: 27, colOff: 76200 }], b2: [{ col: 6, colOff: 504825 }, { col: 6, colOff: 1000125 }] },
    '반기': { b7: [{ col: 27, colOff: 133350 }, { col: 31, colOff: 19050 }], b2: [{ col: 6, colOff: 926306 }, { col: 7, colOff: 450056 }] },
    '연차': { b7: [{ col: 31, colOff: 66675 }, { col: 34, colOff: 104775 }], b2: [{ col: 7, colOff: 457200 }, { col: 8, colOff: 266700 }] },
  };
  const moveTo = d.inspection_type !== tplGroup ? ELLIPSE_POS[d.inspection_type] : undefined;
  for (const { path, kind } of drawingTargets) {
    const sx = await zip.file(path)?.async('string'); if (!sx) continue;
    const dm = sx.match(/<drawing r:id="([^"]+)"/); if (!dm) continue;
    const relsPath = path.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels');
    const dr = await zip.file(relsPath)?.async('string'); if (!dr) continue;
    const tm = dr.match(new RegExp(`Id="${dm[1]}"[^>]*Target="([^"]+)"`)) || dr.match(new RegExp(`Target="([^"]+)"[^>]*Id="${dm[1]}"`));
    if (!tm) continue;
    const dp = 'xl/' + tm[1].replace(/^\.\.\//, '').replace(/^\//, '');
    const df = zip.file(dp); if (!df) continue;
    let dx = await df.async('string');
    const before = dx;
    if (kind === 'b7') dx = removeDrawingPics(dx);
    const pos = moveTo?.[kind];
    if (pos) dx = moveTitleEllipse(dx, pos[0], pos[1]);
    if (dx !== before) zip.file(dp, dx);
  }

  // 별지7 사진 앵커 제거 후 미참조 이미지 정리
  await gcMedia(zip);

  // ── 별지7 열화상 온도·사진 기입 (미디어 GC 이후라 새 이미지가 정리 대상이 되지 않음) ──
  if (d.b7_panels?.length) {
    const plans = await planB7(zip, b7Sheets, shared, d.b7_panels, d.b7_mode || (d.is_high_voltage ? 'high' : 'low'), d.b7_labels);
    await executeB7Plan(zip, plans, true);
  }

  // ── 점검자 서명 삽입 ──
  // 별지1 우측하단 서명박스(하단부 행)·별지14 점검자칸(상단 행)에 들어가는 서명 이미지(미디어)를
  // 등록된 점검자 서명으로 교체한다. 앵커(셀 범위)는 그대로라 박스 크기에 맞게 들어간다.
  if (d.signature_b64) {
    const sigBytes = Buffer.from(d.signature_b64.replace(/^data:image\/[a-zA-Z+]+;base64,/, ''), 'base64');
    const sigMedia = new Set<string>();
    for (const [name, rid] of nameToRid) {
      const isB14 = name.includes('별지14');
      const isB1 = name.includes('별지1') && !isB14;
      if (!isB1 && !isB14) continue;
      const target = ridToTarget.get(rid); if (!target) continue;
      const sheetPath = 'xl/' + target.replace(/^\//, '').replace(/^xl\//, '');
      const sx = await zip.file(sheetPath)?.async('string'); if (!sx) continue;
      const dm = sx.match(/<drawing r:id="([^"]+)"/); if (!dm) continue;
      const relsPath = sheetPath.replace(/(worksheets)\/(sheet\d+)\.xml$/, '$1/_rels/$2.xml.rels');
      const dr = await zip.file(relsPath)?.async('string'); if (!dr) continue;
      const tm = dr.match(new RegExp(`Id="${dm[1]}"[^>]*Target="([^"]+)"`)); if (!tm) continue;
      const dp = 'xl/' + tm[1].replace(/^\.\.\//, '').replace(/^\//, '');
      const dx = await zip.file(dp)?.async('string'); if (!dx) continue;
      const drelsP = dp.replace(/drawings\/(drawing\d+)\.xml$/, 'drawings/_rels/$1.xml.rels');
      const drels = (await zip.file(drelsP)?.async('string')) || '';
      const rid2media: Record<string, string> = {};
      for (const rm of drels.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)) rid2media[rm[1]] = rm[2];
      for (const a of dx.matchAll(/<xdr:(twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/xdr:\1>/g)) {
        const blk = a[0];
        const embed = (blk.match(/r:embed="([^"]+)"/) || [])[1]; if (!embed) continue;
        const fr = blk.match(/<xdr:from>\s*<xdr:col>\d+<\/xdr:col>\s*<xdr:colOff>\d+<\/xdr:colOff>\s*<xdr:row>(\d+)<\/xdr:row>/);
        if (!fr) continue;
        const frow = +fr[1];
        // 별지1: 하단 서명박스(행 50 이상), 별지14: 점검자칸(행 8 이하)
        if (isB1 ? frow >= 50 : frow <= 8) {
          const tgt = rid2media[embed];
          if (tgt) sigMedia.add('xl/' + tgt.replace(/^\.\.\//, '').replace(/^\//, ''));
        }
      }
    }
    for (const m of sigMedia) if (zip.file(m)) zip.file(m, sigBytes);
  }

  // sharedStrings.xml 전체에 이름 치환 (V60 확인자 서명, 별지14 소속/성명 결합 셀 등 공유문자열 처리)
  if (ssRaw && repl && names.length) {
    const newSs = replaceNamesInXml(ssRaw, names, repl);
    if (newSs !== ssRaw) zip.file('xl/sharedStrings.xml', newSs);
  }

  // 인쇄영역 + 페이지맞춤: 시트별로 "실제 내용까지만" 인쇄영역을 잡고 한 페이지에 맞춤.
  //  → 표 밖 먼 행의 사진/빈 행이 제외되어, 빈 페이지·떠다니는 사진 없이 시트당 한 장으로 출력.
  //  ⚠ 어떤 양식에서도 생성이 깨지지 않도록 전체를 try/catch로 보호한다.
  try {
    const wbXml = (await zip.file('xl/workbook.xml')?.async('string')) || '';
    const PFX = /<x:sheets[ >]/.test(wbXml) ? 'x:' : '';
    // 워크북의 시트 순서(이름·rId·0기반 index)
    const sheets = [...wbXml.matchAll(/<(?:x:)?sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"[^>]*\/>/g)]
      .map((m, i) => ({ name: m[1], rid: m[2], idx: i }));
    const relsXml = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) || '';
    const rid2file: Record<string, string> = {};
    for (const m of relsXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]*worksheets\/sheet\d+\.xml)"/g))
      rid2file[m[1]] = 'xl/' + m[2].replace(/^\.\//, '').replace(/^\//, '');

    const defs: string[] = [];
    for (const s of sheets) {
      const f = rid2file[s.rid];
      if (!f || !zip.file(f)) continue;
      const sx = await zip.file(f)!.async('string');
      // 값이 있는 셀(여는태그 직후 <v>/<is>/<f>)에서 마지막 행·열 산출.
      // ⚠ 빈 셀/빈 행을 [\s\S]*?로 스캔하면 자기닫음 셀이 많은 대형 양식에서 O(n²) 폭주
      //    → Vercel 함수 타임아웃("An error..." 크래시). 값셀을 직접 매칭해 선형으로 처리.
      let lastRow = 0, valCol = 0;
      for (const cm of sx.matchAll(/<(?:x:)?c r="([A-Z]+)(\d+)"[^>]*?>\s*<(?:x:)?(?:v|is|f)\b/g)) {
        valCol = Math.max(valCol, colToNum(cm[1]));
        lastRow = Math.max(lastRow, +cm[2]);
      }
      // 인쇄 폭: dimension의 최대 열(블로트면 값열로 대체)
      const dm = sx.match(/<(?:x:)?dimension ref="[A-Z]+\d+:([A-Z]+)\d+"/);
      let col = dm ? colToNum(dm[1]) : 0;
      if (col > 70 || col === 0) col = valCol;
      if (col === 0) col = valCol || 1;
      lastRow = lastRow || 1;
      const nm = s.name.replace(/'/g, "''");
      defs.push(`<${PFX}definedName name="_xlnm.Print_Area" localSheetId="${s.idx}">'${nm}'!$A$1:$${numToCol(col)}$${lastRow}</${PFX}definedName>`);
      // 페이지 맞춤(한 장)
      const nx = fitSheetToWidth(sx);
      if (nx !== sx) zip.file(f, nx);
    }

    // definedNames 삽입 — 스키마 순서(sheets→externalReferences→definedNames→calcPr) 준수.
    // 함수 치환으로 $ 백레퍼런스 오류 회피.
    if (defs.length && wbXml) {
      const block = `<${PFX}definedNames>${defs.join('')}</${PFX}definedNames>`;
      let nwb: string;
      if (/<(?:x:)?definedNames>/.test(wbXml)) {
        nwb = wbXml.replace(/<\/(?:x:)?definedNames>/, (m) => defs.join('') + m);
      } else if (/<(?:x:)?calcPr\b/.test(wbXml)) {
        nwb = wbXml.replace(/<(?:x:)?calcPr\b/, (m) => block + m);
      } else if (/<\/(?:x:)?externalReferences>/.test(wbXml)) {
        nwb = wbXml.replace(/<\/(?:x:)?externalReferences>/, (m) => m + block);
      } else {
        nwb = wbXml.replace(/<\/(?:x:)?sheets>/, (m) => m + block);
      }
      zip.file('xl/workbook.xml', nwb);
    }
  } catch { /* 인쇄영역/페이지맞춤 실패해도 생성은 정상 진행 */ }

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
