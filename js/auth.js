/* Bitlings: аккаунттар (Supabase), рөлдер, прогресті бұлтпен синхрондау */
(() => {
  "use strict";

  const SB_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js";
  const cfg = KZ.config || {};
  const listeners = [];
  let client = null;
  let syncTimer = null;
  let syncing = false;
  let readyResolve;

  const ERRORS = {
    not_active: KZ.t("Аккаунтың әлі белсенді емес (бекітілмеген не бұғатталған)."),
    forbidden: KZ.t("Бұған рұқсатың жоқ."),
    no_class: KZ.t("Мұндай сынып коды жоқ. Кодты тексеріп көр."),
    bad_name: KZ.t("Атауы тым қысқа."),
    bad_status: KZ.t("Қате күй."),
    bad_role: KZ.t("Қате рөл."),
    no_user: KZ.t("Пайдаланушы табылмады."),
    owner_exists: KZ.t("Құрушы бұрыннан бар."),
    too_many: KZ.t("Тым көп хабарлама жібердің. Біраз күтіп, қайта жаз."),
    bad_message: KZ.t("Хабарлама бос не тым ұзын (1000 таңбадан аспасын)."),
    bad_input: KZ.t("Деректер дұрыс толтырылмаған. Тақырыбы мен нәтижені тексер."),
    no_assignment: KZ.t("Мұндай тапсырма табылмады (өшірілген болуы мүмкін)."),
    "should be different from the old password": KZ.t("Жаңа құпиясөз ескісінен өзгеше болуы керек."),
    bad_password: KZ.t("Құпиясөз 6–72 таңбадан тұруы керек."),
    "Token has expired or is invalid": KZ.t("Код қате не мерзімі өтіп кеткен. Жаңа код сұра."),
    "Invalid login credentials": KZ.t("Email не құпиясөз қате."),
    "User already registered": KZ.t("Бұл email бұрын тіркелген. «Кіру» бетіне өт."),
    "Email not confirmed": KZ.t("Email әлі расталмаған. Поштаңды тексеріп, сілтемені бас."),
    "Unable to validate email address": KZ.t("Email дұрыс жазылмаған."),
    "Signup requires a valid password": KZ.t("Құпиясөзді жаз."),
  };

  function kz(msg) {
    msg = String(msg || "");
    for (const k of Object.keys(ERRORS)) if (msg.includes(k)) return ERRORS[k];
    if (/at least 6 characters/i.test(msg)) return KZ.t("Құпиясөз кемінде 6 таңбадан тұруы керек.");
    if (/rate limit|too many/i.test(msg)) return KZ.t("Тым жиі әрекет жасадың. Біраз күте тұр.");
    if (/Failed to fetch|NetworkError|network/i.test(msg)) return KZ.t("Байланыс жоқ. Интернетті тексер.");
    return KZ.t("Қате шықты: ") + msg;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error("Failed to fetch " + src));
      document.head.appendChild(s);
    });
  }

  function emit() {
    listeners.forEach((f) => {
      try {
        f(A.profile);
      } catch (e) {
        console.error(e);
      }
    });
  }

  /* Осы құрылғыдағы Bitlings деректерін өшіру (баптаулардан басқасын) */
  function wipeLocal() {
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith("kodzholy.") && k !== "kodzholy.openall")
        .forEach((k) => localStorage.removeItem(k));
    } catch (e) {
      /* маңызды емес */
    }
    KZ.progress.reset();
    KZ.updateTotal();
  }

  const A = (KZ.auth = {
    enabled: !!(cfg.supabaseUrl && cfg.supabaseKey),
    profile: null, // { id, email, full_name, role, status }
    ready: null,
    settled: false, // алғашқы тексеру (кірген бе?) аяқталды ма

    onChange(f) {
      listeners.push(f);
    },
    isActive() {
      return !!(A.profile && A.profile.status === "active");
    },
    isStaff() {
      return A.isActive() && ["owner", "admin"].includes(A.profile.role);
    },
    isOwner() {
      return A.isActive() && !!A.profile && A.profile.role === "owner";
    },
    canTeach() {
      return A.isActive() && ["owner", "admin", "teacher"].includes(A.profile.role);
    },
    roleLabel(r) {
      return { owner: KZ.t("Құрушы"), admin: KZ.t("Админ"), teacher: KZ.t("Мұғалім"), student: KZ.t("Оқушы") }[r] || r;
    },
    statusLabel(s) {
      return { active: KZ.t("белсенді"), pending: KZ.t("бекітуді күтуде"), blocked: KZ.t("бұғатталған") }[s] || s;
    },

    async rpc(name, args) {
      if (!client) throw new Error(KZ.t("Аккаунттар қосылмаған."));
      const { data, error } = await client.rpc(name, args || {});
      if (error) throw new Error(kz(error.message));
      return data;
    },

    async signUp({ email, password, name, role, classCode }) {
      let res;
      try {
        res = await client.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: (name || "").trim(),
              want_role: role === "teacher" ? "teacher" : "student",
              class_code: (classCode || "").trim(),
            },
          },
        });
      } catch (e) {
        throw new Error(kz(e.message));
      }
      if (res.error) throw new Error(kz(res.error.message));
      if (!res.data.session) return { needsConfirm: true };
      await loadProfile();
      return { needsConfirm: false };
    },

    async signIn(email, password) {
      const { error } = await client.auth.signInWithPassword({ email: email.trim(), password });
      if (error) throw new Error(kz(error.message));
      await loadProfile();
    },

    /* Құпиясөзді қалпына келтіру: поштаға 6 таңбалы код жіберіледі (сілтеме емес, сондықтан кез келген құрылғыда жұмыс істейді) */
    async requestReset(email) {
      const { error } = await client.auth.resetPasswordForEmail(email.trim());
      if (error) throw new Error(kz(error.message));
    },
    async resetWithCode(email, code, password) {
      const v = await client.auth.verifyOtp({ email: email.trim(), token: String(code).replace(/\s+/g, ""), type: "recovery" });
      if (v.error) throw new Error(kz(v.error.message));
      const u = await client.auth.updateUser({ password });
      if (u.error) {
        try {
          await client.auth.signOut();
        } catch (e) {
          /* маңызды емес */
        }
        throw new Error(kz(u.error.message));
      }
      await loadProfile();
    },

    /* Өз құпиясөзін ауыстыру (кірген пайдаланушы) */
    async changePassword(password) {
      const { error } = await client.auth.updateUser({ password });
      if (error) throw new Error(kz(error.message));
    },

    async signOut() {
      try {
        if (KZ.sync) await Promise.race([KZ.sync.flush(), new Promise((r) => setTimeout(r, 4000))]); // шығар алдында соңғы өзгерісті жіберу
      } catch (e) {
        /* маңызды емес */
      }
      try {
        await client.auth.signOut();
      } catch (e) {
        /* маңызды емес */
      }
      A.profile = null;
      wipeLocal();
      emit();
    },

    async refreshProfile() {
      await loadProfile();
    },

    /* Жергілікті прогресті жіберіп, бұлттағыны біріктіріп алу */
    async syncNow() {
      if (!A.isActive() || syncing) return;
      syncing = true;
      try {
        const local = KZ.progress._load();
        const items = [];
        Object.keys(local).forEach((c) => Object.keys(local[c]).forEach((l) => items.push({ c, l, s: local[c][l] })));
        const read = [];
        const rd = KZ.read._all();
        Object.keys(rd).forEach((c) => rd[c].forEach((l) => read.push({ c, l })));
        if (KZ.game && KZ.game.cloudItems) KZ.game.cloudItems().forEach((x) => items.push(x));
        const res = await A.rpc("sync_progress", { items, read, days: KZ.activity.toCloud() });
        const merged = {};
        const gameStars = {};
        res.progress.forEach((p) => {
          if (p.c === "game") return (gameStars[p.l] = p.s); // ойын жұлдыздары — өз қоймасында
          merged[p.c] = merged[p.c] || {};
          merged[p.c][p.l] = p.s;
        });
        if (KZ.game && KZ.game.fromCloud) KZ.game.fromCloud(gameStars);
        const mread = {};
        res.read.forEach((p) => {
          mread[p.c] = mread[p.c] || [];
          mread[p.c].push(p.l);
        });
        KZ.store.set("kodzholy.progress.v2", merged);
        KZ.store.set("kodzholy.read.v1", mread);
        KZ.progress.reset();
        KZ.activity.fromCloud(res.days);
        KZ.ach.check(true);
        KZ.updateTotal();
        emit();
      } catch (e) {
        console.warn("sync:", e.message);
      } finally {
        syncing = false;
      }
    },

    queueSync() {
      if (!A.isActive()) return;
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => A.syncNow(), 1200);
    },
  });

  async function loadProfile() {
    const { data } = await client.auth.getSession();
    if (!data || !data.session) {
      A.profile = null;
      return emit();
    }
    let p = null;
    try {
      p = await A.rpc("my_profile");
    } catch (e) {
      console.warn("profile:", e.message);
      // интернет жоқта (офлайн) кірген адамды қайтадан кіргізбей, соңғы белгілі профильді қолданамыз
      if (/Байланыс жоқ/.test(e.message)) p = KZ.store.get("kodzholy.profile", null);
    }
    A.profile = p;
    if (p) KZ.store.set("kodzholy.profile", p);
    if (p) {
      // басқа адамның деректері осы құрылғыда қалып қойса, тазалаймыз
      const prev = KZ.store.get("kodzholy.uid", null);
      if (prev && prev !== p.id) wipeLocal();
      KZ.store.set("kodzholy.uid", p.id);
    }
    emit();
    if (A.isActive()) {
      if (KZ.hero) {
        KZ.hero.fromCloud(p.hero);
        KZ.hero.loadLeague();
      }
      await A.syncNow();
    }
  }

  async function init() {
    if (!A.enabled) return;
    try {
      if (!window.supabase) await loadScript(SB_URL);
      client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" },
      });
      await loadProfile();
      if (/[?&]code=/.test(location.search)) history.replaceState(null, "", location.pathname + location.hash);
      client.auth.onAuthStateChange((ev) => {
        if (ev === "SIGNED_OUT" && A.profile) {
          A.profile = null;
          emit();
        }
      });
    } catch (e) {
      console.warn("auth init:", e.message);
    }
  }

  A.ready = new Promise((r) => (readyResolve = r));
  /* Supabase баяу/жауап бермесе де бет қатып қалмасын: 6 секундтан соң «тексеру аяқталды» деп санаймыз,
     ал init фонда жалғасады (профиль келсе emit() бетті жаңартады). */
  const settle = () => {
    if (A.settled) return;
    A.settled = true;
    readyResolve();
  };
  setTimeout(settle, 6000);
  init().finally(settle);
})();
