-- 쿵야 다이어리 RLS(행 단위 접근 권한) 정책
--
-- Supabase anon 키는 브라우저에 공개되는 키라서, 누구나 이 키로 DB에 직접 요청할 수 있습니다.
-- 다른 사람의 쿵야·대화·일기를 읽거나 고치지 못하게 막는 것은 아래 정책뿐입니다.
--
-- 적용: Supabase 대시보드 → SQL Editor 에 붙여넣고 실행. 여러 번 실행해도 안전합니다.
-- 전제: 앱 코드가 쓰는 컬럼 기준으로 작성했습니다.
--   active_koongyas(id, user_id, koongya_type, cell_index, current_step, diary_content)
--   chat_logs(id, koongya_id → active_koongyas.id, sender, message, created_at)
--   archives(id, user_id, koongya_type, image_path, core_question, final_diary, graduated_at)
-- 실제 테이블과 다르면 실행 전에 맞춰 주세요.

-- 1) RLS 켜기 — 켜는 순간 아래 정책에 해당하지 않는 요청은 모두 거부됩니다.
alter table public.active_koongyas enable row level security;
alter table public.chat_logs       enable row level security;
alter table public.archives        enable row level security;

-- 2) active_koongyas: 본인 행만
drop policy if exists "own koongyas" on public.active_koongyas;
create policy "own koongyas" on public.active_koongyas
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- 3) chat_logs: 본인 쿵야에 달린 대화만 (chat_logs 에 user_id 가 없어 쿵야를 통해 확인)
drop policy if exists "own chat logs" on public.chat_logs;
create policy "own chat logs" on public.chat_logs
  for all to authenticated
  using (exists (
    select 1 from public.active_koongyas k
    where k.id = chat_logs.koongya_id and k.user_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.active_koongyas k
    where k.id = chat_logs.koongya_id and k.user_id = auth.uid()
  ));

-- 4) archives: 본인 기록만 읽고 추가. 졸업 기록은 앱에서 고치거나 지우지 않으므로 update/delete 는 열지 않습니다.
drop policy if exists "own archives read" on public.archives;
create policy "own archives read" on public.archives
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "own archives insert" on public.archives;
create policy "own archives insert" on public.archives
  for insert to authenticated
  with check (user_id = auth.uid());

-- 5) 로그인하지 않은 사용자(anon)에게 테이블 권한을 주지 않습니다.
revoke all on public.active_koongyas, public.chat_logs, public.archives from anon;

-- 확인용: 정책이 잘 들어갔는지 보기
-- select tablename, policyname, cmd from pg_policies where schemaname = 'public' order by 1, 2;
