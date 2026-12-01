// ============================================================
// app/api/inspection/b7-note/route.ts
// 열화상을 측정·확보하지 못한 점검: 별지7·별지14 종합의견에 사유를 적고 같은 파일을 덮어쓴다
//  · 요청(JSON): { inspection_id, note }  예) "열화상 카메라 저장 오류로 사진 미확보, 재측정 예정"
//  · measure_values.b7_note 기록
// ============================================================
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { applyB7Note } from '@/lib/excel/certificate';

export const runtime = 'nodejs';
export const maxDuration = 60;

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

    const { inspection_id, note } = await req.json();
    const text = String(note || '').trim();
    if (!inspection_id) return NextResponse.json({ error: '점검 ID가 없습니다' }, { status: 400 });
    if (!text) return NextResponse.json({ error: '사유를 넣어 주세요' }, { status: 400 });

    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: insp, error: iErr } = await sb.from('inspections').select('*').eq('id', inspection_id).single();
    if (iErr || !insp) return NextResponse.json({ error: '점검 기록을 찾을 수 없습니다' }, { status: 404 });

    const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).single();
    if (prof?.role !== 'admin') {
      const { data: st } = await sb.from('stations').select('user_id').eq('id', insp.station_id).maybeSingle();
      if (st?.user_id && st.user_id !== user.id) return NextResponse.json({ error: '본인 관리구역의 점검만 고칠 수 있습니다' }, { status: 403 });
    }

    const pathMatch = insp.file_path ? new URL(insp.file_path).pathname.match(/\/inspections\/(.+)$/) : null;
    if (!pathMatch) return NextResponse.json({ error: '저장된 점검표 파일을 찾을 수 없습니다' }, { status: 404 });
    const storagePath = decodeURIComponent(pathMatch[1]);
    const { data: dl, error: dlErr } = await sb.storage.from('inspections').download(storagePath);
    if (dlErr || !dl) throw new Error(`점검표 다운로드 실패: ${dlErr?.message || ''}`);

    const { buffer, touched } = await applyB7Note(await dl.arrayBuffer(), text, insp.measure_values?.b7_note);
    const { error: upErr } = await sb.storage.from('inspections').upload(storagePath, buffer, {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', upsert: true,
    });
    if (upErr) throw new Error(`Storage 업로드 실패: ${upErr.message}`);

    const downloadUrl = `${sb.storage.from('inspections').getPublicUrl(storagePath).data.publicUrl}?v=${Date.now()}`;
    const measure_values = { ...(insp.measure_values || {}), b7_note: text };
    const { error: dbErr } = await sb.from('inspections').update({ file_path: downloadUrl, measure_values }).eq('id', inspection_id);
    if (dbErr) throw new Error(`DB 저장 실패: ${dbErr.message}`);

    return NextResponse.json({ success: true, touched, downloadUrl, measure_values });
  } catch (e: any) {
    console.error('[b7-note] error:', e);
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
