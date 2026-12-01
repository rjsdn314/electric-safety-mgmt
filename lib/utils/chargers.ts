// ============================================================
// lib/utils/chargers.ts
// 충전소별 충전기 시리얼넘버 — stations.custom_values.chargers
//  · 저장 형식: [{ name: '1번 충전기', serial: 'ABC123...' }, ...]
//  · name(충전기 이름·번호)은 비워도 됨, serial 없는 줄은 버림
// ============================================================
export type Charger = { name: string; serial: string };

export function normalizeChargers(input: unknown): Charger[] {
  if (!Array.isArray(input)) return [];
  const out: Charger[] = [];
  for (const c of input) {
    const name = String((c as any)?.name ?? '').trim();
    const serial = String((c as any)?.serial ?? '').trim();
    if (!serial) continue;
    out.push({ name, serial });
  }
  return out;
}

export const chargersOf = (st: any): Charger[] => normalizeChargers(st?.custom_values?.chargers);
