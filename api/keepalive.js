/* Bitlings: Supabase-ті «ұйықтатпау» (Vercel cron, күніне бір рет).
   Тегін Supabase жобасы 7 күн белсенділік болмаса тоқтатылады. Бұл функция базаға шағын сұрау жібереді.
   Кілт ашық (anon) мән, config.js-тегі сол; құпия ештеңе жоқ. */
module.exports = async (req, res) => {
  const URL_ = "https://owqamfxdnckpuhodnhqg.supabase.co";
  const KEY = process.env.SUPABASE_ANON_KEY || require("fs").readFileSync(require("path").join(process.cwd(), "js/config.js"), "utf8").match(/supabaseKey:\s*"([^"]+)"/)[1];
  try {
    const r = await fetch(URL_ + "/rest/v1/", { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
    res.status(200).json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e.message || e) });
  }
};
