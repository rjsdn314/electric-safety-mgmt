// ============================================================
// app/api/inspection/mark-saved/route.ts
// PC 저장이 끝난 점검에 '저장됨' 표시 (measure_values.saved_to_pc)
//  · 브라우저 쪽 로그인 세션이 멈춰도 표시가 되도록 서버에서 처리
//  · 요청(JSON): { inspection_id, by_download? }
// ============================================================
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

export async function POST(req: NextRequest) {
  try {
    const cookieStore = await cookies();
    const authClient = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { cookies: { getAll: () => cookieStore.getAll(), setAll: () => {} } },
    );
    const { data: { user } } = await authClient.auth.getUser();
    if (!user) return NextResponse.json({ error: '로그인이 필요합니다' }, { status: 401 });
    const { inspection_id, by_download } = await req.json();
    if (!inspection_id) return NextResponse.json({ error: '점검 ID가 없습니다' }, { status: 400 });

    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: insp } = await sb.from('inspections').select('id, station_id, measure_values').eq('id', inspection_id).single();
    if (!insp) return NextResponse.json({ error: '점검 기록을 찾을 수 없습니다' }, { status: 404 });
    const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).single();
    if (prof?.role !== 'admin') {
      const { data: st } = await sb.from('stations').select('user_id').eq('id', insp.station_id).maybeSingle();
      if (st?.user_id && st.user_id !== user.id) return NextResponse.json({ error: '본인 관리구역의 점검만 고칠 수 있습니다' }, { status: 403 });
    }
    const measure_values = { ...(insp.measure_values || {}), saved_to_pc: true, ...(by_download ? { saved_by_download: true } : {}) };
    const { error } = await sb.from('inspections').update({ measure_values }).eq('id', inspection_id);
    if (error) throw new Error(error.message);
    return NextResponse.json({ success: true });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
