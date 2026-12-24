

// ===== src/multisession.jsx =====
// Concurrent sessions — a therapist runs several patients AT THE SAME TIME.
// Each active session has its own independent, simultaneously-running timer,
// pain score, notes and sign-off. Switching cards never pauses the others.
//
// Every session is generated from the patient's ACTIVE TREATMENT PLAN
// (خطة العلاج): goals, planned exercises, methods, home instructions,
// diagnosis, and the session counter (completed / total) all come from the
// plan — the therapist only records today's progress. Ending a session
// persists a linked `sessions` row; a DB trigger then bumps the plan's
// completed_sessions so remaining counts update everywhere automatically.
// Uses globals from earlier scripts: React, I, DATA, AreaChart, Modal,
// scopeAppts, scopePatients, ME, KineticData, TreatmentsAPI.

// ── Utilities ─────────────────────────────────────────────────
function fmtClock(sec){
  const h=Math.floor(sec/3600), m=Math.floor((sec%3600)/60), s=sec%60;
  const pad=n=>String(n).padStart(2,"0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
const initials2 = (n)=> (n||"").replace("د. ","").split(" ").map(x=>x[0]).join("").slice(0,2);

// Normalize plan jsonb fields that may arrive as strings or object arrays.
function planGoalsOf(plan){
  const raw = plan && Array.isArray(plan.goals) ? plan.goals : [];
  return raw.map(g => typeof g === "string" ? { g, done:false } : { g: g.g || g.text || g.name || "", done:false })
            .filter(x => x.g);
}
function planExercisesOf(plan){
  const raw = plan && Array.isArray(plan.exercises) ? plan.exercises : [];
  return raw.map(e => ({ name: typeof e === "string" ? e : (e.name || e.title || ""), done:false }))
            .filter(x => x.name);
}
function planMethodsOf(plan){
  const raw = plan && Array.isArray(plan.methods) ? plan.methods : [];
  return raw.map(m => typeof m === "string" ? m : (m.name || "")).filter(Boolean);
}

// Therapist ids stamped on session rows. sessions.therapist_id references
// therapists.id, so never fall back to a person's name (the DB rejects it).
function knownTherapistId(v){
  return (DATA.therapists || []).some(t => t.id === v) ? v : null;
}
function myTherapistId(){
  const mine = String((window.ME && window.ME.match) || "").trim();
  if (!mine) return null;
  const t = (DATA.therapists || []).find(x => String(x.name || "").trim() === mine);
  return t ? t.id : null;
}
// Who actually RUNS the session (credited in reports), as opposed to the
// patient's primary therapist on the plan. When a therapist is logged in we
// credit them (covers substitutes running a colleague's patient under
// نيابة); otherwise fall back to the booking's therapist, then the plan's.
function actingTherapistId(plan, appt){
  const me = window.ME;
  if (me && me.scope === "therapist") {
    const id = myTherapistId();
    if (id) return id;
  }
  return knownTherapistId(appt && appt.therapist_id)
    || knownTherapistId(plan && plan.therapist_id)
    || myTherapistId();
}
function sessionSaveError(err){
  return String(err || "").indexOf("42501") !== -1
    ? "حسابك لا يملك صلاحية حفظ الجلسات"
    : (err || "خطأ غير معروف");
}
// Status change on the linked appointment. therapist_id is sent along because
// the database only lets a therapist write rows that carry their own id.
function setApptStatus(bookingId, patientId, status){
  const appt = (DATA.appts || []).find(a => (a.booking_id || a.id) === bookingId);
  return window.KineticData.upsert("appts", {
    booking_id: bookingId, patient_id: patientId, status,
    ...(appt && appt.therapist_id ? { therapist_id: appt.therapist_id } : {}),
  }).catch(e => console.warn("appt status update failed", e));
}

// ── ConcurrentSessions ────────────────────────────────────────
function ConcurrentSessions(){
  const tick = window.useDataVersion ? window.useDataVersion() : 0;

  // ── State — starts EMPTY, then RESTORES from the database: a session
  // row is inserted the moment it starts (status 'in_progress'), so
  // navigating away, refreshing, or re-logging never loses a running
  // session. No fabricated/demo sessions.
  const [sessions, setSessions] = React.useState([]);
  const [selId, setSelId] = React.useState(null);
  const [now, setNow] = React.useState(Date.now());
  const [picker, setPicker] = React.useState(false);
  const [starting, setStarting] = React.useState(null); // patient_id being loaded
  const [pickerQ, setPickerQ] = React.useState("");     // patient search in the picker

  // Rebuild cards for DB rows that are in progress but not on screen —
  // this is what makes running sessions survive navigation/refresh.
  React.useEffect(() => {
    // Scope by gender like the session log: a therapist only sees/restores
    // in-progress sessions for same-gender patients, not colleagues' sessions.
    const inProgress = (DATA.sessions || []).filter(r => r.status === "in_progress");
    const running = window.scopeSessions ? window.scopeSessions(inProgress) : inProgress;
    const have = new Set(sessions.map(x => x.id));
    const missing = running.filter(r => !have.has(r.session_id || r.id));
    if (!missing.length) return;
    let alive = true;
    (async () => {
      const restored = [];
      for (const r of missing) {
        const p = (DATA.patients || []).find(x => (x.patient_id || x.id) === r.patient_id)
          || { patient_id: r.patient_id, id: r.patient_id, name: r.patient || r.patient_id || "—" };
        let plan = null;
        try { if (r.treatment_id && window.TreatmentsAPI) plan = await window.TreatmentsAPI.get(r.treatment_id); } catch {}
        const doneEx = new Set(Array.isArray(r.completed_exercises) ? r.completed_exercises : (Array.isArray(r.done) ? r.done : []));
        const exercises = planExercisesOf(plan).map(e => ({ ...e, done: doneEx.has(e.name) }));
        const goals = (Array.isArray(r.goals) && r.goals.length)
          ? r.goals.map(g => typeof g === "string" ? { g, done:false } : { g: g.g || "", done: !!g.done }).filter(x=>x.g)
          : planGoalsOf(plan);
        restored.push({
          id: r.session_id || r.id, p, plan,
          bookingId: r.booking_id || null,
          therapistId: r.therapist_id || null,
          room: "",
          type: (plan && (plan.name || plan.category)) || "جلسة علاج طبيعي",
          start: r.started_at ? Date.parse(r.started_at) : (r.created_at ? Date.parse(r.created_at) : Date.now()),
          paused: false, frozen: 0,
          pain: r.pain_score ?? r.pain ?? null, mood: (typeof r.mood === "number" ? r.mood : 2), signed: false,
          num: r.session_number || ((plan ? Number(plan.completed_sessions) || 0 : 0) + 1),
          total: plan ? Number(plan.estimated_sessions) || 0 : 0,
          notes: r.session_notes || r.notes || "",
          goals, exercises,
        });
      }
      if (alive && restored.length) setSessions(ss => {
        const haveNow = new Set(ss.map(x => x.id));
        const add = restored.filter(r => !haveNow.has(r.id));
        return add.length ? [...ss, ...add] : ss;
      });
    })();
    return () => { alive = false; };
  }, [tick]);

  // Autosave the in-progress payload (pain, mood, notes, check-offs) a few
  // seconds after the last change, so a mid-session refresh loses nothing.
  const saveTimer = React.useRef(null);
  const endingRef = React.useRef(new Set()); // sessions being saved as completed
  React.useEffect(() => {
    if (!sessions.length || !window.KineticData) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      for (const s of sessions) {
        if (endingRef.current.has(s.id)) continue;
        window.KineticData.upsert("sessions", {
          ...(s.therapistId ? { therapist_id: s.therapistId } : {}),
          session_id: s.id,
          patient_id: s.p.patient_id || s.p.id,
          pain_score: s.pain, mood: s.mood,
          goals: s.goals || [],
          completed_exercises: (s.exercises || []).filter(e=>e.done).map(e=>e.name),
          session_notes: s.notes || "",
          status: "in_progress",
        }).catch(() => {});
      }
    }, 4000);
    return () => clearTimeout(saveTimer.current);
  }, [sessions]);

  // Today's active appointments (mine) — the natural way to start a session,
  // and the link that keeps the calendar in sync with the session room.
  const todayIso = new Date().toISOString().slice(0,10);
  const CANCELLED = new Set(["ملغي","ملغى","cancelled"]);
  const myAppts = (window.scopeAppts ? window.scopeAppts(DATA.appts || []) : (DATA.appts || []))
    .filter(a => (a.patient_id || a.pid)
      && String(a.date || "").slice(0,10) === todayIso
      && !CANCELLED.has(a.status) && a.status !== "متاح" && a.status !== "مكتمل");

  // One shared heartbeat drives EVERY timer — they all advance together.
  React.useEffect(()=>{
    const id = setInterval(()=>{
      if (document.hidden) return;
      setNow(Date.now());
    }, 1000);
    const onVis = () => { if (!document.hidden) setNow(Date.now()); };
    document.addEventListener("visibilitychange", onVis);
    return ()=>{ clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  },[]);
  // Keep a valid selection.
  React.useEffect(()=>{ if(sessions.length && !sessions.some(s=>s.id===selId)) setSelId(sessions[0].id); },[sessions,selId]);

  // ── Derived ──
  const elapsedOf = (s)=> s.paused ? (s.frozen||0) : Math.max(0, Math.floor((now - s.start)/1000));
  const sel = sessions.find(s=>s.id===selId) || sessions[0] || null;

  // ── Handlers ──
  const updateById = (id, patch)=> setSessions(ss=>ss.map(s=> s.id===id ? {...s,...patch} : s));
  const update = (patch)=> { if (sel) updateById(sel.id, patch); };
  const togglePause = (id)=> setSessions(ss=>ss.map(s=>{
    if(s.id!==id) return s;
    if(s.paused) return {...s, paused:false, start: Date.now() - (s.frozen||0)*1000, frozen:0};
    const frozenMs = Math.max(0, Date.now() - s.start);
    return {...s, paused:true, frozen: Math.floor(frozenMs/1000)};
  }));

  // Start a session: everything auto-populates from the patient's active
  // treatment plan — the therapist enters nothing twice.
  async function startSession(p, appt){
    const pid = p.patient_id || p.id;
    if (sessions.some(s => (s.p.patient_id || s.p.id) === pid)) { setPicker(false); return; }
    setStarting(pid);
    let plan = null;
    try {
      if (window.TreatmentsAPI) plan = await window.TreatmentsAPI.activeFor(pid);
    } catch (e) { console.warn("activeTreatmentFor failed", e); }
    const completedBefore = plan ? (Number(plan.completed_sessions) || 0)
      : (DATA.sessions || []).filter(s => s.patient_id === pid && s.status !== "in_progress").length;
    const total = plan ? (Number(plan.estimated_sessions) || 0) : 0;
    const id = "S-"+pid+"-"+Date.now();
    const startedAt = new Date().toISOString();
    const goals = planGoalsOf(plan);
    const therapistId = actingTherapistId(plan, appt);
    setSessions(ss=>[...ss, {
      id, p, plan, therapistId,
      bookingId: appt ? (appt.booking_id || appt.id) : null,
      room: (appt && appt.room) || "",
      type: (plan && (plan.name || plan.category)) || (appt && appt.type) || "جلسة علاج طبيعي",
      start: Date.parse(startedAt), paused:false, frozen:0,
      pain: null, mood: 2, signed:false,
      num: completedBefore + 1, total,
      notes: "",
      goals,
      exercises: planExercisesOf(plan),
    }]);
    // Persist IMMEDIATELY: the session exists in the database from the
    // moment it starts, fully linked to patient/plan/appointment/therapist.
    if (window.KineticData) {
      window.KineticData.upsert("sessions", {
        session_id: id,
        patient_id: pid,
        therapist_id: therapistId,
        treatment_id: plan ? plan.treatment_id : null,
        booking_id: appt ? (appt.booking_id || appt.id) : null,
        date: startedAt.slice(0, 10),
        session_number: completedBefore + 1,
        goals,
        completed_exercises: [],
        session_notes: "",
        status: "in_progress",
        started_at: startedAt,
        created_at: startedAt,
      }).then(res => {
        if (res && res._ok === false && window.showToast)
          window.showToast("لم تُحفظ الجلسة: " + sessionSaveError(res._error), "error");
      }).catch(e => console.warn("start session persist failed", e));
      // Mirror onto the calendar: the linked appointment goes "in progress".
      if (appt) setApptStatus(appt.booking_id || appt.id, pid, "قيد التنفيذ");
    }
    setStarting(null);
    setSelId(id); setPicker(false);
  }

  // End session — persist the linked session row. The DB trigger updates the
  // plan's completed_sessions; we re-broadcast so every open screen refreshes.
  // The card stays on screen until the database confirms the save, so a
  // rejected write is visible and nothing typed is lost.
  const endSession = async (id)=>{
    const done = sessions.find(s=>s.id===id);
    if (!done || endingRef.current.has(id)) return;
    const drop = ()=> setSessions(ss=>ss.filter(s=>s.id!==id));
    if (!done.p || !window.KineticData) { drop(); return; }
    endingRef.current.add(id);
    try {
      const pid = done.p.patient_id || done.p.id;
      const secs = done.paused ? (done.frozen||0) : Math.max(0, Math.floor((Date.now() - done.start)/1000));
      const therapistId = done.therapistId || actingTherapistId(done.plan, null);
      // Complete the SAME row that was inserted at start — the upsert flips
      // status to 'completed' and the DB trigger bumps the plan counter.
      const res = await window.KineticData.upsert("sessions", {
        session_id: done.id,
        patient_id: pid,
        ...(therapistId ? { therapist_id: therapistId } : {}),
        treatment_id: done.plan ? done.plan.treatment_id : null,
        booking_id: done.bookingId || null,
        date: new Date().toISOString().slice(0,10),
        pain_score: done.pain,
        mood: done.mood,
        duration_minutes: Math.max(1, Math.round(secs / 60)),
        goals: (done.goals || []).filter(g => g && String(g.g || "").trim()),
        completed_exercises: (done.exercises || []).filter(e=>e.done).map(e=>e.name),
        session_notes: done.notes || "",
        session_number: done.num || null,
        status: "completed",
      });
      if (res && res._ok === false) {
        // Don't let the in-memory copy pose as a saved, completed session.
        DATA.sessions = (DATA.sessions || []).map(r =>
          (r.session_id || r.id) === id ? { ...r, status: "in_progress" } : r);
        window.showToast && window.showToast("لم تُحفظ الجلسة: " + sessionSaveError(res._error), "error");
        return;
      }
      drop();
      window.showToast && window.showToast("تم حفظ الجلسة في سجل الجلسات", "success");
      // The trigger bumped treatments.completed_sessions — tell the
      // treatments screens to re-fetch.
      window.dispatchEvent(new CustomEvent("kinetic:treatments-updated"));
      // Completed session closes its appointment on the calendar.
      if (done.bookingId) setApptStatus(done.bookingId, pid, "مكتمل");
    } catch (e) {
      console.warn("endSession persist failed", e);
      window.showToast && window.showToast("لم تُحفظ الجلسة: " + sessionSaveError(e.message), "error");
    } finally { endingRef.current.delete(id); }
  };

  const activeIds = new Set(sessions.map(s=>s.p.patient_id || s.p.id));
  const patientOf = (a) => (DATA.patients || []).find(p =>
    (p.patient_id || p.id) === (a.patient_id || a.pid) || p.name === a.patient);
  // Today's appointments first (each knows its booking), then the rest of
  // the caseload for walk-ins.
  const apptChoices = myAppts
    .map(a => ({ a, p: patientOf(a) }))
    .filter(x => x.p && !activeIds.has(x.p.patient_id || x.p.id));
  const apptPids = new Set(apptChoices.map(x => x.p.patient_id || x.p.id));
  const walkIns = (window.scopePatients ? window.scopePatients(DATA.patients || []) : (DATA.patients || []))
    .filter(p => !activeIds.has(p.patient_id || p.id) && !apptPids.has(p.patient_id || p.id));

  // Search-filtered copies for the picker modal (type a name instead of
  // scrolling the whole caseload).
  const __pq = pickerQ.trim().toLowerCase();
  const pickerApptChoices = __pq ? apptChoices.filter(x => matchesAr(x.p.name, __pq)) : apptChoices;
  const pickerWalkIns = __pq ? walkIns.filter(p => matchesAr(p.name, __pq)) : walkIns;

  const runningCount = sessions.filter(s=>!s.paused).length;

  return (
    <div>
      {/* Concurrency banner */}
      <div style={{display:"flex",alignItems:"center",gap:12,padding:"12px 16px",marginBottom:16,
        background:"var(--blue-50)",border:"1px solid var(--blue-100)",borderRadius:14,flexWrap:"wrap"}}>
        <span style={{position:"relative",width:10,height:10,flexShrink:0}}>
          <span className="live-pulse" style={{position:"absolute",inset:0,borderRadius:"50%",background:"var(--green)"}}/>
        </span>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontSize:13.5,fontWeight:600}}>{sessions.length} جلسات نشطة في نفس الوقت</div>
          <div className="muted" style={{fontSize:12}}>{runningCount} مؤقّت يعمل الآن بالتوازي · كل جلسة تعرض تشخيص المريض وسجله تلقائيًا.</div>
        </div>
        <button className="btn btn-blue" onClick={()=>setPicker(true)}><I.Plus size={14}/> بدء جلسة</button>
      </div>

      {/* Today's appointments — quick "start session" list, scoped to the
          logged-in therapist (admin/reception see everyone's). This is the
          therapist's main view now that the appointments page is hidden. */}
      <div className="card card-pad" style={{marginBottom:18}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12,gap:10,flexWrap:"wrap"}}>
          <div>
            <div className="h2">جلسات اليوم</div>
            <div className="muted" style={{fontSize:12.5,marginTop:2}}>المرضى اللي عندهم موعد اليوم — اضغط «بدء الجلسة»</div>
          </div>
          <span className="badge b-blue">{apptChoices.length}</span>
        </div>
        {apptChoices.length === 0 ? (
          <div className="muted" style={{fontSize:13,padding:"18px 0",textAlign:"center"}}>لا مواعيد متبقية اليوم — كل مرضى اليوم في جلسات نشطة أو لا يوجد مواعيد.</div>
        ) : (
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {apptChoices.map(({a, p})=>(
              <div key={a.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:12}}>
                <button className="btn btn-blue" style={{fontSize:12,padding:"7px 12px",flexShrink:0}} disabled={starting===(p.patient_id||p.id)} onClick={()=>startSession(p, a)}>
                  {starting===(p.patient_id||p.id) ? "تحميل…" : <><I.Plus size={12}/> بدء الجلسة</>}
                </button>
                <div style={{flex:1,minWidth:0,textAlign:"start"}}>
                  <div style={{fontSize:13,fontWeight:600}}>{p.name}</div>
                  <div className="muted" style={{fontSize:11.5,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
                    <span className="mono">{a.time || ""}</span>{a.th ? ` · ${a.th}` : ""}{p.diag && p.diag !== "—" ? ` · ${p.diag}` : ""}
                  </div>
                </div>
                <div className="av md" style={{flexShrink:0}}>{initials2(p.name)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Active-session rail */}
      {sessions.length > 0 && (
      <div style={{display:"flex",gap:12,overflowX:"auto",paddingBottom:6,marginBottom:18}}>
        {sessions.map(s=>{
          const on = sel && s.id===sel.id;
          const el = elapsedOf(s);
          const painColor = s.pain==null?"#8898A8":s.pain<=3?"#3FA984":s.pain<=6?"#D49044":"#D8665A";
          return (
            <div key={s.id} onClick={()=>setSelId(s.id)}
              style={{
                flex:"0 0 232px", cursor:"pointer", borderRadius:14, padding:14,
                border:`1.5px solid ${on?"var(--blue-500)":"var(--ink-200)"}`,
                background: on?"var(--blue-50)":"#fff",
                boxShadow: on?"0 6px 18px rgba(123,189,232,.22)":"var(--shadow-sm)",
                transition:"all .15s", position:"relative"
              }}>
              <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
                <div className="av md" style={{background:on?"var(--blue-500)":"var(--blue-100)",color:on?"#fff":"var(--blue-900)"}}>{initials2(s.p?.name)}</div>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13,fontWeight:600,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{s.p?.name}</div>
                  <div className="muted" style={{fontSize:11,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
                    جلسة {s.num}{s.total ? ` من ${s.total}` : ""}{s.room ? ` · ${s.room}` : ""}
                  </div>
                </div>
                <button className="btn btn-ghost btn-icon" title="إنهاء" style={{padding:4,color:"var(--ink-400)"}}
                  onClick={(e)=>{e.stopPropagation(); endSession(s.id);}}><I.X size={13}/></button>
              </div>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{display:"flex",alignItems:"center",gap:7}}>
                  {!s.paused
                    ? <span style={{position:"relative",width:8,height:8}}><span className="live-pulse" style={{position:"absolute",inset:0,borderRadius:"50%",background:"var(--green)"}}/></span>
                    : <span style={{width:8,height:8,borderRadius:"50%",background:"var(--ink-300)"}}/>}
                  <span className="mono" style={{fontSize:20,fontWeight:600,letterSpacing:"-.01em",color:s.paused?"var(--ink-400)":"var(--blue-700)"}}>{fmtClock(el)}</span>
                </div>
                <span className="badge" style={{background:painColor+"22",color:painColor}}>{s.pain==null?"ألم —":`ألم ${s.pain}`}</span>
              </div>
            </div>
          );
        })}

        {/* Add card */}
        <button onClick={()=>setPicker(true)}
          style={{flex:"0 0 150px",cursor:"pointer",borderRadius:14,border:"1.5px dashed var(--ink-300)",
            background:"var(--ink-50)",color:"var(--ink-500)",display:"flex",flexDirection:"column",
            alignItems:"center",justifyContent:"center",gap:8,fontFamily:"inherit",fontSize:12.5,fontWeight:500}}>
          <div style={{width:34,height:34,borderRadius:10,background:"#fff",border:"1px solid var(--ink-200)",display:"flex",alignItems:"center",justifyContent:"center"}}><I.Plus size={16}/></div>
          بدء جلسة جديدة
        </button>
      </div>
      )}

      {/* Selected session detail */}
      {sel
        ? <SessionDetail s={sel} elapsed={elapsedOf(sel)} update={update} onEnd={()=>endSession(sel.id)} onTogglePause={()=>togglePause(sel.id)}/>
        : <div className="card card-pad" style={{textAlign:"center",padding:"60px 20px"}}>
            <div className="h3" style={{marginBottom:6}}>لا جلسات نشطة</div>
            <div className="muted" style={{fontSize:13,marginBottom:16}}>ابدأ جلسة من مواعيد اليوم — يظهر تشخيص المريض وسجله تلقائيًا.</div>
            <button className="btn btn-blue" style={{margin:"0 auto"}} onClick={()=>setPicker(true)}><I.Plus size={14}/> بدء جلسة</button>
          </div>}

      {/* Patient picker: today's appointments first, then the caseload */}
      <Modal open={picker} onClose={()=>{ setPicker(false); setPickerQ(""); }} title="بدء جلسة">
        <div className="muted" style={{fontSize:12.5,marginBottom:12}}>
          ابحث باسم المريض ثم اختره — يظهر تشخيصه وسجله تلقائيًا.
        </div>
        <div style={{position:"relative",marginBottom:14}}>
          <I.Search size={15} style={{position:"absolute",right:11,top:"50%",transform:"translateY(-50%)",color:"var(--ink-400)"}}/>
          <input className="input" style={{paddingRight:34}} placeholder="اكتب اسم المريض…" value={pickerQ} onChange={e=>setPickerQ(e.target.value)} autoFocus/>
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:380,overflowY:"auto"}}>
          {pickerApptChoices.length > 0 && <div className="label" style={{marginBottom:0}}>مواعيد اليوم</div>}
          {pickerApptChoices.map(({a, p})=>(
            <div key={a.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:12}}>
              <div className="av md">{initials2(p.name)}</div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:13,fontWeight:500}}>{p.name}</div>
                <div className="muted" style={{fontSize:11.5,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
                  <span className="mono">{a.time || ""}</span>{a.type ? ` · ${a.type}` : ""}{p.diag && p.diag !== "—" ? ` · ${p.diag}` : ""}
                </div>
              </div>
              <button className="btn btn-blue" style={{fontSize:12,padding:"7px 12px"}} disabled={starting===(p.patient_id||p.id)} onClick={()=>startSession(p, a)}>
                {starting===(p.patient_id||p.id) ? "تحميل…" : <><I.Plus size={12}/> بدء</>}
              </button>
            </div>
          ))}
          {pickerWalkIns.length > 0 && <div className="label" style={{marginBottom:0,marginTop:pickerApptChoices.length?8:0}}>كل المرضى</div>}
          {pickerWalkIns.map(p=>(
            <div key={p.patient_id || p.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:12}}>
              <div className="av md">{initials2(p.name)}</div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:13,fontWeight:500}}>{p.name}</div>
                <div className="muted" style={{fontSize:11.5,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{p.diag && p.diag !== "—" ? p.diag : "بدون موعد اليوم"}</div>
              </div>
              <button className="btn btn-secondary" style={{fontSize:12,padding:"7px 12px"}} disabled={starting===(p.patient_id||p.id)} onClick={()=>startSession(p, null)}>
                {starting===(p.patient_id||p.id) ? "تحميل…" : <><I.Plus size={12}/> بدء</>}
              </button>
            </div>
          ))}
          {pickerApptChoices.length===0 && pickerWalkIns.length===0 && (
            <div className="muted" style={{fontSize:13}}>{pickerQ.trim() ? "لا مريض بهذا الاسم." : "كل مرضاك في جلسات نشطة بالفعل."}</div>
          )}
        </div>
      </Modal>
    </div>
  );
}

// ── SessionDetail ──────────────────────────────────────────────
// Controlled session detail — bound to one concurrent session's state.
// Everything except today's inputs (pain, mood, notes, exercise ticks,
// goal ticks) is read from the treatment plan loaded at start.
function SessionDetail({ s, elapsed, update, onEnd, onTogglePause }){
  const p = s.p || {};
  const plan = s.plan || null;
  const moods = [
    {l:"أسوأ بكثير",c:"#D8665A"},
    {l:"أسوأ",c:"#D49044"},
    {l:"كما هو",c:"#8898A8"},
    {l:"أفضل",c:"#7BBDE8"},
    {l:"أفضل بكثير",c:"#3FA984"},
  ];
  const goals = Array.isArray(s.goals) ? s.goals : [];
  const exercises = Array.isArray(s.exercises) ? s.exercises : [];
  const methods = planMethodsOf(plan);
  const pid = p.patient_id || p.id;
  // Trend from THIS patient's completed sessions only.
  const patientSessions = (DATA.sessions || []).filter(x =>
    (x.status || "completed") !== "in_progress"
    && (x.patient_id === pid || (!x.patient_id && x.patient === p.name)));
  const trend = patientSessions.slice().reverse().map((x,i)=>({label:`S${i+1}`, v:11-(x.pain ?? x.pain_score ?? 0)}));
  const firstPain = patientSessions.length
    ? (patientSessions[patientSessions.length-1].pain ?? patientSessions[patientSessions.length-1].pain_score)
    : null;
  const remaining = s.total ? Math.max(0, s.total - s.num) : null;

  // Plan editing (during a session) + its revision history. Editing the plan
  // snapshots the previous version server-side, so nothing is ever lost.
  const [planEdit, setPlanEdit] = React.useState(false);
  const [planHist, setPlanHist] = React.useState(false);
  const canEditPlan = !!(plan && plan.treatment_id);

  // The patient's saved diagnosis (شاشة «التشخيص» → physio_sessions). This is
  // a SEPARATE record from the treatment plan, so load it directly by patient
  // id — then the session always shows the latest diagnosis the doctor wrote,
  // even when no formal treatment plan exists yet. Reloads when a new
  // diagnosis is saved elsewhere while this session is open.
  const [diag, setDiag] = React.useState(null);
  const [fileOpen, setFileOpen] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    const load = async () => {
      if (!pid || !window.PhysioSessions) { if (alive) setDiag(null); return; }
      try { const latest = await window.PhysioSessions.latest(pid); if (alive) setDiag(latest || null); }
      catch (e) { console.warn("load diagnosis failed", e); if (alive) setDiag(null); }
    };
    load();
    window.addEventListener("kinetic:physio-updated", load);
    return () => { alive = false; window.removeEventListener("kinetic:physio-updated", load); };
  }, [pid]);
  const diagText = (diag && diag.data && diag.data.diagnosis)
    || (plan && plan.diagnosis)
    || (p.diag && p.diag !== "—" ? p.diag : "")
    || "";
  // Merge a freshly-saved plan back into this running session, keeping the
  // therapist's in-session checkmarks on goals/exercises that still exist.
  function applyFreshPlan(fresh){
    if (!fresh) return;
    const freshGoals = planGoalsOf(fresh).map(g => {
      const prev = goals.find(x => x.g === g.g); return prev ? { ...g, done: prev.done } : g;
    });
    const freshEx = planExercisesOf(fresh).map(e => {
      const prev = exercises.find(x => x.name === e.name); return prev ? { ...e, done: prev.done } : e;
    });
    update({ plan: fresh, goals: freshGoals, exercises: freshEx,
      type: (fresh.name || fresh.category) || s.type });
  }

  // ── Handlers ──
  const dictationStopRef = React.useRef(null);
  React.useEffect(()=>()=>{ try { dictationStopRef.current && dictationStopRef.current(); } catch {} }, []);
  function handleDictation() {
    if (!window.startDictation) return;
    try { dictationStopRef.current && dictationStopRef.current(); } catch {}
    dictationStopRef.current = window.startDictation({
      onText: (t) => update({ notes: (s.notes || "") + "\n" + t }),
    });
  }
  function toggleExercise(i){
    update({ exercises: exercises.map((e,idx)=> idx===i ? {...e, done:!e.done} : e) });
  }

  return (
    <div className="rgrid c-lg" style={{"--gtc":"1.4fr 1fr"}}>
      <div style={{display:"flex",flexDirection:"column",gap:18}}>
        {/* header */}
        <div className="card card-pad" style={{display:"flex",alignItems:"center",gap:18,position:"relative",overflow:"hidden",flexWrap:"wrap"}}>
          <div style={{position:"absolute",top:0,left:0,right:0,height:3,background:"linear-gradient(90deg, var(--blue-500), var(--blue-300))"}}/>
          <div className="av lg" style={{background:"var(--blue-500)",color:"#fff",width:54,height:54,fontSize:18}}>{initials2(p.name)}</div>
          <div style={{flex:1,minWidth:0}}>
            <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
              <div className="h2">{p.name}</div>
              <span className="badge b-violet"><span className="dot"></span>الجلسة #{s.num}{s.total ? ` من ${s.total}` : ""} {s.paused?"متوقفة مؤقتًا":"قيد التنفيذ"}</span>
            </div>
            <div style={{display:"flex",gap:14,marginTop:6,fontSize:12.5,color:"var(--ink-500)",flexWrap:"wrap"}}>
              <span>{diagText || "—"}</span>
              {plan && plan.body_part && <><span>·</span><span>{plan.body_part}</span></>}
              {s.room && <><span>·</span><span>{s.room}</span></>}
              <span>·</span><span>{s.type}</span>
            </div>
          </div>
          <div style={{textAlign:"right"}}>
            <div className="mono" style={{fontSize:26,fontWeight:600,color:s.paused?"var(--ink-400)":"var(--blue-700)",letterSpacing:"-.01em"}}>{fmtClock(elapsed)}</div>
            <div style={{display:"flex",gap:6,justifyContent:"flex-end",marginTop:4,flexWrap:"wrap"}}>
              <button className="btn btn-ghost" style={{fontSize:11,padding:"3px 8px"}} onClick={()=>setFileOpen(true)} title="التشخيص والجلسات السابقة"><I.Clipboard size={12}/> سجل المريض</button>
              <button className="btn btn-ghost" style={{fontSize:11,padding:"3px 8px"}} onClick={onTogglePause}>
                {s.paused ? "استئناف" : "إيقاف مؤقت"}
              </button>
            </div>
          </div>
        </div>

        {/* Treatment plan summary — read-only, straight from the plan */}
        {plan ? (
          <div className="card card-pad">
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12,gap:8,flexWrap:"wrap"}}>
              <div className="h3">خطة العلاج: {plan.name || plan.template_name || plan.treatment_id}</div>
              <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                <span className="badge b-blue"><span className="dot"></span>{remaining != null ? `متبقٍ ${remaining} جلسة` : "بدون عدد محدد"}</span>
                <button className="btn btn-ghost" style={{fontSize:12,padding:"5px 10px"}} onClick={()=>setPlanHist(true)}><I.Clock size={13}/> السجل</button>
                <button className="btn btn-secondary" style={{fontSize:12,padding:"5px 10px"}} onClick={()=>setPlanEdit(true)} disabled={!canEditPlan}><I.Edit size={13}/> تعديل الخطة</button>
              </div>
            </div>
            <div className="rgrid c-sm" style={{"--gtc":"1fr 1fr",gap:"6px 18px",fontSize:12.5}}>
              <div><span className="muted">الأخصائي: </span>{plan.therapist_name || plan.therapist_id || "—"}</div>
              <div><span className="muted">التكرار: </span>{plan.weekly_frequency ? `${plan.weekly_frequency}/أسبوع` : "—"}</div>
              {methods.length > 0 && (
                <div style={{gridColumn:"1 / -1",display:"flex",gap:6,flexWrap:"wrap",alignItems:"center"}}>
                  <span className="muted">طرق العلاج:</span>
                  {methods.map(m=><span key={m} className="pill tag-blue">{m}</span>)}
                </div>
              )}
              {plan.home_instructions && (
                <div style={{gridColumn:"1 / -1"}}><span className="muted">البرنامج المنزلي: </span>{plan.home_instructions}</div>
              )}
              {plan.warnings && (
                <div style={{gridColumn:"1 / -1",color:"var(--red)"}}><span className="muted">تحذيرات: </span>{plan.warnings}</div>
              )}
            </div>
          </div>
        ) : (
          <div className="card card-pad" style={{background:"var(--ink-50)"}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,flexWrap:"wrap",marginBottom: diag ? 10 : 0}}>
              <div className="h3" style={{margin:0}}>تشخيص المريض</div>
              <button className="btn btn-ghost" style={{fontSize:12,padding:"5px 10px"}} onClick={()=>setFileOpen(true)}><I.Clipboard size={13}/> سجل المريض</button>
            </div>
            {diag ? (
              <div style={{fontSize:12.5,color:"var(--ink-700)",lineHeight:1.6}}>
                {diagText && <div style={{fontWeight:600,color:"var(--ink-900)",marginBottom:4}}>{diagText}</div>}
                <div className="muted" style={{fontSize:11.5}}>
                  آخر تشخيص محفوظ{diag.created_at ? ` · ${String(diag.created_at).replace("T"," ").slice(0,16)}` : ""}
                  {diag.created_by_name ? ` · ${diag.created_by_name}` : ""}
                </div>
              </div>
            ) : (
              <div style={{fontSize:12.5,color:"var(--ink-500)",lineHeight:1.6}}>
                لا يوجد تشخيص محفوظ لهذا المريض بعد — سجّله من شاشة «التشخيص».
              </div>
            )}
          </div>
        )}

        {/* pain & mood */}
        <div className="card card-pad">
          <div className="h3" style={{marginBottom:14}}>تسجيل الألم والمزاج</div>
          <div className="label">مستوى الألم (0 – 10)</div>
          <div style={{display:"flex",gap:5,marginBottom:6,flexWrap:"wrap"}}>
            {Array.from({length:11},(_,i)=>i).map(n=>{
              const color = n<=3?"#3FA984":n<=6?"#D49044":"#D8665A";
              const selN = s.pain===n;
              return (
                <button key={n} onClick={()=>update({pain:n})}
                  className="mono"
                  style={{flex:"1 0 36px",height:44,borderRadius:8,border:`1px solid ${selN?color:"var(--ink-200)"}`,
                    background:selN?color:"#fff",color:selN?"#fff":"var(--ink-700)",
                    fontWeight:600,fontSize:14,cursor:"pointer",transition:"all .12s"}}>{n}</button>
              );
            })}
          </div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:"var(--ink-500)",marginBottom:18}}>
            <span>لا ألم</span><span>متوسط</span><span>لا يُحتمل</span>
          </div>

          <div className="label">المزاج اليوم</div>
          <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
            {moods.map((m,i)=>{
              const on = s.mood===i;
              return (
                <button key={i} className="btn btn-secondary" onClick={()=>update({mood:i})}
                  style={{flex:"1 0 30%",justifyContent:"center",fontSize:12,borderColor:on?m.c:"var(--ink-200)",
                    background:on?`${m.c}22`:"#fff",color:on?m.c:"var(--ink-700)",fontWeight:on?600:500}}>{m.l}</button>
              );
            })}
          </div>
        </div>

        {/* notes */}
        <div className="card card-pad">
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
            <div className="h3">ملاحظات الجلسة</div>
            <button className="btn btn-ghost" style={{fontSize:12}} onClick={handleDictation}><I.Mic size={13}/> إملاء</button>
          </div>
          <textarea className="input" style={{height:180,padding:14,resize:"vertical",fontSize:13.5,lineHeight:1.55}}
            value={s.notes} onChange={e=>update({notes:e.target.value})} placeholder="اكتب ملاحظات الجلسة لهذا المريض…"/>
          <div className="muted" style={{fontSize:11.5,marginTop:10}}>تُحفظ الملاحظات مع الجلسة عند الإنهاء وتظهر في سجل جلسات المريض.</div>
        </div>
      </div>

      {/* aside */}
      <div style={{display:"flex",flexDirection:"column",gap:18}}>
        <div className="card card-pad">
          <div className="h3" style={{marginBottom:14}}>متابعة التقدّم</div>
          <div style={{position:"relative",height:140}}>
            {trend.length > 0
              ? <AreaChart data={trend} height={140} color="#3FA984" fill="rgba(63,169,132,.18)"/>
              : <div className="muted" style={{fontSize:12.5,paddingTop:50,textAlign:"center"}}>أول جلسة مسجلة — سيظهر الاتجاه بدءًا من الجلسة القادمة.</div>}
          </div>
          <div style={{display:"flex",justifyContent:"space-between",marginTop:10}}>
            <div><div className="muted" style={{fontSize:11}}>ألم أول جلسة</div><div className="mono" style={{fontWeight:600}}>{firstPain != null ? `${firstPain}/10` : "—"}</div></div>
            <div><div className="muted" style={{fontSize:11}}>الآن</div><div className="mono" style={{fontWeight:600,color:"var(--green)"}}>{s.pain != null ? `${s.pain}/10` : "—"}</div></div>
            <div><div className="muted" style={{fontSize:11}}>الجلسة</div><div className="mono" style={{fontWeight:600}}>{s.num}{s.total ? `/${s.total}` : ""}</div></div>
          </div>
        </div>

        {exercises.length > 0 && (
          <div className="card card-pad">
            <div className="h3" style={{marginBottom:12}}>تمارين اليوم</div>
            {exercises.map((e,i)=>(
              <label key={i} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 10px",borderRadius:8,background:i%2===0?"var(--ink-50)":"transparent",fontSize:13,marginBottom:4,cursor:"pointer"}}>
                <input type="checkbox" checked={!!e.done} onChange={()=>toggleExercise(i)}/>
                <span style={{flex:1,textDecoration:e.done?"line-through":"none",color:e.done?"var(--ink-500)":"var(--ink-900)"}}>{e.name}</span>
              </label>
            ))}
          </div>
        )}

        <div className="card card-pad">
          <div className="h3" style={{marginBottom:12}}>الأهداف</div>
          <textarea className="input" style={{minHeight:110,padding:12,resize:"vertical",fontSize:13,lineHeight:1.55}}
            value={goals.map(g=>g.g).join("\n")}
            onChange={e=>update({ goals: e.target.value.split("\n").map(line=>({ g: line, done:false })) })}
            placeholder="اكتب أهداف الجلسة — هدف في كل سطر…"/>
          <div className="muted" style={{fontSize:11.5,marginTop:8}}>تُحفظ مع الجلسة في سجل المريض.</div>
        </div>

        <div className="card card-pad">
          <button className="btn btn-blue" style={{width:"100%",justifyContent:"center"}} onClick={onEnd}>
            <I.Check size={14}/> إنهاء الجلسة وتسجيلها
          </button>
          <div className="muted" style={{fontSize:11.5,marginTop:8,textAlign:"center"}}>
            الإنهاء يسجّل الجلسة في سجل المريض ويُحدّث عدد الجلسات تلقائيًا.
          </div>
        </div>
      </div>

      {planEdit && plan && (
        <PlanEditModal plan={plan} onClose={()=>setPlanEdit(false)}
          onSaved={(fresh)=>{ applyFreshPlan(fresh); setPlanEdit(false); }}/>
      )}
      {planHist && plan && <PlanHistoryModal plan={plan} onClose={()=>setPlanHist(false)}/>}
      {fileOpen && <PatientFileModal pid={pid} name={p.name} onClose={()=>setFileOpen(false)}/>}
    </div>
  );
}

