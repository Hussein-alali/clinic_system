

// ===== src/roles.jsx =====
// Role identity, navigation visibility, data scoping, and per-role home dashboards.
// Each "job" (مدير / موظف استقبال / طبيب / الأخصائي) gets its OWN landing,
// OWN sidebar, and sees ONLY its OWN data.

// ── Identity per role ──────────────────────────────────────────
// `match` is the name as it appears in DATA (dr / th fields) so we can scope.
const ROLE_PROFILES = {
  "مدير":          { name:"أمير",            email:"amir@kinetic.eg",   match:null,             color:"#7BBDE8", title:"مدير الفرع" },
  "موظف استقبال":  { name:"دينا فؤاد",       email:"dina@kinetic.eg",   match:null,             color:"#3FA984", title:"مكتب الاستقبال" },
  "طبيب":          { name:"د. ياسمين عادل",  email:"yasmin@kinetic.eg", match:"د. ياسمين عادل", color:"#7E6BD3", title:"أخصائي تأهيل" },
  "الأخصائي":       { name:"كريم صالح",       email:"karim@kinetic.eg",  match:"كريم صالح",       color:"#7BBDE8", title:"أخصائي علاج طبيعي" },
};

// ── Navigation routes ──────────────────────────────────────────
// Which routes each role may reach (also drives sidebar visibility).
const ROLE_ROUTES = {
  "مدير":          ["dashboard","patients","appointments","treatments","sessions","payments","packages","campaigns","reports","settings"],
  "موظف استقبال":  ["dashboard","appointments","patients","payments","reports"],
  "طبيب":          ["dashboard","patients","appointments","treatments","sessions","reports","settings"],
  "الأخصائي":       ["dashboard","sessions","patients"],
};

// Tailored label for each role's home tab.
const ROLE_DASH_LABEL = {
  "مدير":"لوحة التحكم", "موظف استقبال":"لوحة الاستقبال", "طبيب":"يومي الإكلينيكي", "الأخصائي":"جدول يومي",
};

const ROLE_DEFAULT = {
  "مدير":"dashboard", "موظف استقبال":"dashboard", "طبيب":"dashboard", "الأخصائي":"dashboard",
};

function roleScope(role){
  return ({"مدير":"all","موظف استقبال":"reception","طبيب":"doctor","الأخصائي":"therapist"})[role] || "none";
}
function roleDefaultRoute(role){ return ROLE_DEFAULT[role] || "dashboard"; }
function roleAllows(role, route){
  // Admin-defined custom sections (prefix "custom:") are always allowed for admin.
  if (typeof route === "string" && route.startsWith("custom:")) return role === "مدير";
  const a = ROLE_ROUTES[role];
  // Default-deny: unknown role or missing route list = no access. This is
  // client-side UX only — server RLS is the real enforcement — but it stops
  // a mistyped role from silently unlocking everything.
  if (!Array.isArray(a)) return false;
  return a.includes(route);
}

// ── Data scoping (reads window.ME, set by App) ─────────────────
// These are DEFENCE-IN-DEPTH UX filters. They hide rows from a role's UI
// but do NOT enforce access — real enforcement lives in Supabase RLS.
//
// `me.match` is the logged-in clinician's own name (set from the staff
// record at sign-in, not a fixed profile). We match on name OR the
// resolved therapist_id so the filter works for real production accounts,
// not just the demo personas.
function myName(){ const me = window.ME; return me ? (me.match || me.name || "") : ""; }
// The logged-in therapist's own gender ("M"/"F"), used to restrict their
// access to same-gender patients. null when unknown (then no gender filter).
function myTherapistRow(){
  const nm = myName();
  const uid = window.ME && window.ME.id;
  return (DATA.therapists || []).find(x =>
    (nm && x.name === nm) || (uid && x.auth_uid && x.auth_uid === uid)) || null;
}
function myTherapistGender(){
  const t = myTherapistRow();
  return t && (t.gender === "M" || t.gender === "F") ? t.gender : null;
}
// A male therapist sees only male patients, a female therapist only female
// patients. When the therapist's gender isn't set yet, nothing is filtered
// (the owner is warned in Settings to set it — it's required there).
function sameGenderPatient(p, g){ return !g || p.gender === g; }
function scopePatients(list){
  const me = window.ME;
  if (!me || me.scope==="all" || me.scope==="reception") return list;
  const nm = myName();
  if (me.scope==="doctor")    return list.filter(p=>p.dr===nm);
  // A therapist sees EVERY patient of their own gender — visibility is by
  // gender, not by case assignment, so they aren't limited to patients booked
  // specifically with them.
  if (me.scope==="therapist") {
    const g = myTherapistGender();
    return list.filter(p=>sameGenderPatient(p, g));
  }
  return list;
}
function scopeAppts(list){
  const me = window.ME;
  if (!me || me.scope==="all" || me.scope==="reception") return list;
  const nm = myName();
  if (me.scope==="doctor")    return list.filter(a=>a.dr===nm);
  // Match the patient visibility rule: a therapist sees the appointments of
  // every same-gender patient (not only those booked with them).
  if (me.scope==="therapist") {
    const g = myTherapistGender();
    if (!g) return list;
    const byId = {};
    (DATA.patients || []).forEach(p => { byId[p.patient_id || p.id] = p; });
    return list.filter(a => { const p = byId[a.patient_id || a.pid]; return p && p.gender === g; });
  }
  return list;
}
function scopeTherapists(list){
  const me = window.ME;
  if (me && me.scope==="therapist") return list.filter(t=>t.name===myName());
  return list;
}
// Therapists a user may see LISTED (e.g. the session-log filter dropdown): a
// therapist sees only same-gender colleagues (and themselves); reception/admin
// see all. When the therapist's own gender isn't set, nothing is filtered.
function scopeTherapistList(list){
  const me = window.ME;
  if (!me || me.scope==="all" || me.scope==="reception") return list;
  if (me.scope==="therapist") {
    const g = myTherapistGender();
    if (!g) return list;
    return list.filter(t => t.gender === g);
  }
  return list;
}
// Payments: gate by the caller's visible patient set. Doctor/therapist only
// see invoices for patients on their caseload.
function scopePayments(list){
  const me = window.ME;
  if (!me || me.scope==="all" || me.scope==="reception") return list;
  const patients = scopePatients(DATA.patients || []);
  const allowedNames = new Set(patients.map(p=>p.name));
  const allowedIds   = new Set(patients.map(p=>p.id || p.patient_id));
  return list.filter(v => {
    if (v.patient_id && allowedIds.has(v.patient_id)) return true;
    if (v.pid && allowedIds.has(v.pid)) return true;
    if (v.patient && allowedNames.has(v.patient)) return true;
    return false;
  });
}
// Treatment-session log: gate by the caller's visible patient set, so a
// therapist only sees session records for same-gender patients (not their
// colleagues' sessions for the other gender). Reception/admin see everything.
function scopeSessions(list){
  const me = window.ME;
  if (!me || me.scope==="all" || me.scope==="reception") return list;
  const patients = scopePatients(DATA.patients || []);
  const allowedNames = new Set(patients.map(p=>p.name));
  const allowedIds   = new Set(patients.map(p=>p.id || p.patient_id));
  return list.filter(s => {
    if (s.patient_id && allowedIds.has(s.patient_id)) return true;
    if (s.pid && allowedIds.has(s.pid)) return true;
    if (s.patient && allowedNames.has(s.patient)) return true;
    return false;
  });
}

