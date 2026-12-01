// ============================================================
// lib/excel/power.ts
// 연차점검 전원품질측정기록표의 최대전력(E열)·역률(I열) 기입
//  · 변압기(수전 계통) 블록의 첫 행 = A열에 'TR…KVA' 또는 '저압 …KW' 라벨이 있는 행 (위에서부터 1번, 2번 …)
//  · 값은 한전ON/파워플래너에서 고객번호별로 확인한 최대수요전력(kW)과 지상역률(%)
// ============================================================
import JSZip from 'jszip';
import { setCell, parseShared } from './xmlFill';

export interface PowerValue { max_kw?: number | string | null; pf?: number | string | null }

function cellText(xml: string, ref: string, shared: string[]): string {
  const m = xml.match(new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`));
  if (!m) return '';
  const inner = m[2] || '';
  const v = inner.match(/<v>([\s\S]*?)<\/v>/);
  const t = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
  return ((/t="s"/.test(m[1]) && v) ? (shared[+v[1]] || '') : t ? t[1] : v ? v[1] : '').trim();
}

const num = (v: unknown) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
};

// 전원품질 시트의 변압기 블록 라벨 목록 (화면 표시용)
export async function readPowerBlocks(buf: ArrayBuffer | Buffer): Promise<string[]> {
  const { blocks } = await locate(await JSZip.loadAsync(buf));
  return blocks.map((b) => b.label);
}

async function locate(zip: JSZip) {
  const wbx = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const ssRaw = (await zip.file('xl/sharedStrings.xml')?.async('string')) || '';
  const shared = ssRaw ? parseShared(ssRaw) : [];
  for (const m of wbx.matchAll(/<sheet\b[^>]*\/>/g)) {
    const name = (m[0].match(/name="([^"]+)"/) || [])[1] || '';
    const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
    if (!name.includes('전원품질') || !rid) continue;
    const tm = rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`)) || rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`));
    if (!tm) continue;
    const path = 'xl/' + tm[1].replace(/^\//, '').replace(/^xl\//, '');
    const xml = await zip.file(path)!.async('string');
    const blocks: { row: number; label: string }[] = [];
    for (const c of xml.matchAll(/<c r="A(\d+)"/g)) {
      const r = +c[1];
      if (r < 6 || r > 17) continue;
      const s = cellText(xml, `A${r}`, shared);
      if (/KVA|KVＡ|TR|^저압|KW/i.test(s)) blocks.push({ row: r, label: s });
    }
    // 라벨 없는 양식(예: 농수산물): 6·9·12·15행 중 전압(L)이나 결과(AK) 칸에 값이 있는 행만 블록
    const unlabeled = !blocks.length;
    const empties: number[] = [];
    if (unlabeled) for (let r = 6; r <= 15; r += 3) {
      if (cellText(xml, `L${r}`, shared) || cellText(xml, `AK${r}`, shared)) blocks.push({ row: r, label: `#${blocks.length + 1}` });
      else empties.push(r);
    }
    blocks.sort((a, b) => a.row - b.row);
    return { path, xml, blocks, empties };
  }
  return { path: '', xml: '', blocks: [] as { row: number; label: string }[], empties: [] as number[] };
}

export async function applyPower(buf: ArrayBuffer | Buffer, values: PowerValue[]): Promise<{ buffer: Buffer; filled: number; blocks: string[] }> {
  const zip = await JSZip.loadAsync(buf);
  const { path, blocks, empties, xml: xml0 } = await locate(zip);
  let xml = xml0;
  if (!path) throw new Error('이 점검표에는 전원품질측정기록표가 없습니다');
  // 쓰지 않는 블록 행에 잘못 들어간 최대전력·역률은 지움
  for (const r of empties) for (const c of ['E', 'I']) xml = xml.replace(new RegExp(`<c r="${c}${r}"([^>]*?)(?:/>|>[\\s\\S]*?</c>)`), (_m, attrs) => `<c r="${c}${r}"${(attrs.match(/\ss="\d+"/) || [''])[0]}/>`);
  let filled = 0;
  values.forEach((v, i) => {
    const b = blocks[i]; if (!b || !v) return;
    const kw = num(v.max_kw), pf = num(v.pf);
    if (kw !== null) { xml = setCell(xml, `E${b.row}`, kw, true); filled++; }
    if (pf !== null) xml = setCell(xml, `I${b.row}`, pf, true);
  });
  zip.file(path, xml);
  return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), filled, blocks: blocks.map((b) => b.label) };
}

// ── 현장에 저장해 둔 한전ON 값(고객번호별) → 점검표 변압기 블록 순서로 맞추기 ──
//  stations.custom_values.power = { entries: [{ kepco_no, contract_kw, max_kw, pf, month }], updated_at }
//  · 블록 라벨에 'TR 750KVA'처럼 용량이 있으면 용량 순서끼리 짝지음 (계약전력이 클수록 큰 변압기)
//  · 용량이 없거나 개수가 다르면 저장된 순서대로
export interface PowerEntry { kepco_no?: string; contract_kw?: number | null; max_kw: number | null; pf: number | null; month?: number | null }
export function matchPowerToBlocks(labels: string[], entries: PowerEntry[]): (PowerValue & { kepco_no?: string; month?: number | null })[] {
  const out: (PowerValue & { kepco_no?: string; month?: number | null })[] = labels.map(() => ({ max_kw: null, pf: null }));
  const put = (i: number, e: PowerEntry) => { out[i] = { max_kw: e.max_kw, pf: e.pf, kepco_no: e.kepco_no, month: e.month ?? null }; };
  const kva = labels.map((l) => { const m = l.replace(/,/g, '').match(/(\d{2,5})\s*K\s*V\s*A/i); return m ? +m[1] : null; });
  if (labels.length && entries.length === labels.length && kva.every((k) => k !== null) && entries.every((e) => e.contract_kw)) {
    const bi = labels.map((_, i) => i).sort((a, b) => (kva[a]! - kva[b]!) || a - b);
    const ei = entries.map((_, i) => i).sort((a, b) => (entries[a].contract_kw! - entries[b].contract_kw!) || a - b);
    bi.forEach((b, k) => put(b, entries[ei[k]]));
    return out;
  }
  entries.forEach((e, i) => { if (i < labels.length) put(i, e); });
  return out;
}

// 점검 월 청구서 값을 쓰고, 아직 안 나왔으면 바로 전 달 청구서 값(예: 11월 점검에 10월분)까지 허용
// (2026-12 사용자: "10월꺼 반영해도 돼 없으면"). 그보다 오래된 값은 빈칸 처리(짝 맞춤 순서는 유지)
export function entriesForMonth(entries: PowerEntry[], month: number): { entries: PowerEntry[]; usable: number } {
  let usable = 0;
  const prev = month === 1 ? 12 : month - 1;
  const out = entries.map((e) => {
    const em = Number(e.month);
    const ok = e.month == null || !month || em >= month || em === prev;
    if (ok && (e.max_kw != null || e.pf != null)) usable++;
    return ok ? e : { ...e, max_kw: null, pf: null };
  });
  return { entries: out, usable };
}