// Thumbnail for one attachment in PatientFileModal. Resolves a short-lived
// signed URL (private bucket) for images; non-images show a kind label.
function PatientFileThumb({ f, isImg }){
  const [url, setUrl] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    if (!isImg) { setUrl(""); return; }
    (async () => {
      try { const u = window.getPatientFileUrl ? await window.getPatientFileUrl(f) : (f.file_url || ""); if (alive) setUrl(u || ""); }
      catch { if (alive) setUrl(""); }
    })();
    return () => { alive = false; };
  }, [f.file_id, f.storage_path, f.file_url, isImg]);
  const label = isImg ? "صورة" : (/\.pdf$/i.test(f.file_name||f.original_name||"") ? "PDF" : "مستند");
  return (
    <div className="ph" style={{height:110,borderRadius:0,borderBottom:"1px solid var(--blue-100)",padding:0,overflow:"hidden",display:"flex",alignItems:"center",justifyContent:"center",background:"var(--ink-50)"}}>
      {isImg && url
        ? <img src={url} alt={f.file_name||""} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
        : <span style={{fontSize:12,color:"var(--ink-500)"}}>{label}</span>}
    </div>
  );
}

// ── PatientFileModal — the patient's clinical file during a session ──
// Read-only: the patient's basic/registration info (including everything
// entered via Import), the saved diagnoses (شاشة «التشخيص» → physio_sessions,
// with body-diagram markers), the previous completed sessions, and the
// patient's attachments (images/documents). Lets the therapist review the
// full file without leaving the running session.
function PatientFileModal({ pid, name, onClose, initialTab }){
  const [tab, setTab] = React.useState(initialTab || "info");
  const [diags, setDiags] = React.useState(null); // null = loading
  const [files, setFiles] = React.useState(null); // null = loading
  React.useEffect(() => {
    let alive = true;
    (async () => {
      if (!pid || !window.PhysioSessions) { if (alive) setDiags([]); return; }
      try { const rows = await window.PhysioSessions.list(pid); if (alive) setDiags(Array.isArray(rows) ? rows : []); }
      catch (e) { console.warn("load patient file failed", e); if (alive) setDiags([]); }
    })();
    return () => { alive = false; };
  }, [pid]);
  // Attachments — the patient's uploaded files (incl. those added in Import).
  React.useEffect(() => {
    let alive = true;
    (async () => {
      if (!pid || !window.listPatientFiles) { if (alive) setFiles([]); return; }
      try { const rows = await window.listPatientFiles(pid); if (alive) setFiles(Array.isArray(rows) ? rows : []); }
      catch (e) { console.warn("load patient files failed", e); if (alive) setFiles([]); }
    })();
    return () => { alive = false; };
  }, [pid]);

  // The live patient record (carries every field, Import included).
  const patient = (DATA.patients || []).find(x => (x.patient_id || x.id) === pid) || {};

  // Previous completed sessions for this patient, newest first.
  const prevSessions = (DATA.sessions || [])
    .filter(x => (x.patient_id === pid) && (x.status || "completed") !== "in_progress")
    .slice()
    .sort((a,b)=> String(b.date||b.created_at||"").localeCompare(String(a.date||a.created_at||"")));

  const therapistName = (id) => {
    const t = (DATA.therapists || []).find(x => (x.staff_id || x.id) === id);
    return t ? (t.name || "") : "";
  };
  const fieldRows = (d) => (window.diagnosisFieldRows ? window.diagnosisFieldRows(d) : []);

  // Patient-info rows (label, value) — skip empties / placeholders.
  const infoRows = (() => {
    const p = patient, rows = [];
    // Therapist is read-only and must not see the patient's identifying numbers.
    const isTherapist = (window.ME && window.ME.scope) === "therapist";
    const push = (label, val) => { const v = (val===0?"0":val); if (v!==undefined && v!==null && String(v).trim()!=="" && String(v).trim()!=="—") rows.push([label, String(v).trim()]); };
    push("الاسم", p.name || name);
    if (!isTherapist) push("رقم الهاتف", p.phone);
    if (!isTherapist) push("واتساب", p.whatsapp);
    push("البريد الإلكتروني", p.email);
    push("الجنس", p.gender==="F"?"أنثى":p.gender==="M"?"ذكر":"");
    push("العمر", p.age);
    push("تاريخ الميلاد", p.date_of_birth || p.dob);
    if (!isTherapist) push("العنوان", p.address);
    if (!isTherapist) push("رقم الملف الطبي", p.medical_file_no);
    if (!isTherapist) push("الرقم القومي", p.national_id);
    push("المهنة", p.occupation || p.job);
    push("الطبيب", p.dr);
    push("الأخصائي", p.th);
    push("التشخيص", p.diag || p.diagnosis);
    push("الحالة", p.status);
    push("المصدر", p.source);
    push("تاريخ التسجيل", p.registered);
    push("التاريخ الطبي", p.medical_history);
    push("الحساسية", p.allergies);
    push("الأدوية", p.medications);
    push("التأمين", p.insurance_info);
    push("جهة الطوارئ", p.emergency_name);
    push("هاتف الطوارئ", p.emergency_phone);
    push("ملاحظات", p.notes);
    return rows;
  })();

  const mimeOf = (f) => (f.mime_type || f.file_type || "").toLowerCase();
  const isImg = (f) => mimeOf(f).startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.file_name || f.original_name || "");
  async function openFile(f) {
    try {
      const url = window.getPatientFileUrl ? await window.getPatientFileUrl(f) : (f.file_url || "");
      if (url) window.open(url, "_blank");
      else if (window.showToast) window.showToast("لا يوجد ملف متاح للعرض", "error");
    } catch { if (window.showToast) window.showToast("تعذّر فتح الملف", "error"); }
  }

  return (
    <Modal open onClose={onClose} title={`سجل المريض — ${name || patient.name || ""}`} width={680}
      footer={<button className="btn btn-secondary" onClick={onClose}>إغلاق</button>}>
      <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
        <button className={"btn "+(tab==="info"?"btn-blue":"btn-secondary")} style={{fontSize:12.5,padding:"6px 12px"}} onClick={()=>setTab("info")}>
          معلومات المريض
        </button>
        <button className={"btn "+(tab==="diag"?"btn-blue":"btn-secondary")} style={{fontSize:12.5,padding:"6px 12px"}} onClick={()=>setTab("diag")}>
          التشخيصات{Array.isArray(diags)?` (${diags.length})`:""}
        </button>
        <button className={"btn "+(tab==="sess"?"btn-blue":"btn-secondary")} style={{fontSize:12.5,padding:"6px 12px"}} onClick={()=>setTab("sess")}>
          الجلسات السابقة ({prevSessions.length})
        </button>
        <button className={"btn "+(tab==="files"?"btn-blue":"btn-secondary")} style={{fontSize:12.5,padding:"6px 12px"}} onClick={()=>setTab("files")}>
          المرفقات{Array.isArray(files)?` (${files.length})`:""}
        </button>
      </div>

      {tab === "info" && (
        infoRows.length === 0
          ? <div className="muted" style={{fontSize:13,padding:8}}>لا توجد بيانات مسجّلة لهذا المريض.</div>
          : <div style={{display:"flex",flexDirection:"column",gap:6,maxHeight:460,overflowY:"auto"}}>
              {infoRows.map(([label,val],i)=>(
                <div key={i} style={{display:"flex",gap:10,alignItems:"flex-start",flexDirection:"row-reverse",borderBottom:"1px solid var(--ink-100)",paddingBottom:6}}>
                  <div style={{minWidth:130,fontSize:12,fontWeight:600,color:"var(--ink-500)",textAlign:"right"}}>{label}</div>
                  <div style={{flex:1,fontSize:12.5,color:"var(--ink-900)",textAlign:"right",whiteSpace:"pre-wrap"}}>{val}</div>
                </div>
              ))}
            </div>
      )}

      {tab === "files" && (
        files === null
          ? <div className="muted" style={{fontSize:13,padding:8}}>جارٍ التحميل…</div>
          : files.length === 0
            ? <div className="muted" style={{fontSize:13,padding:8}}>لا توجد مرفقات لهذا المريض.</div>
            : <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:10,maxHeight:460,overflowY:"auto"}}>
                {files.map((f,i)=>(
                  <div key={f.file_id||i} className="card" style={{padding:0,overflow:"hidden",cursor:"pointer"}} onClick={()=>openFile(f)} title={f.original_name||f.file_name||"ملف"}>
                    <PatientFileThumb f={f} isImg={isImg(f)}/>
                    <div style={{padding:"8px 10px",fontSize:11.5,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{f.original_name||f.file_name||"ملف"}</div>
                  </div>
                ))}
              </div>
      )}

      {tab === "diag" && (
        diags === null
          ? <div className="muted" style={{fontSize:13,padding:8}}>جارٍ التحميل…</div>
          : diags.length === 0
            ? <div className="muted" style={{fontSize:13,padding:8}}>لا توجد تشخيصات محفوظة لهذا المريض بعد.</div>
            : <div style={{display:"flex",flexDirection:"column",gap:12,maxHeight:460,overflowY:"auto"}}>
                {diags.map(h => {
                  const d = h.data || {};
                  const rows = fieldRows(d);
                  const when = String(h.created_at || "").replace("T"," ").slice(0,16);
                  const tName = therapistName(h.therapist_id) || h.created_by_name || "";
                  const markers = Array.isArray(d.markers) ? d.markers : [];
                  return (
                    <div key={h.id} className="card" style={{padding:14}}>
                      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:rows.length||markers.length?10:0,flexWrap:"wrap"}}>
                        <div style={{fontSize:13.5,fontWeight:700,color:"var(--ink-900)",flex:1,minWidth:0}}>{d.diagnosis || "تشخيص"}</div>
                        <div className="muted mono" style={{fontSize:11}}>{when}{tName?` · ${tName}`:""}{markers.length?` · ${markers.length} علامة`:""}</div>
                      </div>
                      {rows.length > 0 && (
                        <div style={{display:"flex",flexDirection:"column",gap:6}}>
                          {rows.map(([label,val],i)=>(
                            <div key={i} style={{display:"flex",gap:10,alignItems:"flex-start",flexDirection:"row-reverse",borderBottom:"1px solid var(--ink-100)",paddingBottom:6}}>
                              <div style={{minWidth:130,fontSize:12,fontWeight:600,color:"var(--ink-500)",textAlign:"right"}}>{label}</div>
                              <div style={{flex:1,fontSize:12.5,color:"var(--ink-900)",textAlign:"right",whiteSpace:"pre-wrap"}}>{val}</div>
                            </div>
                          ))}
                        </div>
                      )}
                      {markers.length > 0 && window.BodyDiagramReadOnly && (
                        <div style={{marginTop:12}}>
                          <div style={{fontSize:12,fontWeight:600,color:"var(--ink-500)",textAlign:"right",marginBottom:6}}>مواضع الإصابة ({markers.length})</div>
                          <window.BodyDiagramReadOnly markers={markers}/>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
      )}

      {tab === "sess" && (
        prevSessions.length === 0
          ? <div className="muted" style={{fontSize:13,padding:8}}>لا توجد جلسات سابقة لهذا المريض.</div>
          : <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:460,overflowY:"auto"}}>
              {prevSessions.map(x => {
                const when = String(x.date || x.created_at || "").slice(0,10);
                const painV = x.pain ?? x.pain_score;
                const notes = x.session_notes || x.notes || "";
                return (
                  <div key={x.session_id || x.id} className="card" style={{padding:"10px 14px"}}>
                    <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                      <span className="badge b-violet" style={{fontSize:11}}>جلسة {x.session_number ?? x.session ?? "—"}</span>
                      <span className="mono muted" style={{fontSize:12}}>{when}</span>
                      {painV != null && <span className="muted" style={{fontSize:12}}>· ألم {painV}</span>}
                      {x.therapist && x.therapist !== "—" && <span className="muted" style={{fontSize:12}}>· {x.therapist}</span>}
                    </div>
                    {notes && <div style={{fontSize:12.5,color:"var(--ink-700)",marginTop:6,whiteSpace:"pre-wrap"}}>{notes}</div>}
                  </div>
                );
              })}
            </div>
      )}
    </Modal>
  );
}

// ── PlanEditModal — edit the active treatment plan DURING a session ──
// The therapist can refine goals, exercises, methods, diagnosis, the home
// program and warnings. Saving goes through TreatmentsAPI.update, which
// snapshots the PREVIOUS version into the plan's history server-side — so no
// earlier plan is ever lost. The patient keeps their full plan timeline.
function PlanEditModal({ plan, onClose, onSaved }){
  const [diagnosis, setDiagnosis] = React.useState(plan.diagnosis || "");
  const [bodyPart,  setBodyPart]  = React.useState(plan.body_part || "");
  const [weekly,    setWeekly]    = React.useState(plan.weekly_frequency != null ? String(plan.weekly_frequency) : "");
  const [home,      setHome]      = React.useState(plan.home_instructions || "");
  const [warnings,  setWarnings]  = React.useState(plan.warnings || "");
  const [goals,     setGoals]     = React.useState(() => planGoalsOf(plan));
  const [exercises, setExercises] = React.useState(() => planExercisesOf(plan));
  const [methods,   setMethods]   = React.useState(() => planMethodsOf(plan));
  const [ng, setNg] = React.useState("");
  const [ne, setNe] = React.useState("");
  const [nm, setNm] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  const addGoal = () => { const v = ng.trim(); if (v) { setGoals(g => [...g, { g: v, done:false }]); setNg(""); } };
  const addEx   = () => { const v = ne.trim(); if (v) { setExercises(e => [...e, { name: v, done:false }]); setNe(""); } };
  const addMeth = () => { const v = nm.trim(); if (v && !methods.includes(v)) { setMethods(m => [...m, v]); setNm(""); } };

  async function save(){
    if (!window.TreatmentsAPI || !plan.treatment_id) { onClose(); return; }
    setSaving(true);
    const payload = {
      _change_source: "session",
      diagnosis, body_part: bodyPart,
      home_instructions: home, warnings,
      weekly_frequency: weekly === "" ? "" : String(parseInt(weekly, 10) || 0),
      goals: goals.map(g => ({ g: (g.g || "").trim(), done: !!g.done })).filter(g => g.g),
      exercises: exercises.map(e => ({ name: (e.name || "").trim(), done: !!e.done })).filter(e => e.name),
      methods: methods.map(m => (m || "").trim()).filter(Boolean),
    };
    let res = null;
    try { res = await window.TreatmentsAPI.update(plan.treatment_id, payload); }
    catch (e) { res = { ok:false, error: e.message }; }
    setSaving(false);
    if (res && res.ok === false) {
      window.showToast && window.showToast(res.error || "تعذّر حفظ الخطة", "error");
      return;
    }
    window.dispatchEvent(new CustomEvent("kinetic:treatments-updated"));
    window.showToast && window.showToast("تم حفظ الخطة — وحُفظت النسخة السابقة في السجل", "success");
    let fresh = (res && res.row) || null;
    if (!fresh) { try { fresh = await window.TreatmentsAPI.get(plan.treatment_id); } catch {} }
    onSaved(fresh || { ...plan, ...payload });
  }

  const chip = { display:"inline-flex", alignItems:"center", gap:6, background:"var(--ink-50)",
    border:"1px solid var(--ink-200)", borderRadius:999, padding:"5px 10px", fontSize:12.5 };
  const xbtn = { border:"none", background:"transparent", cursor:"pointer", color:"var(--ink-500)", display:"flex", padding:0 };

  return (
    <Modal open onClose={onClose} title="تعديل خطة العلاج" width={620}
      footer={<>
        <button className="btn btn-secondary" onClick={onClose} disabled={saving}>إلغاء</button>
        <button className="btn btn-blue" onClick={save} disabled={saving}><I.Check size={13}/> {saving ? "جارٍ الحفظ…" : "حفظ الخطة"}</button>
      </>}>
      <div className="muted" style={{fontSize:12.5, marginBottom:14}}>
        أي تعديل هنا يُحفظ على خطة المريض، مع الاحتفاظ بالنسخة السابقة كاملةً في «سجل الخطة». لا يُحذف أي شيء من التاريخ.
      </div>

      <div className="rgrid c-sm" style={{"--gtc":"repeat(2,1fr)", gap:14, marginBottom:14}}>
        <Field label="التشخيص">
          <input className="input" value={diagnosis} onChange={e=>setDiagnosis(e.target.value)} placeholder="التشخيص"/>
        </Field>
        <Field label="المنطقة / العضو">
          <input className="input" value={bodyPart} onChange={e=>setBodyPart(e.target.value)} placeholder="مثال: الكتف الأيمن"/>
        </Field>
        <Field label="التكرار الأسبوعي">
          <input className="input" type="number" min="0" value={weekly} onChange={e=>setWeekly(e.target.value)} placeholder="عدد الجلسات/أسبوع"/>
        </Field>
      </div>

      {/* Goals */}
      <div style={{marginBottom:14}}>
        <div className="label" style={{marginBottom:6}}>أهداف العلاج</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:8}}>
          {goals.length === 0 && <span className="muted" style={{fontSize:12.5}}>لا أهداف — أضِف هدفًا بالأسفل.</span>}
          {goals.map((g,i)=>(
            <span key={i} style={chip}>{g.g}
              <button style={xbtn} onClick={()=>setGoals(arr=>arr.filter((_,idx)=>idx!==i))}><I.X size={12}/></button>
            </span>
          ))}
        </div>
        <div style={{display:"flex",gap:8}}>
          <input className="input" value={ng} onChange={e=>setNg(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();addGoal();}}} placeholder="هدف جديد…"/>
          <button className="btn btn-secondary" onClick={addGoal} style={{whiteSpace:"nowrap"}}><I.Plus size={13}/> إضافة</button>
        </div>
      </div>

      {/* Exercises */}
      <div style={{marginBottom:14}}>
        <div className="label" style={{marginBottom:6}}>التمارين</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:8}}>
          {exercises.length === 0 && <span className="muted" style={{fontSize:12.5}}>لا تمارين — أضِف تمرينًا بالأسفل.</span>}
          {exercises.map((x,i)=>(
            <span key={i} style={chip}>{x.name}
              <button style={xbtn} onClick={()=>setExercises(arr=>arr.filter((_,idx)=>idx!==i))}><I.X size={12}/></button>
            </span>
          ))}
        </div>
        <div style={{display:"flex",gap:8}}>
          <input className="input" value={ne} onChange={e=>setNe(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();addEx();}}} placeholder="تمرين جديد…"/>
          <button className="btn btn-secondary" onClick={addEx} style={{whiteSpace:"nowrap"}}><I.Plus size={13}/> إضافة</button>
        </div>
      </div>

      {/* Methods */}
      <div style={{marginBottom:14}}>
        <div className="label" style={{marginBottom:6}}>طرق العلاج</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:8}}>
          {methods.length === 0 && <span className="muted" style={{fontSize:12.5}}>لا طرق محددة.</span>}
          {methods.map((m,i)=>(
            <span key={i} style={chip}>{m}
              <button style={xbtn} onClick={()=>setMethods(arr=>arr.filter((_,idx)=>idx!==i))}><I.X size={12}/></button>
            </span>
          ))}
        </div>
        <div style={{display:"flex",gap:8}}>
          <input className="input" value={nm} onChange={e=>setNm(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();addMeth();}}} placeholder="طريقة علاج…"/>
          <button className="btn btn-secondary" onClick={addMeth} style={{whiteSpace:"nowrap"}}><I.Plus size={13}/> إضافة</button>
        </div>
      </div>

      <div className="rgrid c-sm" style={{"--gtc":"1fr", gap:14}}>
        <Field label="البرنامج المنزلي">
          <textarea className="input" style={{height:70,resize:"vertical"}} value={home} onChange={e=>setHome(e.target.value)} placeholder="تعليمات التمارين المنزلية…"/>
        </Field>
        <Field label="تحذيرات / موانع">
          <textarea className="input" style={{height:60,resize:"vertical"}} value={warnings} onChange={e=>setWarnings(e.target.value)} placeholder="أي تحذيرات أو موانع…"/>
        </Field>
      </div>
    </Modal>
  );
}

