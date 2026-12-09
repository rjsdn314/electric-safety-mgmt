// ============================================================
// app/api/client-log/route.ts
// 브라우저에서만 나는 오류(예: PC 저장의 폴더 쓰기 실패)를 서버에 남겨 원인 파악에 쓴다
//  · 요청(JSON): { kind, name, message, detail }
//  · client_logs 테이블(서비스 키로만 접근)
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
    const b = await req.json().catch(() => ({}));
    const cut = (v: any, n: number) => (v == null ? null : String(v).slice(0, n));
    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    await sb.from('client_logs').insert({
      user_id: user?.id || null,
      kind: cut(b.kind, 60) || 'unknown',
      name: cut(b.name, 120),
      message: cut(b.message, 1000),
      detail: b.detail && typeof b.detail === 'object' ? b.detail : null,
      user_agent: cut(req.headers.get('user-agent'), 300),
    });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false });
  }
}