// Empty-name safe: filter falsy pieces before taking initial characters so
// double-spaces don't produce "undefined" strings.
const initialsOf = (n)=> (n||"")
  .replace("د. ","")
  .split(" ")
  .filter(Boolean)
  .map(x => x[0] || "")
  .join("")
  .slice(0,2);

Object.assign(window, {
  ROLE_PROFILES, ROLE_ROUTES, ROLE_DASH_LABEL, ROLE_DEFAULT,
  roleScope, roleDefaultRoute, roleAllows,
  scopePatients, scopeAppts, scopeTherapists, scopePayments, scopeSessions,
  scopeTherapistList, initialsOf,
});


// ── Shared bits for role homes ─────────────────────────────────
function HomeHeader({ kicker, title, sub, right }){
  return (
    <div style={{display:"flex",alignItems:"flex-end",justifyContent:"space-between",marginBottom:22,gap:16,flexWrap:"wrap"}}>
      <div>
        <div className="crumb"><span>الرئيسية</span><I.Chevron size={11}/><span>{kicker}</span></div>
        <div className="h1">{title}</div>
        <div className="muted" style={{fontSize:13.5,marginTop:4}}>{sub}</div>
      </div>
      {right && <div style={{display:"flex",gap:10,alignItems:"center"}}>{right}</div>}
    </div>
  );
}

function ApptRow({ a, right }){
  return (
    <div style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:12,background:a.status==="قيد التنفيذ"?"var(--blue-50)":"#fff"}}>
      <div style={{textAlign:"center",minWidth:48}}>
        <div className="mono" style={{fontSize:13,fontWeight:600}}>{a.time}</div>
        <div className="mono" style={{fontSize:10,color:"var(--ink-400)"}}>{a.dur}m</div>
      </div>
      <div style={{width:1,height:30,background:"var(--ink-200)"}}/>
      <div style={{flex:1,minWidth:0}}>
        <div style={{fontSize:13,fontWeight:500,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{a.patient}</div>
        <div style={{fontSize:11.5,color:"var(--ink-500)"}}>{a.room} · {a.type || "—"}</div>
      </div>
      {right ? right : <ApptBadge s={a.status}/>}
    </div>
  );
}


// ════════════════════════════════════════════════════════════════
// RECEPTIONIST — front desk: today's flow, check-ins, daily cash
// ════════════════════════════════════════════════════════════════
// Clinic payment / expense methods — shared across the expense modal, the
// registration payment step, and the financial reports.
const PAYMENT_METHODS = ["كاش","فودافون كاش","انستاباي","تحويل بنكي","فيزا"];
window.PAYMENT_METHODS = PAYMENT_METHODS;