// ── PlanHistoryModal — the plan's full revision timeline (سجل الخطة) ──
// Lists every previous version of the plan (newest first): who edited it, when,
// and a readable snapshot of what it held before that edit. Read-only — history
// is never changed.
function PlanHistoryModal({ plan, onClose }){
  const [rows, setRows] = React.useState(null);
  const [openId, setOpenId] = React.useState(null);
  React.useEffect(()=>{
    let on = true;
    (async()=>{
      if (!window.TreatmentsAPI || !window.TreatmentsAPI.revisions || !plan.treatment_id) { setRows([]); return; }
      let r = null;
      try { r = await window.TreatmentsAPI.revisions(plan.treatment_id); } catch {}
      if (on) setRows((r && r.rows) || []);
    })();
    return ()=>{ on = false; };
  }, [plan.treatment_id]);

  const fmtWhen = (d)=>{ try { return new Date(d).toLocaleString("ar-EG-u-nu-latn"); } catch { return String(d||""); } };
  const srcLabel = (s)=> s === "session" ? "من الجلسة" : s === "plan" ? "من شاشة التشخيص" : "تعديل";

  return (
    <Modal open onClose={onClose} title="سجل خطة العلاج" width={600}
      footer={<button className="btn btn-secondary" onClick={onClose}>إغلاق</button>}>
      <div className="muted" style={{fontSize:12.5, marginBottom:14}}>
        كل نسخة سابقة من الخطة محفوظة هنا بتاريخها ومن قام بالتعديل — النسخة الحالية تظهر في بطاقة الخطة بالأعلى.
      </div>
      {rows == null ? (
        <div className="muted" style={{fontSize:13, padding:"24px 0", textAlign:"center"}}>جارٍ تحميل السجل…</div>
      ) : rows.length === 0 ? (
        <div className="muted" style={{fontSize:13, padding:"24px 0", textAlign:"center"}}>لا تعديلات سابقة — هذه أول نسخة من الخطة.</div>
      ) : (
        <div style={{display:"flex", flexDirection:"column", gap:10, maxHeight:420, overflowY:"auto"}}>
          {rows.map(r=>{
            const snap = r.snapshot || {};
            const g = planGoalsOf(snap), ex = planExercisesOf(snap), me = planMethodsOf(snap);
            const open = openId === r.revision_id;
            return (
              <div key={r.revision_id} style={{border:"1px solid var(--ink-200)", borderRadius:12, overflow:"hidden"}}>
                <button onClick={()=>setOpenId(open ? null : r.revision_id)}
                  style={{width:"100%", display:"flex", alignItems:"center", gap:10, padding:"10px 12px", background:"var(--ink-50)", border:"none", cursor:"pointer", textAlign:"right"}}>
                  <span className="badge b-blue">نسخة {r.version_num}</span>
                  <div style={{flex:1, minWidth:0}}>
                    <div style={{fontSize:12.5, fontWeight:500}}>{r.edited_by_name || "—"} · {srcLabel(r.change_source)}</div>
                    <div className="muted" style={{fontSize:11}}>{fmtWhen(r.edited_at)}</div>
                  </div>
                  <I.Chevron size={14}/>
                </button>
                {open && (
                  <div style={{padding:"12px 14px", fontSize:12.5, lineHeight:1.7, display:"flex", flexDirection:"column", gap:6}}>
                    <div><span className="muted">التشخيص: </span>{snap.diagnosis || "—"}</div>
                    {snap.body_part && <div><span className="muted">المنطقة: </span>{snap.body_part}</div>}
                    <div><span className="muted">الأهداف: </span>{g.length ? g.map(x=>x.g).join("، ") : "—"}</div>
                    <div><span className="muted">التمارين: </span>{ex.length ? ex.map(x=>x.name).join("، ") : "—"}</div>
                    <div><span className="muted">طرق العلاج: </span>{me.length ? me.join("، ") : "—"}</div>
                    {snap.home_instructions && <div><span className="muted">البرنامج المنزلي: </span>{snap.home_instructions}</div>}
                    {snap.warnings && <div style={{color:"var(--red)"}}><span className="muted">تحذيرات: </span>{snap.warnings}</div>}
                    {snap.weekly_frequency != null && snap.weekly_frequency !== "" && <div><span className="muted">التكرار: </span>{snap.weekly_frequency}/أسبوع</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

// ── SubstituteModal (نيابة) ────────────────────────────────────
// Admin / reception tool: when a therapist is absent for the day, reassign
// their TODAY bookings to a covering therapist — for today only. The
// patient's primary therapist (on the patient record / plan) is untouched,
// so they continue with their own therapist on other days. The covering
// therapist then sees the patient under "جلسات اليوم" and records their own
// diagnosis / notes when they start the session.
function SubstituteModal({ onClose }){
  window.useDataVersion && window.useDataVersion();
  const todayIso = new Date().toISOString().slice(0,10);
  const therapists = (DATA.therapists || []).filter(t => t.active !== false);
  const [absentId, setAbsentId] = React.useState("");
  const [subId, setSubId] = React.useState("");
  const [busy, setBusy] = React.useState("");

  const absent = therapists.find(t => t.id === absentId);
  const sub = therapists.find(t => t.id === subId);

  const DEAD = new Set(["متاح","ملغي","ملغى","cancelled","مكتمل"]);
  const bookings = !absentId ? [] : (DATA.appts || []).filter(a => {
    if (String(a.date||"").slice(0,10) !== todayIso) return false;
    if (DEAD.has(a.status)) return false;
    return (a.therapist_id === absentId) || (absent && a.th === absent.name);
  });

  async function transfer(a){
    if (!sub) { window.showToast && window.showToast("اختر الأخصائي النائب", "error"); return; }
    setBusy(a.booking_id || a.id);
    try {
      await window.KineticData.upsert("appts", {
        booking_id: a.booking_id || a.id,
        patient_id: a.patient_id || a.pid || null,
        therapist_id: sub.id,
        th: sub.name,
        notes: ((a.notes || "") + ` [نيابة: ${sub.name} عن ${absent ? absent.name : ""} — ${todayIso}]`).trim(),
      });
      window.showToast && window.showToast(`تم تحويل ${a.patient || "المريض"} إلى ${sub.name} اليوم`, "success");
    } catch (e) {
      console.warn("substitute transfer failed", e);
      window.showToast && window.showToast("تعذّر التحويل", "error");
    } finally { setBusy(""); }
  }
  async function transferAll(){ for (const a of bookings.slice()) { await transfer(a); } }

  return (
    <Modal open onClose={onClose} title="نيابة عن أخصائي غائب" width={560}
      footer={<>
        <button className="btn btn-secondary" onClick={onClose}>إغلاق</button>
        {bookings.length > 0 && sub && <button className="btn btn-blue" onClick={transferAll}><I.Users size={13}/> تحويل الكل إلى {sub.name}</button>}
      </>}>
      <div className="muted" style={{fontSize:12.5,marginBottom:14}}>
        حوّل مواعيد اليوم للأخصائي الغائب إلى أخصائي نائب — لهذا اليوم فقط. يبقى المريض مرتبطًا بأخصائيه الأساسي في باقي الأيام.
      </div>
      <div className="rgrid c-sm" style={{"--gtc":"repeat(2,1fr)",gap:14,marginBottom:16}}>
        <Field label="الأخصائي الغائب" required>
          <select className="input" value={absentId} onChange={e=>setAbsentId(e.target.value)}>
            <option value="">— اختر —</option>
            {therapists.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="الأخصائي النائب" required>
          <select className="input" value={subId} onChange={e=>setSubId(e.target.value)}>
            <option value="">— اختر —</option>
            {therapists.filter(t=>t.id!==absentId).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
      </div>
      {absentId && (
        bookings.length === 0
          ? <div className="muted" style={{fontSize:13,padding:"16px 0",textAlign:"center"}}>لا مواعيد اليوم لهذا الأخصائي.</div>
          : <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:320,overflowY:"auto"}}>
              <div className="label" style={{marginBottom:0}}>مواعيد اليوم ({bookings.length})</div>
              {bookings.map(a=>(
                <div key={a.booking_id||a.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:12}}>
                  <div className="av md">{initials2(a.patient)}</div>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13,fontWeight:500}}>{a.patient || "—"}</div>
                    <div className="muted" style={{fontSize:11.5}}><span className="mono">{a.time||""}</span>{a.type?` · ${a.type}`:""}</div>
                  </div>
                  <button className="btn btn-blue" style={{fontSize:12,padding:"7px 12px"}} disabled={!sub || busy===(a.booking_id||a.id)} onClick={()=>transfer(a)}>
                    {busy===(a.booking_id||a.id) ? "تحويل…" : "تحويل"}
                  </button>
                </div>
              ))}
            </div>
      )}
    </Modal>
  );
}

Object.assign(window, { ConcurrentSessions, SessionDetail, SubstituteModal, PatientFileModal });
