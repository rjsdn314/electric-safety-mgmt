'use client';
// ============================================================
// components/ui/ChargerEditor.tsx — 충전소별 충전기 시리얼넘버 입력
//  · 한 줄에 충전기 하나 (이름은 선택, 시리얼넘버 필수)
//  · 엑셀에서 여러 줄을 복사해 붙여 넣으면 줄마다 나눠 들어감
//    (두 칸을 복사하면 앞 칸=이름, 뒤 칸=시리얼)
// ============================================================
import { Plus, X } from 'lucide-react';
import type { Charger } from '@/lib/utils/chargers';

const box: React.CSSProperties = { width: '100%', padding: '9px 11px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-primary)', fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box' };

export function ChargerEditor({ value, onChange }: { value: Charger[]; onChange: (v: Charger[]) => void }) {
  const rows = value.length ? value : [{ name: '', serial: '' }];
  const set = (i: number, patch: Partial<Charger>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i));
  const add = () => onChange([...rows, { name: `${rows.length + 1}번 충전기`, serial: '' }]);

  // 여러 줄 붙여넣기 → 줄마다 한 대씩
  const onPaste = (i: number, field: keyof Charger) => (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    if (!/[\n\t]/.test(text.trim())) return;
    e.preventDefault();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const parsed: Charger[] = lines.map((l, k) => {
      const cells = l.split('\t').map((c) => c.trim()).filter(Boolean);
      if (cells.length >= 2) return { name: cells[0], serial: cells[cells.length - 1] };
      return field === 'name' ? { name: cells[0] || '', serial: rows[i + k]?.serial || '' } : { name: rows[i + k]?.name || `${i + k + 1}번 충전기`, serial: cells[0] || '' };
    });
    const next = [...rows];
    parsed.forEach((p, k) => { next[i + k] = p; });
    onChange(next);
  };

  return (
    <div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {rows.map((r, i) => (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(90px, 1fr) 2fr 34px', gap: 6 }}>
            <input style={box} placeholder={`${i + 1}번 충전기`} value={r.name} onChange={(e) => set(i, { name: e.target.value })} onPaste={onPaste(i, 'name')} />
            <input style={{ ...box, fontVariantNumeric: 'tabular-nums' }} placeholder="시리얼넘버" value={r.serial} onChange={(e) => set(i, { serial: e.target.value })} onPaste={onPaste(i, 'serial')} />
            <button type="button" onClick={() => remove(i)} title="이 줄 지우기" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-tertiary)', cursor: 'pointer' }}><X size={14} /></button>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
        <button type="button" onClick={add} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, padding: '5px 10px', borderRadius: 7, border: '1px solid var(--border-hover)', background: 'var(--bg-card)', color: 'var(--text-primary)', cursor: 'pointer', fontWeight: 600 }}><Plus size={13} /> 충전기 추가</button>
        <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>엑셀에서 여러 줄을 복사해 붙여 넣어도 됩니다</span>
      </div>
    </div>
  );
}