// ════════════════════════════════════════════════════════════════
// Expense capture — clinic-wide outgoings (التزامات / مشتريات) added
// by doctors and receptionists from their dashboard. Simple by design:
// amount + the item bought + method. Feeds "إجمالي المصروفات" in reports.
// ════════════════════════════════════════════════════════════════
function ExpenseModal({ onClose, onSaved, expense }){
  const editing = !!(expense && (expense.expense_id || expense.id));
  const [amount, setAmount] = React.useState(editing ? String(expense.amount ?? "") : "");
  const [item, setItem]     = React.useState(editing ? (expense.item || "") : "");
  const [method, setMethod] = React.useState(editing ? (expense.method || PAYMENT_METHODS[0]) : PAYMENT_METHODS[0]);
  const [date, setDate]     = React.useState(editing ? String(expense.date || "").slice(0,10) : new Date().toISOString().slice(0,10));
  const [saving, setSaving] = React.useState(false);

  async function save(){
    const amt = Number(amount);
    if (!(amt > 0)) { window.showToast && window.showToast("أدخل مبلغًا صحيحًا", "error"); return; }
    if (!item.trim()) { window.showToast && window.showToast("اكتب الشيء المشترى أو الالتزام", "error"); return; }
    const me = window.ME || {};
    setSaving(true);
    try {
      if (editing) {
        // Preserve identity + creator; update only the editable fields.
        await window.KineticData.upsert("expenses", {
          expense_id: expense.expense_id || expense.id,
          amount: amt, item: item.trim(), method, date,
          status: expense.status || "active",
        });
        window.showToast && window.showToast("تم تعديل المصروف", "success");
      } else {
        await window.KineticData.upsert("expenses", {
          expense_id: "EXP-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,5),
          amount: amt,
          item: item.trim(),
          method,
          date,
          created_by: me.auth_uid || me.id || null,
          created_by_name: me.name || me.email || "—",
          status: "active",
          created_at: new Date().toISOString(),
        });
        window.showToast && window.showToast("تم تسجيل المصروف", "success");
      }
      onSaved && onSaved();
      onClose && onClose();
    } catch (e) {
      console.warn("save expense failed", e);
      window.showToast && window.showToast("تعذّر حفظ المصروف", "error");
    } finally { setSaving(false); }
  }

  return (
    <Modal open onClose={onClose} title={editing ? "تعديل المصروفات" : "تسجيل المصروفات"} width={460}
      footer={<>
        <button className="btn btn-secondary" onClick={onClose}>إلغاء</button>
        <button className="btn btn-blue" onClick={save} disabled={saving}><I.Check size={13}/> {editing ? "حفظ التعديل" : "حفظ المصروف"}</button>
      </>}>
      <div className="rgrid c-sm" style={{"--gtc":"repeat(2,1fr)",gap:14}}>
        <Field label="المبلغ (ج.م)" required><input className="input" type="number" min="0" placeholder="0" value={amount} onChange={e=>setAmount(e.target.value)} autoFocus/></Field>
        <Field label="التاريخ"><input className="input" type="date" value={date} onChange={e=>setDate(e.target.value)}/></Field>
        <Field label="الشيء المشترى / الالتزام" required span={2}><input className="input" placeholder="مثال: أدوات مكتبية، صيانة جهاز…" value={item} onChange={e=>setItem(e.target.value)}/></Field>
        <Field label="طريقة الدفع" span={2}>
          <select className="input" value={method} onChange={e=>setMethod(e.target.value)}>
            {PAYMENT_METHODS.map(m=> <option key={m} value={m}>{m}</option>)}
          </select>
        </Field>
      </div>
    </Modal>
  );
}
window.ExpenseModal = ExpenseModal;

