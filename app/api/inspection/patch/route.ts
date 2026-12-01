// ============================================================
// app/api/inspection/patch/route.ts
// 저장된 점검표의 특정 셀만 고쳐 같은 파일을 덮어쓴다 (사후 정정용)
//  · 요청(JSON): { inspection_id, cells: [{ sheet: '별지1', ref: 'T13', value: 0 }] }
//    sheet = 시트 이름에 들어 있는 글자(예: '별지1-', '별지14'), value가 숫자면 숫자 셀
//  · 소유자 또는 관리자만
// ============================================================
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import JSZip from 'jszip';
import { setCell } from '@/lib/excel/xmlFill';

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

    const { inspection_id, cells } = await req.json();
    if (!inspection_id || !Array.isArray(cells) || !cells.length) return NextResponse.json({ error: '고칠 셀이 없습니다' }, { status: 400 });

    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: insp } = await sb.from('inspections').select('*').eq('id', inspection_id).single();
    if (!insp) return NextResponse.json({ error: '점검 기록을 찾을 수 없습니다' }, { status: 404 });
    const { data: prof } = await sb.from('profiles').select('role').eq('id', user.id).single();
    if (prof?.role !== 'admin') {
      const { data: st } = await sb.from('stations').select('user_id').eq('id', insp.station_id).maybeSingle();
      if (st?.user_id && st.user_id !== user.id) return NextResponse.json({ error: '본인 관리구역의 점검만 고칠 수 있습니다' }, { status: 403 });
    }

    const pathMatch = insp.file_path ? new URL(insp.file_path).pathname.match(/\/inspections\/(.+)$/) : null;
    if (!pathMatch) return NextResponse.json({ error: '저장된 점검표 파일을 찾을 수 없습니다' }, { status: 404 });
    const storagePath = decodeURIComponent(pathMatch[1]);
    const { data: dl } = await sb.storage.from('inspections').download(storagePath);
    if (!dl) throw new Error('점검표 다운로드 실패');

    const zip = await JSZip.loadAsync(await dl.arrayBuffer());
    const wbx = await zip.file('xl/workbook.xml')!.async('string');
    const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
    const sheets: { name: string; path: string }[] = [];
    for (const m of wbx.matchAll(/<sheet\b[^>]*\/>/g)) {
      const name = (m[0].match(/name="([^"]+)"/) || [])[1] || '';
      const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
      const tm = rid && (rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`)) || rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`)));
      if (tm) sheets.push({ name, path: 'xl/' + tm[1].replace(/^\//, '').replace(/^xl\//, '') });
    }
    const done: string[] = [];
    for (const c of cells) {
      const s = sheets.find((x) => x.name.includes(String(c.sheet)));
      if (!s || !/^[A-Z]+\d+$/.test(String(c.ref))) continue;
      const xml = await zip.file(s.path)!.async('string');
      zip.file(s.path, setCell(xml, c.ref, c.value, typeof c.value === 'number'));
      done.push(`${s.name}!${c.ref}`);
    }
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const { error: upErr } = await sb.storage.from('inspections').upload(storagePath, buffer, {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', upsert: true,
    });
    if (upErr) throw new Error(`Storage 업로드 실패: ${upErr.message}`);
    const downloadUrl = `${sb.storage.from('inspections').getPublicUrl(storagePath).data.publicUrl}?v=${Date.now()}`;
    await sb.from('inspections').update({ file_path: downloadUrl }).eq('id', inspection_id);
    return NextResponse.json({ success: true, done, downloadUrl });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
