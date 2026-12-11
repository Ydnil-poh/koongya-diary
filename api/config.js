// Vercel Serverless Function: 브라우저가 알아도 되는 공개 설정만 전달합니다.
// Supabase anon 키는 공개용 키입니다(데이터 보호는 RLS 정책이 담당).
// GEMINI_API_KEY 같은 비밀 키는 절대 여기에 넣지 마세요. AI 호출은 /api/ai 가 서버에서 처리합니다.
export default function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.status(200).json({
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
  });
}