// ── IncomeModal (واردات) — manual income entry for the financial reports ──
// Income is fully manual: the finance person records each income entry here.
// An entry carries the full "session detail" (patient, provider, session #,
// package/amount, paid, remaining, method, session count) and shows up as a
// row in the تفاصيل الجلسات table in the reports. Writes to manual_income.
function IncomeModal({ onClose, onSaved, income }){
  const editing = !!(income && (income.income_id || income.id));
  const DATA = window.DATA || {};
  const packages = (DATA.packages || []).filter(p => p.active !== false);
  const providerNames = Array.from(new Set([
    ...(DATA.doctors || []).map(d => d.name),
    ...(DATA.therapists || []).map(t => t.name),
  ].filter(Boolean)));

  // Patient (search bar) ─────────────────────────────────────
  const [patient, setPatient] = React.useState(
    editing && income.patient_id
      ? { patient_id: income.patient_id, id: income.patient_id, name: income.patient_name || income.patient || "—" }
      : null
  );
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState([]);
  const [searching, setSearching] = React.useState(false);

  // Session-detail fields ────────────────────────────────────
  const [provider, setProvider] = React.useState(editing ? (income.provider || "") : "");
  const [sessionNo, setSessionNo] = React.useState(editing && income.session_number != null ? String(income.session_number) : "");
  // Multiple packages can be chosen at once; package_id stores them
  // comma-joined. amount + session counts become the sum (still editable).
  const [packageIds, setPackageIds] = React.useState(
    editing && income.package_id
      ? String(income.package_id).split(",").map(s => s.trim()).filter(Boolean)
      : []
  );
  const [packageName, setPackageName] = React.useState(editing ? (income.package_name || "") : "");
  const [pkgSessions, setPkgSessions] = React.useState(editing && income.package_sessions != null ? String(income.package_sessions) : "");
  const [amount, setAmount] = React.useState(editing ? String(income.amount ?? "") : "");
  const [paid, setPaid]     = React.useState(editing ? String(income.paid ?? income.amount ?? "") : "");
  const [sessionsCount, setSessionsCount] = React.useState(editing && income.sessions_count != null ? String(income.sessions_count) : "");
  const [method, setMethod] = React.useState(editing ? (income.method || PAYMENT_METHODS[0]) : PAYMENT_METHODS[0]);
  const [date, setDate]     = React.useState(editing ? String(income.date || "").slice(0,10) : new Date().toISOString().slice(0,10));
  const [saving, setSaving] = React.useState(false);
  // «من وين تعرّف علينا» lives on the patient record; null = not touched here.
  const [sourcePick, setSourcePick] = React.useState(null);

  // Debounced patient search.
  React.useEffect(() => {
    if (patient) return;
    if (!query.trim()) { setResults([]); return; }
    let cancelled = false; setSearching(true);
    const t = setTimeout(async () => {
      try {
        const r = await (window.QuickPay && window.QuickPay.searchPatients(query));
        if (!cancelled) setResults(r || []);
      } finally { if (!cancelled) setSearching(false); }
    }, 180);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, patient]);

  // Toggling packages fills amount + session counts with the SUM of the
  // selected packages (still editable after).
  function togglePackage(id) {
    const key = String(id);
    const has = packageIds.includes(key);
    const next = has ? packageIds.filter(x => x !== key) : [...packageIds, key];
    setPackageIds(next);

    const findPkg = x => packages.find(p => String(p.id) === x);
    const sumSessions = ids => ids.map(findPkg).filter(Boolean).reduce((s, p) => s + (Number(p.sessions) || 0), 0);

    const chosen = next.map(findPkg).filter(Boolean);
    const totalPrice = chosen.reduce((s, p) => s + (Number(p.price) || 0), 0);
    const totalSessions = sumSessions(next);
    const prevTotalSessions = sumSessions(packageIds);  // before this toggle

    setPackageName(chosen.map(p => p.name).join(" + "));
    setPkgSessions(chosen.length ? String(totalSessions) : "");
    if (chosen.length) {
      setAmount(String(totalPrice));
      // Keep عدد الجلسات in sync with the package total UNLESS the user
      // has typed their own value (i.e. it no longer equals the previous
      // auto-filled total).
      if (sessionsCount === "" || sessionsCount === "0" || sessionsCount === String(prevTotalSessions)) {
        setSessionsCount(String(totalSessions));
      }
    }
  }

  const amt = Number(amount) || 0;
  const paidN = Number(paid) || 0;
  // What the patient owed before this entry, and after saving it.
  const pid = patient && (patient.patient_id || patient.id);
  const before = pid
    ? ((patientDues(editing ? (income.income_id || income.id) : null).patients[String(pid)] || {}).remaining || 0)
    : 0;
  const remaining = Math.max(0, before + amt - paidN);
  const canSave = !!patient && (amt > 0 || paidN > 0);
  const savedSource = pid
    ? (((DATA.patients || []).find(p => (p.patient_id || p.id) === pid) || patient).source || "")
    : "";
  const source = sourcePick ?? savedSource;
  const sourceOptions = Array.from(new Set([...(window.PATIENT_SOURCES || []), savedSource].filter(Boolean)));

  function startSettlement() {
    setPackageIds([]); setPackageName(""); setPkgSessions(""); setSessionsCount("");
    setAmount("0"); setPaid(String(before));
  }

  async function save(){
    if (!patient) { window.showToast && window.showToast("اختر المريض أولًا", "error"); return; }
    if (!(amt > 0 || paidN > 0)) { window.showToast && window.showToast("أدخل مبلغًا صحيحًا", "error"); return; }
    const me = window.ME || {};
    const payload = {
      patient_id: patient.patient_id || patient.id,
      patient_name: patient.name || "—",
      provider: provider || "—",
      session_number: sessionNo === "" ? null : Math.max(0, Math.floor(Number(sessionNo) || 0)),
      package_id: packageIds.length ? packageIds.join(",") : null,
      package_name: packageName || (amt > 0 ? "" : "سداد مستحقات"),
      package_sessions: pkgSessions === "" ? null : Math.max(0, Math.floor(Number(pkgSessions) || 0)),
      amount: amt,
      paid: paidN,
      sessions_count: sessionsCount === "" ? 0 : Math.max(0, Math.floor(Number(sessionsCount) || 0)),
      item: packageName || (amt > 0 ? "دفعة" : "سداد مستحقات"),
      method, date,
    };
    setSaving(true);
    try {
      let res;
      if (editing) {
        res = await window.KineticData.upsert("manualIncome", {
          income_id: income.income_id || income.id,
          ...payload,
          status: income.status || "active",
        });
      } else {
        res = await window.KineticData.upsert("manualIncome", {
          income_id: "INC-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,5),
          ...payload,
          created_by: me.auth_uid || me.id || null,
          created_by_name: me.name || me.email || "—",
          status: "active",
          created_at: new Date().toISOString(),
        });
      }
      if (res && res._ok === false) {
        window.showToast && window.showToast("تعذّر حفظ الواردات: " + (res._error || ""), "error");
        return;
      }
      window.showToast && window.showToast(editing ? "تم تعديل الواردات" : "تم تسجيل الواردات", "success");
      if (source && source !== savedSource && !(await window.setPatientSource(payload.patient_id, source))) {
        window.showToast && window.showToast("تم حفظ الواردات، لكن تعذّر حفظ مصدر المعرفة", "error");
      }
      onSaved && onSaved();
      onClose && onClose();
    } catch (e) {
      console.warn("save income failed", e);
      window.showToast && window.showToast("تعذّر حفظ الواردات", "error");
    } finally { setSaving(false); }
  }

  return (
    <Modal open onClose={onClose} title={editing ? "تعديل الواردات" : "تسجيل الواردات"} width={560}
      footer={<>
        <button className="btn btn-secondary" onClick={onClose}>إلغاء</button>
        <button className="btn btn-blue" onClick={save} disabled={saving || !canSave}><I.Check size={13}/> {editing ? "حفظ التعديل" : "حفظ الواردات"}</button>
      </>}>
      <div style={{display:"flex",flexDirection:"column",gap:14}}>
        {/* Patient search / chip */}
        {!patient ? (
          <div>
            <div className="label" style={{marginBottom:6}}>المريض</div>
            <div style={{position:"relative"}}>
              <I.Search size={14} style={{position:"absolute",right:11,top:"50%",transform:"translateY(-50%)",color:"var(--ink-400)"}}/>
              <input className="input" autoFocus placeholder="ابحث عن المريض بالاسم أو الهاتف…" value={query}
                onChange={e=>setQuery(e.target.value)} style={{paddingRight:32}}/>
            </div>
            {searching && <div className="muted" style={{fontSize:12,marginTop:6}}>جارٍ البحث…</div>}
            {results.length > 0 && (
              <div className="card" style={{marginTop:6,maxHeight:180,overflowY:"auto",padding:4}}>
                {results.map(r=>(
                  <button key={r.patient_id||r.id} className="btn btn-ghost" style={{width:"100%",justifyContent:"flex-start",textAlign:"start"}}
                    onClick={()=>{ setPatient(r); setSourcePick(null); setResults([]); setQuery(""); }}>
                    <span style={{fontWeight:500}}>{r.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 12px",background:"var(--blue-50)",border:"1px solid var(--blue-100)",borderRadius:10}}>
            <div style={{fontWeight:600}}>{patient.name}</div>
            <button className="btn btn-secondary" style={{fontSize:12}} onClick={()=>{ setPatient(null); setSourcePick(null); setQuery(""); }}>مريض آخر</button>
          </div>
        )}

        {before > 0 && (
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",padding:"10px 12px",border:"1px solid var(--ink-200)",borderRadius:10}}>
            <div>المستحق على المريض: <span className="mono" style={{fontWeight:600,color:"var(--red)"}}>{before.toLocaleString("en-US")} ج.م</span></div>
            <button type="button" className="btn btn-secondary" style={{fontSize:12}} onClick={startSettlement}>سداد المستحق</button>
          </div>
        )}

        <div className="rgrid c-sm" style={{"--gtc":"repeat(2,1fr)",gap:14}}>
          <Field label="الأخصائي / الطبيب">
            <select className="input" value={provider} onChange={e=>setProvider(e.target.value)}>
              <option value="">— اختر —</option>
              {providerNames.map(n=> <option key={n} value={n}>{n}</option>)}
            </select>
          </Field>
          <Field label="رقم الجلسة"><input className="input" type="number" min="0" placeholder="—" value={sessionNo} onChange={e=>setSessionNo(e.target.value)}/></Field>

          <Field label="من وين تعرّف علينا؟" span={2} hint="يُحفظ في ملف المريض">
            <select className="input" value={source} disabled={!patient} onChange={e=>setSourcePick(e.target.value)}>
              <option value="">— اختر المصدر —</option>
              {sourceOptions.map(s=> <option key={s} value={s}>{s}</option>)}
            </select>
          </Field>

          <Field label="الباقات (يمكن اختيار أكثر من واحدة)" span={2}>
            <div className="card" style={{maxHeight:168,overflowY:"auto",padding:6,display:"flex",flexDirection:"column",gap:4}}>
              {packages.length === 0 && <div className="muted" style={{fontSize:12,padding:6}}>لا توجد باقات مفعّلة</div>}
              {packages.map(p=>{
                const on = packageIds.includes(String(p.id));
                return (
                  <label key={p.id} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 8px",borderRadius:8,cursor:"pointer",
                    background:on?"var(--blue-50)":"transparent",border:"1px solid "+(on?"var(--blue-100)":"transparent")}}>
                    <input type="checkbox" checked={on} onChange={()=>togglePackage(p.id)}/>
                    <span style={{flex:1,fontWeight:on?600:500}}>{p.name}</span>
                    <span className="mono muted" style={{fontSize:12,whiteSpace:"nowrap"}}>{p.sessions} جلسة · {p.price} ج.م</span>
                  </label>
                );
              })}
            </div>
            {packageIds.length > 1 && (
              <div className="muted" style={{fontSize:11.5,marginTop:5}}>
                تم اختيار {packageIds.length} باقات — المبلغ وعدد الجلسات = المجموع (قابل للتعديل).
              </div>
            )}
          </Field>

          <Field label={packageIds.length ? "مبلغ الباقات (ج.م)" : "المبلغ (ج.م)"} required><input className="input" type="number" min="0" placeholder="0" value={amount} onChange={e=>setAmount(e.target.value)}/></Field>
          <Field label="المدفوع (ج.م)"><input className="input" type="number" min="0" placeholder="0" value={paid} onChange={e=>setPaid(e.target.value)}/></Field>

          <Field label="المتبقي على المريض (ج.م)"><input className="input mono" value={remaining.toLocaleString("en-US")} readOnly style={{background:"var(--ink-50)"}}/></Field>
          <Field label="عدد الجلسات"><input className="input" type="number" min="0" placeholder="0" value={sessionsCount} onChange={e=>setSessionsCount(e.target.value)}/></Field>

          <Field label="طريقة الدفع">
            <select className="input" value={method} onChange={e=>setMethod(e.target.value)}>
              {PAYMENT_METHODS.map(m=> <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="التاريخ"><input className="input" type="date" value={date} onChange={e=>setDate(e.target.value)}/></Field>
        </div>
      </div>
    </Modal>
  );
}
window.IncomeModal = IncomeModal;

function ReceptionDashboard({ go, user }){
  window.useDataVersion && window.useDataVersion();
  const [subOpen, setSubOpen] = React.useState(false);
  const today = new Date().toISOString().slice(0,10);
  const apptDay = a => String((a && (a.date || a.created_at)) || "").slice(0,10);
  const appts   = DATA.appts;
  // The dashboard is a "today" view: the arrival queue and the day counters
  // only count appointments whose date is today — not the whole book.
  const todays  = appts.filter(a => apptDay(a) === today);
  const booked  = todays.filter(a=>a.status!=="متاح");
  const free    = todays.filter(a=>a.status==="متاح");
  const waiting = todays.filter(a=>a.status==="مؤكد"||a.status==="معلّق");
  // "Today's cash" — only invoices dated today. Seed rows use ISO date
  // strings; live rows may use `created_at`. Fallback to all-time is fine
  // for demo mode.
  const todaysInvoices = (DATA.payments||[]).filter(p => {
    const d = (p.date || p.created_at || "").slice(0,10);
    return !d || d === today;
  });
  const collected   = todaysInvoices.reduce((s,p)=>s+p.paid,0);
  const outstanding = todaysInvoices.reduce((s,p)=>s+(p.amount-p.paid),0);
  // "Needs collection" — patients who still owe money: unpaid/partial
  // invoices plus package subscriptions whose price isn't fully paid
  // (installments). Grouped per patient so each row = one person to charge
  const collect = React.useMemo(() =>
    Object.values(patientDues().patients)
      .filter(p => p.remaining > 0)
      .sort((x, y) => y.remaining - x.remaining),
    [DATA.payments, DATA.subscriptions, DATA.manualIncome]);

  return (
    <Page>
      <HomeHeader
        kicker="لوحة الاستقبال"
        title={<>صباح الخير، {user.name.split(" ")[0]} <span style={{display:"inline-block",transform:"translateY(-2px)"}}>👋🏼</span></>}
        sub={`${todayLabelAr()} — حركة مكتب الاستقبال اليوم في ${activeBranchName()}.`}
        right={<>
          <button className="btn btn-secondary" onClick={()=>go("patients")}><I.Plus size={14}/> مريض جديد</button>
          <button className="btn btn-secondary" onClick={()=>setSubOpen(true)}><I.Users size={14}/> نيابة</button>
          <button className="btn btn-blue" onClick={()=>go("appointments")}><I.Plus size={14}/> حجز موعد</button>
        </>}
      />

      <div className="grid-stats" style={{marginBottom:18}}>
        <StatCard label="مواعيد اليوم"  value={`${booked.length}/${appts.length}`} accent="#3A7FB5" icon={<I.Calendar size={15}/>}/>
        <StatCard label="بانتظار الوصول" value={String(waiting.length)} accent="#D49044" icon={<I.Clock size={15}/>}/>
        <StatCard label="فترات متاحة"   value={String(free.length)} accent="#3FA984" icon={<I.Plus size={15}/>}/>
        <StatCard label="تحصيل اليوم"   value={`EGP ${Math.round(collected||0).toLocaleString("en-US")}`} accent="#7BBDE8" icon={<I.Dollar size={15}/>}/>
        <StatCard label="مستحقات معلّقة" value={`EGP ${Math.round(outstanding||0).toLocaleString("en-US")}`} accent="#D8665A" icon={<I.CreditCard size={15}/>}/>
      </div>

      <div className="rgrid c-lg" style={{"--gtc":"1.4fr 1fr"}}>
        {/* Check-in queue */}
        <div className="card card-pad">
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
            <div><div className="h2">طابور الوصول</div><div className="muted" style={{fontSize:12.5,marginTop:2}}>سجّل وصول المرضى عند حضورهم</div></div>
            <button className="btn btn-ghost" style={{fontSize:12}} onClick={()=>go("appointments")}>كل المواعيد <I.ArrowRight size={12}/></button>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {booked.slice(0,7).map(a=>(
              <ApptRow key={a.id} a={a} right={
                a.status==="مكتمل" ? <span className="badge b-green"><I.Check size={11}/>تم</span>
                : a.status==="قيد التنفيذ" ? <ApptBadge s={a.status}/>
                : <button className="btn btn-secondary" style={{fontSize:12,padding:"6px 10px"}}><I.Check size={12}/> تسجيل وصول</button>
              }/>
            ))}
          </div>
        </div>

        {/* Daily cash */}
        <div style={{display:"flex",flexDirection:"column",gap:18}}>
          <div className="card card-pad">
            <div className="h2" style={{marginBottom:4}}>صندوق اليوم</div>
            <div className="muted" style={{fontSize:12.5,marginBottom:14}}>ملخص التحصيل النقدي والبطاقات</div>
            <div style={{display:"flex",alignItems:"baseline",gap:8}}>
              <span className="mono" style={{fontSize:30,fontWeight:600}}>EGP {collected.toLocaleString("en-US")}</span>
            </div>
            <div style={{height:8,background:"var(--ink-100)",borderRadius:999,overflow:"hidden",margin:"12px 0"}}>
              <div style={{height:"100%",width:`${collected/(collected+outstanding)*100}%`,background:"var(--green)",borderRadius:999}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5}}>
              <span className="muted">محصّل {Math.round(collected/(collected+outstanding)*100)}%</span>
              <span style={{color:"var(--red)"}}>متبقٍ EGP {outstanding.toLocaleString("en-US")}</span>
            </div>
          </div>
          <div className="card card-pad">
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
              <div className="h2">فواتير تحتاج تحصيل</div>
              <span className="badge b-amber">{collect.length}</span>
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              {collect.length===0 && (
                <div className="muted" style={{fontSize:12.5,padding:"14px 0",textAlign:"center"}}>لا مستحقات معلّقة حاليًا.</div>
              )}
              {collect.slice(0,5).map(p=>(
                <div key={p.patient_id} style={{display:"flex",alignItems:"center",gap:10,padding:"6px 4px"}}>
                  <div className="av sm" style={{background:"var(--ink-100)",color:"var(--ink-700)"}}>{initialsOf(p.name)}</div>
                  <div style={{flex:1,minWidth:0}}><div style={{fontSize:12.5,fontWeight:500,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{p.name}</div><div className="mono" style={{fontSize:11,color:"var(--ink-500)"}}>{p.patient_id}</div></div>
                  <div style={{textAlign:"left",display:"flex",alignItems:"center",gap:6}}>
                    <div className="mono" style={{fontSize:12.5,fontWeight:600}}>EGP {Math.round(p.remaining).toLocaleString("en-US")}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {subOpen && window.SubstituteModal && <window.SubstituteModal onClose={()=>setSubOpen(false)}/>}
    </Page>
  );
}


// ════════════════════════════════════════════════════════════════
// DOCTOR — clinical: my caseload, my clinic today, plans to review
// ════════════════════════════════════════════════════════════════
function DoctorDashboard({ go, user }){
  window.useDataVersion && window.useDataVersion();
  const [subOpen, setSubOpen] = React.useState(false);
  const myPatients = scopePatients(DATA.patients);
  const myAppts    = scopeAppts(DATA.appts).filter(a=>a.status!=="متاح");
  const active     = myPatients.filter(p=>p.status==="نشط");
  // Running low but not exhausted — patients at 0 have finished their package
  // and belong on a different pile ("renew / discharge"), not the review list.
  const reviewPlans = myPatients.filter(p=>p.remain > 0 && p.remain <= 4);
  const caseMix = [
    { label:"عمود فقري", v: myPatients.filter(p=>/ظهر|فقر|عنق|عرق|غضروف/.test(p.diag)).length || 1, color:"#7BBDE8" },
    { label:"مفاصل",     v: myPatients.filter(p=>/كتف|ركبة|رضف/.test(p.diag)).length || 1, color:"#7E6BD3" },
    { label:"أخرى",      v: Math.max(1, myPatients.length - myPatients.filter(p=>/ظهر|فقر|عنق|عرق|غضروف|كتف|ركبة|رضف/.test(p.diag)).length), color:"#BDD8E9" },
  ];

  return (
    <Page>
      <HomeHeader
        kicker="يومي الإكلينيكي"
        title={<>أهلاً، {user.name} <span style={{display:"inline-block",transform:"translateY(-2px)"}}>🩺</span></>}
        sub={`${todayLabelAr()} — لديك ${myAppts.length} مواعيد و${active.length} مريض نشط تحت رعايتك.`}
        right={<>
          <button className="btn btn-secondary" onClick={()=>go("treatments")}><I.Clipboard size={14}/> التشخيص</button>
          <button className="btn btn-secondary" onClick={()=>setSubOpen(true)}><I.Users size={14}/> نيابة</button>
          <button className="btn btn-blue" onClick={()=>go("patients")}><I.Users size={14}/> مرضاي</button>
        </>}
      />

      <div className="grid-stats" style={{marginBottom:18}}>
        <StatCard label="مرضاي"          value={String(myPatients.length)} accent="#7E6BD3" icon={<I.Users size={15}/>}/>
        <StatCard label="مواعيد اليوم"   value={String(myAppts.length)} accent="#3A7FB5" icon={<I.Calendar size={15}/>}/>
        <StatCard label="خطط للمراجعة"   value={String(reviewPlans.length)} accent="#D49044" icon={<I.Clipboard size={15}/>}/>
        <StatCard label="نشطون"          value={String(active.length)} accent="#3FA984" icon={<I.Activity size={15}/>}/>
      </div>

      <div className="rgrid c-lg" style={{"--gtc":"1fr 1.3fr"}}>
        {/* My clinic today */}
        <div className="card card-pad">
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
            <div><div className="h2">عيادتي اليوم</div><div className="muted" style={{fontSize:12.5,marginTop:2}}>{myAppts.length} مواعيد مجدولة</div></div>
            <button className="btn btn-ghost" style={{fontSize:12}} onClick={()=>go("appointments")}>التقويم <I.ArrowRight size={12}/></button>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {myAppts.map(a=> <ApptRow key={a.id} a={a}/>)}
            {myAppts.length===0 && <div className="muted" style={{fontSize:13,padding:"20px 0",textAlign:"center"}}>لا مواعيد اليوم.</div>}
          </div>
        </div>

        {/* My caseload */}
        <div style={{display:"flex",flexDirection:"column",gap:18}}>
          <div className="card card-pad">
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
              <div className="h2">قائمة مرضاي</div>
              <button className="btn btn-ghost" style={{fontSize:12}} onClick={()=>go("patients")}>عرض الكل <I.ArrowRight size={12}/></button>
            </div>
            <div className="tbl-scroll">
            <table className="tbl" style={{margin:"-4px 0"}}>
              <thead><tr><th>المريض</th><th>التشخيص</th><th>متبقٍ</th><th>الدفع</th></tr></thead>
              <tbody>
                {myPatients.map(p=>(
                  <tr key={p.id} data-clickable="true" tabIndex={0} onClick={()=>go("patients")} onKeyDown={e=>{ if(e.key==="Enter"||e.key===" "){e.preventDefault();go("patients");} }}>
                    <td><div style={{display:"flex",alignItems:"center",gap:8}}><div className="av sm">{initialsOf(p.name)}</div><span style={{fontWeight:500}}>{p.name}</span></div></td>
                    <td style={{fontSize:12.5}}>{p.diag}</td>
                    <td className="mono" style={{fontWeight:600}}>{p.remain}</td>
                    <td><PayBadge s={p.payment}/></td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
          <div className="card card-pad">
            <div className="h2" style={{marginBottom:4}}>توزيع الحالات</div>
            <div className="muted" style={{fontSize:12.5,marginBottom:14}}>مرضاي حسب نوع الإصابة</div>
            <DonutChart data={caseMix} size={140} centerLabel="مريض" centerValue={String(myPatients.length)}/>
          </div>
        </div>
      </div>
      {subOpen && window.SubstituteModal && <window.SubstituteModal onClose={()=>setSubOpen(false)}/>}
    </Page>
  );
}


// ════════════════════════════════════════════════════════════════
// THERAPIST — my day: schedule to run, sessions to log, my caseload
// ════════════════════════════════════════════════════════════════
function TherapistDashboard({ go, user }){
  const me = (window.ROLE_PROFILES||{})["الأخصائي"];
  const myAppts   = scopeAppts(DATA.appts).filter(a=>a.status!=="متاح");
  const done      = myAppts.filter(a=>a.status==="مكتمل");
  const remaining = myAppts.filter(a=>a.status!=="مكتمل");
  const myPatients= scopePatients(DATA.patients);
  const meT = DATA.therapists.find(t=>t.name===user.match) || { load: myAppts.length, max: 8 };

  return (
    <Page>
      <HomeHeader
        kicker="جدول يومي"
        title={<>أهلاً، {user.name.split(" ")[0]} <span style={{display:"inline-block",transform:"translateY(-2px)"}}>💪🏼</span></>}
        sub={`${todayLabelAr()} — ${myAppts.length} جلسات على جدولك اليوم، ${done.length} مكتملة.`}
        right={<button className="btn btn-blue" onClick={()=>go("sessions")}><I.Activity size={14}/> سجل جلسة</button>}
      />

      <div className="grid-stats" style={{marginBottom:18}}>
        <StatCard label="جلسات اليوم" value={String(myAppts.length)} accent="#7BBDE8" icon={<I.Calendar size={15}/>}/>
        <StatCard label="مكتملة"      value={String(done.length)} delta="مكتمل" deltaKind="up" accent="#3FA984" icon={<I.Check size={15}/>}/>
        <StatCard label="متبقية"      value={String(remaining.length)} accent="#D49044" icon={<I.Clock size={15}/>}/>
        <StatCard label="مرضاي"       value={String(myPatients.length)} accent="#7E6BD3" icon={<I.Users size={15}/>}/>
        <StatCard label="حِملي اليوم"  value={`${meT.load}/${meT.max}`} accent="#3A7FB5" icon={<I.Activity size={15}/>}/>
      </div>

      {/* Schedule timeline — the therapist's day. The "assigned patients"
          card was removed at the therapist's request; the caseload count
          still shows in the "مرضاي" stat above. */}
      <div className="card card-pad">
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
          <div><div className="h2">جدولي اليوم</div><div className="muted" style={{fontSize:12.5,marginTop:2}}>اضغط لبدء الجلسة وتسجيل الملاحظات</div></div>
          <button className="btn btn-ghost" style={{fontSize:12}} onClick={()=>go("sessions")}>جلسات اليوم <I.ArrowRight size={12}/></button>
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:8}}>
          {myAppts.map(a=>(
            <ApptRow key={a.id} a={a} right={
              a.status==="مكتمل" ? <span className="badge b-green"><I.Check size={11}/>تمت</span>
              : <button className="btn btn-blue" style={{fontSize:12,padding:"6px 10px"}} onClick={()=>go("sessions")}>بدء الجلسة <I.ArrowRight size={11}/></button>
            }/>
          ))}
          {myAppts.length===0 && <div className="muted" style={{fontSize:13,padding:"20px 0",textAlign:"center"}}>لا جلسات اليوم.</div>}
        </div>
      </div>
    </Page>
  );
}


// ── Home dispatcher: picks the right dashboard for the role ────
function RoleHome({ role, go, user }){
  if (role==="موظف استقبال") return <ReceptionDashboard go={go} user={user}/>;
  if (role==="طبيب")         return <DoctorDashboard go={go} user={user}/>;
  if (role==="الأخصائي")      return <TherapistDashboard go={go} user={user}/>;
  return <Dashboard go={go}/>; // مدير → full admin KPI dashboard
}

Object.assign(window, { ReceptionDashboard, DoctorDashboard, TherapistDashboard, RoleHome });
