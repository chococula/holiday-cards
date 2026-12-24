// 웹 버전: 명단은 Firestore에 있고, Excel 읽기와 쓰기는 브라우저 안의 Python(holiday_cards.py)이 한다.
import { collection, doc, FieldPath, getDocFromServer, getDocsFromServer, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, where, writeBatch } from "./vendor/firebase-firestore.js";
import { db, login, logout, onUser } from "./cloud.js";

const $ = id => document.getElementById(id);
// 연도마다 DB가 따로 있다: years/2026/people, years/2025/people …
const yearDocs = collection(db, "years");
const peopleOf = y => collection(db, "years", String(y), "people");
const oldPeople = collection(db, "people"); // 연도를 나누기 전의 명단. 처음 한 번 옮길 때만 읽는다.
const history = collection(db, "history"); // 누가 언제 무엇을 바꿨는지. 명단과 항상 함께 저장된다.
const versions = collection(db, "versions"); // 날짜별로 확정한 전체 명단의 목록
const versionData = collection(db, "versionData"); // 각 버전의 실제 내용
let email = "";
const OWNER = "누구 컨택", FAMILY = "Family"; // Family는 받았는지와 상관없이 항상 보낸다.
const now = new Date();
// 1~2월은 아직 지난 연말 시즌으로 본다.
const YEAR = now.getFullYear() - (now.getMonth() < 2 ? 1 : 0);
const ADDRESS_AT = "주소 업데이트";
const FOLLOW_UP = "Follow up", FOLLOW_NOTE = "Follow up 내용";
const columnsFor = y => ({ owner: OWNER, received: `${y - 1} 받음`, sent: `${y - 1} 보냄`,
  receivedNow: `${y} 받음`, send: `${y} 보낼 예정`, done: `${y} 보냄`, followup: FOLLOW_UP });
let year = YEAR, COLUMNS = columnsFor(YEAR); // 화면에서 고른 연도
const labelOf = key => key === OWNER ? "Owner" : key.replace(/^20(\d\d) /, "$1Y "); // "2026 받음" → "26Y 받음"
const VERSION = 2;

// 처음에는 '2026 보냄' 하나에 보낼 계획을 적었다(v가 없는 기록). 그 값은 '보낼 예정'으로 읽는다.
const OLD_PLAN = "2026 보냄", NEW_PLAN = "2026 보낼 예정";
function upgrade(data) {
  const record = { name: "", address: "", order: 0, ...data, status: { ...data.status }, other: { ...data.other } };
  if (!(data.v >= VERSION) && OLD_PLAN in record.status) {
    record.status[NEW_PLAN] ||= record.status[OLD_PLAN];
    delete record.status[OLD_PLAN];
  }
  return { ...record, v: VERSION };
}
const CHOICES = field => field === "owner" ? ["", "공통", "Wife", "Husband", FAMILY]
  : field === "followup" ? ["", "예", "아니오", "핸드아웃"] : ["", "예", "아니오"];

let data = {}; // DB의 현재 내용: { 2026: [{ id, name, address, status, other, order }], 2025: … }
let records = []; // 고른 연도의 명단
let stops = [], first = true, importing = false;

const toRecords = snapshot => snapshot.docs.map(d => ({ ...upgrade(d.data()), id: d.id }))
  .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
const withoutId = ({ id, ...record }) => record;
const yearIn = key => /^\d{4} /.test(key) ? +key.slice(0, 4) : null;
const pickStatus = (status, test) => Object.fromEntries(Object.entries(status).filter(([k, v]) => v && test(yearIn(k))));

// 여러 연도의 기록이 섞인 명단을 연도별 DB로 나눈다. 각 DB에는 그 해와 바로 전해의 답만 둔다.
function split(list) {
  const result = { [YEAR]: [] };
  for (const r of list.map(upgrade)) {
    for (const y of new Set([YEAR, ...Object.keys(pickStatus(r.status, k => k)).map(yearIn)]))
      (result[y] ||= []).push({ ...r, status: pickStatus(r.status, k => !k || k === y || k === y - 1) });
  }
  return result;
}

// ---------- DB → 화면 ----------
const labelsOf = list => [...new Set([FOLLOW_NOTE, ...list.flatMap(r => Object.keys(r.other))])];
const yearKeysOf = (list, y) => [...new Set([...Object.values(columnsFor(y)), ...list.flatMap(r => Object.keys(r.status))])].filter(yearIn).sort();
const existingYears = () => Object.keys(data).map(Number).sort((a, b) => b - a);

function view() {
  const everyone = Object.values(data).flat();
  const labels = labelsOf(everyone);
  const show = y => data[y].map(r => ({
    id: r.id, year: y, addressAt: r.addressAt || "", oldAddresses: r.oldAddresses || [],
    name: r.name || "(이름 없음)",
    details: [["주소", r.address], ...labels.map(l => [l, r.other[l]])].filter(d => d[1]),
    missing: ["name", "address"].filter(k => !r[k]),
    status: { ...r.status },
    values: { name: r.name, address: r.address, ...Object.fromEntries(labels.map(l => ["other:" + l, r.other[l] || ""])) },
  }));
  const years = existingYears(), byYear = Object.fromEntries(years.map(y => [y, show(y)]));
  return {
    year, thisYear: YEAR, yearOptions: years, file: `${year}년 DB`, columns: COLUMNS, years: [],
    columnsBy: Object.fromEntries(years.map(y => [y, columnsFor(y)])),
    fields: [{ col: "name", label: "이름", kind: "name" }, { col: "address", label: "주소", kind: "address" },
      ...labels.map(label => ({ col: "other:" + label, label, kind: label === FOLLOW_NOTE ? "note" : "other" }))],
    people: byYear[year] || [], all: years.flatMap(y => byYear[y]),
  };
}

window.changeYear = y => {
  year = y;
  COLUMNS = columnsFor(y);
  records = data[y] || [];
  window.receive(view());
};

// 지난해에 카드를 받은 사람은 올해 보낼 예정을 "예"로 채운다. 이미 정해 둔 답은 바꾸지 않는다.
// Family는 언제나 "예"다.
const withPlan = (status, y) => (status[OWNER] === FAMILY ? status[`${y} 보낼 예정`] !== "예" : status[`${y - 1} 받음`] === "예" && !status[`${y} 보낼 예정`])
  ? { ...status, [`${y} 보낼 예정`]: "예" } : status;

// 해 y의 받음/보냄을 고치면 다음 해 DB의 "작년" 기록도 맞춘다. 다음 해 DB에서 따로 고친 답은 그대로 둔다.
function carryOver(before, after, next, y) {
  const status = { ...next };
  for (const key of [`${y} 받음`, `${y} 보냄`])
    if ((before[key] || "") !== (after[key] || "") && (status[key] || "") === (before[key] || "")) status[key] = after[key] || "";
  return status[`${y} 받음`] === (next[`${y} 받음`] || "") ? status : withPlan(status, y + 1);
}

// 상태가 바뀐 항목을 변경 기록 형식으로 만든다.
const statusChanges = (before, after) => Object.keys(after).filter(k => (before[k] || "") !== (after[k] || ""))
  .map(k => ({ label: labelOf(k), from: before[k] || "", to: after[k] || "" }));

function writeNext(tx, found, before, after, y) {
  if (!found?.exists()) return;
  const next = upgrade(found.data()), status = carryOver(before, after, next.status, y);
  const changes = statusChanges(next.status, status);
  if (!changes.length) return;
  tx.update(found.ref, { v: VERSION, status });
  tx.set(doc(history), entry("edit", found.id, next.name, { year: y + 1, changes }));
}

// 올해 DB가 없으면 만든다: 예전 명단을 나누어 옮기거나, 가장 최근 연도의 DB를 이어받는다.
async function prepare() {
  const existing = (await getDocsFromServer(yearDocs)).docs.map(d => +d.id);
  if (existing.includes(YEAR)) return;
  const before = Math.max(0, ...existing.filter(y => y < YEAR));
  const source = toRecords(await getDocsFromServer(before ? peopleOf(before) : oldPeople));
  const created = before
    ? { [YEAR]: source.map(r => ({ ...r, status: withPlan(pickStatus(r.status, k => !k || k === YEAR - 1), YEAR) })) }
    : split(source);
  await runTransaction(db, async tx => {
    if ((await tx.get(doc(yearDocs, String(YEAR)))).exists()) return; // 다른 기기가 먼저 만들었다.
    for (const [y, list] of Object.entries(created)) {
      tx.set(doc(yearDocs, y), { createdAt: serverTimestamp(), by: email });
      for (const r of list) tx.set(doc(peopleOf(y), r.id), withoutId(r));
    }
    if (source.length) tx.set(doc(history), entry("year", "", before ? `${before}년 DB를 이어받아 ${YEAR}년 DB 시작` : "명단을 연도별 DB로 나눔", { year: YEAR }));
  });
}

function disconnect() {
  stops.forEach(stop => stop());
  stops = [];
  data = {};
  records = [];
}

async function connect(user) {
  first = true;
  email = user.email;
  loginStatus("명단을 불러오는 중…");
  const failed = error => {
    disconnect();
    $("app").hidden = $("start").hidden = true;
    $("login").hidden = $("logoutDenied").hidden = false;
    $("loginButton").hidden = true;
    loginStatus(error.code === "permission-denied"
      ? `${user.email} 계정은 이 명단을 볼 수 없습니다. 허용된 계정으로 다시 로그인하거나 Firebase 규칙에 이메일을 추가해 주세요.`
      : explain(error));
  };
  try {
    await prepare();
  } catch (error) {
    return failed(error);
  }
  if (email !== user.email || stops.length) return;
  const waiting = new Set(["years"]);
  const listen = y => {
    waiting.add(y);
    stops.push(onSnapshot(peopleOf(y), { includeMetadataChanges: true }, snapshot => {
      // 아직 서버와 연결되지 않은 빈 결과를 '명단 없음'으로 착각하지 않는다.
      if (waiting.has(y) && snapshot.metadata.fromCache) return;
      waiting.delete(y);
      data[y] = toRecords(snapshot);
      update(snapshot.metadata.fromCache);
    }, failed));
  };
  const update = offline => {
    if (waiting.size) return;
    $("userName").textContent = offline
      ? "연결이 끊겼습니다. 다시 연결되면 자동으로 최신 내용으로 바뀝니다."
      : `${email} · 온라인에 바로 저장되고 항상 최신 내용이 보입니다.`;
    records = data[year] || [];
    window.receive(view());
    const empty = !Object.values(data).some(list => list.length);
    if (!importing) $("start").hidden = !empty; // DB에 명단이 있으면 Excel은 더 이상 쓰지 않는다.
    if (!first) return;
    first = false;
    $("login").hidden = true;
    $("app").hidden = $("webControls").hidden = false;
    if (!empty) dropSaved();
    backfillAddresses().catch(() => {}); // 실패하면 다음에 열 때 다시 한다.
    ensureDaily().catch(() => {}); // 실패하면 다음 저장 때 다시 시도한다.
  };
  const listened = new Set();
  stops.push(onSnapshot(yearDocs, { includeMetadataChanges: true }, snapshot => {
    if (waiting.has("years") && snapshot.metadata.fromCache) return;
    for (const { id } of snapshot.docs) if (!listened.has(id)) { listened.add(id); listen(+id); }
    waiting.delete("years");
  }, failed));
}

// ---------- 화면 → DB ----------
function explain(error) {
  return {
    "permission-denied": "저장 권한이 없습니다. 허용된 계정으로 로그인했는지 확인해 주세요.",
    "unavailable": "인터넷에 연결되지 않았습니다. 연결을 확인하고 다시 해 주세요.",
    "resource-exhausted": "오늘 Firebase 무료 사용량을 넘었습니다. 나중에 다시 해 주세요.",
    "auth/popup-blocked": "로그인 창이 차단되었습니다. 이 사이트의 팝업을 허용해 주세요.",
    "auth/network-request-failed": "인터넷 연결을 확인해 주세요.",
  }[error.code] || error.message;
}

function checkAnswers(answers) {
  for (const [field, value] of Object.entries(answers))
    if (!COLUMNS[field] || !CHOICES(field).includes(value)) throw new Error("잘못된 값입니다.");
}

const trimmed = values => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
// 바꿀 항목 하나: [묶음, 이름, 값]. 묶음은 "status", "other" 또는 이름과 주소일 때 "".
const itemOf = (col, value) => col.startsWith("other:") ? ["other", col.slice(6), value] : ["", col, value];
const LABELS = { name: "이름", address: "주소" };

const entry = (type, person, name, extra = {}) => ({ at: serverTimestamp(), by: email, type, person, name, changes: [], ...extra });

// 주소가 바뀌면 바뀐 날짜와 예전 주소를 함께 남긴다: oldAddresses = [{ address, until, since }]
function moveAddress(record, address, day) {
  const old = [...(record.oldAddresses || [])], last = old.at(-1);
  if (last?.until === day && !last.picked) {
    // 같은 날 다시 고친 것은 오타 수정으로 보고, 그날 처음의 주소만 예전 주소로 둔다.
    if (last.address === address) return { addressAt: last.since, oldAddresses: old.slice(0, -1) };
  } else if (record.address) old.push({ address: record.address, until: day, since: record.addressAt || "" });
  return { addressAt: day, oldAddresses: old };
}

// 예전 주소 중 하나를 최신으로 고르면 둘을 맞바꾼다. 어느 주소도 지우지 않는다.
function pickAddress(record, address, day) {
  const old = (record.oldAddresses || []).filter(o => o.address !== address);
  if (record.address) old.push({ address: record.address, until: day, since: record.addressAt || "", picked: true });
  return { addressAt: day, oldAddresses: old };
}

// 이 기능이 생기기 전에 바꾼 주소는 변경 기록에서 한 번만 찾아 채운다.
async function backfillAddresses() {
  const marker = doc(yearDocs, String(YEAR));
  if ((await getDocFromServer(marker)).data()?.addressBackfill) return;
  const moves = {};
  const edits = (await getDocsFromServer(query(history, where("type", "==", "edit")))).docs.map(d => d.data())
    .sort((a, b) => a.at.toMillis() - b.at.toMillis());
  for (const e of edits) {
    const c = e.changes.find(c => c.label === LABELS.address);
    if (!c) continue;
    const key = `${e.year || YEAR}/${e.person}`;
    const record = { ...moves[key], address: c.from };
    moves[key] = { ...moveAddress(record, c.to, dayOf(e.at.toDate())), address: c.to, y: e.year || YEAR, id: e.person };
  }
  for (const { y, id, address, addressAt, oldAddresses } of Object.values(moves)) {
    await runTransaction(db, async tx => {
      const ref = doc(peopleOf(y), id), current = await tx.get(ref);
      if (current.exists() && !current.data().oldAddresses && current.data().address === address) tx.update(ref, { addressAt, oldAddresses });
    });
  }
  await runTransaction(db, async tx => { tx.set(marker, { addressBackfill: true }, { merge: true }); });
}

// 가족이 동시에 고쳐도 서로의 답을 지우지 않도록 바뀐 항목만 쓴다.
async function change(y, id, plan, move = moveAddress) {
  const ref = doc(peopleOf(y), id);
  await runTransaction(db, async tx => {
    const current = await tx.get(ref);
    if (!current.exists()) throw new Error("다른 기기에서 삭제된 사람입니다.");
    const record = upgrade(current.data());
    const read = ([group, key]) => (group ? record[group][key] : record[key]) || "";
    const sending = `${y} 보낼 예정`;
    let items = plan(record, read).filter(item => read(item) !== item[2]);
    if (!items.length) return;
    const answers = { ...record.status, ...Object.fromEntries(items.filter(i => i[0] === "status").map(i => [i[1], i[2]])) };
    const family = answers[OWNER] === FAMILY;
    if ((family || (items.some(i => i[1] === `${y - 1} 받음`) && !items.some(i => i[1] === sending))) && withPlan(answers, y) !== answers) {
      items = items.filter(i => i[1] !== sending);
      if (record.status[sending] !== "예") items.push(["status", sending, "예"]);
      if (!items.length) return;
    }
    const next = data[y + 1] && items.some(i => i[0] === "status") ? await tx.get(doc(peopleOf(y + 1), id)) : null;
    if (!(current.data().v >= VERSION)) tx.update(ref, { v: VERSION, status: record.status });
    tx.update(ref, ...items.flatMap(([group, key, value]) => [group ? new FieldPath(group, key) : new FieldPath(key), value]));
    // 주소가 실제로 바뀐 날만 기록한다.
    const moved = items.find(([group, key]) => !group && key === "address");
    if (moved) tx.update(ref, move(record, moved[2], dayOf(new Date())));
    tx.set(doc(history), entry("edit", id, record.name, {
      year: y,
      changes: items.map(item => ({ label: item[0] ? labelOf(item[1]) : LABELS[item[1]], from: read(item), to: item[2] })),
    }));
    writeNext(tx, next, record.status, answers, y);
  });
}

const actions = {
  "/api/people": async () => view(),
  "/api/update": async ({ year: y, id, field, value }) => {
    checkAnswers({ [field]: value });
    await change(y, id, () => [["status", columnsFor(y)[field], value]]);
  },
  "/api/fill": async ({ year: y, id, values, answers }) => {
    checkAnswers(answers);
    await change(y, id, (record, read) => {
      const items = [
        ...Object.entries(trimmed(values)).filter(([, v]) => v).map(([col, v]) => itemOf(col, v)),
        ...Object.entries(answers).filter(([, v]) => v).map(([f, v]) => ["status", columnsFor(y)[f], v]),
      ];
      if (items.some(read)) throw new Error("다른 기기에서 이미 입력한 항목이 있습니다. '나중에'를 누른 뒤 다시 열어 주세요.");
      return items;
    });
  },
  // 여러 사람의 미정 항목을 한 번에 채운다. 이미 답이 있는 사람은 그대로 둔다.
  "/api/bulk": async ({ year: y, field, value, ids }) => {
    checkAnswers({ [field]: value });
    const key = columnsFor(y)[field];
    await saveVersion("", { note: `미정 한꺼번에 바꾸기 전 (${y}년 ${labelOf(key)})`, auto: true });
    let count = 0;
    for (let i = 0; i < ids.length; i += 200) {
      count += await runTransaction(db, async tx => {
        const found = await Promise.all(ids.slice(i, i + 200).map(id => tx.get(doc(peopleOf(y), id))));
        const blank = found.filter(d => d.exists() && !upgrade(d.data()).status[key]);
        const nexts = data[y + 1] ? await Promise.all(blank.map(d => tx.get(doc(peopleOf(y + 1), d.id)))) : [];
        for (const [i, d] of blank.entries()) {
          const record = upgrade(d.data()), answered = { ...record.status, [key]: value };
          const status = field === "received" || answered[OWNER] === FAMILY ? withPlan(answered, y) : answered;
          tx.update(d.ref, { v: VERSION, status });
          tx.set(doc(history), entry("edit", d.id, record.name, { year: y, changes: statusChanges(record.status, status) }));
          writeNext(tx, nexts[i], record.status, status, y);
        }
        return blank.length;
      });
    }
    return count;
  },
  "/api/add": async ({ year: y, values, answers }) => {
    checkAnswers(answers);
    const { name, address, ...rest } = trimmed(values);
    if (!name || !address) throw new Error("이름과 주소를 입력해 주세요.");
    if (!answers.owner || (!answers.received && answers.owner !== FAMILY) || !answers.sent) throw new Error("누구 컨택인지, 작년에 받았는지와 보냈는지를 선택해 주세요.");
    if (!navigator.onLine) throw new Error(explain({ code: "unavailable" }));
    const ref = doc(peopleOf(y)), batch = writeBatch(db);
    batch.set(ref, {
      name, address, addressAt: dayOf(new Date()), order: Date.now(), v: VERSION,
      status: withPlan(Object.fromEntries(Object.entries(answers).filter(([, v]) => v).map(([f, v]) => [columnsFor(y)[f], v])), y),
      other: Object.fromEntries(Object.entries(rest).filter(([, v]) => v).map(([k, v]) => [k.slice(6), v])),
    });
    batch.set(doc(history), entry("add", ref.id, name, { year: y }));
    await batch.commit();
  },
  "/api/edit": async ({ year: y, id, values, before }) => {
    const changed = Object.entries(trimmed(values)).filter(([col, v]) => v !== (before[col] || ""));
    await change(y, id, () => changed.map(([col, v]) => itemOf(col, v)));
  },
  "/api/address": async ({ year: y, id, address }) => {
    await change(y, id, record => {
      if (!record.oldAddresses?.some(o => o.address === address)) throw new Error("다른 기기에서 주소가 바뀌었습니다. 다시 확인해 주세요.");
      return [["", "address", address]];
    }, pickAddress);
  },
  "/api/delete": async ({ year: y, id }) => {
    const ref = doc(peopleOf(y), id);
    await runTransaction(db, async tx => {
      const current = await tx.get(ref);
      if (!current.exists()) return;
      tx.delete(ref);
      tx.set(doc(history), entry("delete", id, current.data().name || "", { year: y, record: current.data() }));
    });
  },
  "/api/restore": async ({ year: y, id, name, record }) => {
    const ref = doc(peopleOf(y), id);
    await runTransaction(db, async tx => {
      if ((await tx.get(ref)).exists()) throw new Error("이미 명단에 있는 사람입니다.");
      tx.set(ref, record);
      tx.set(doc(history), entry("restore", id, name, { year: y }));
    });
  },
};

window.webApi = async (path, body) => {
  try {
    if (path !== "/api/people") await ensureDaily().catch(() => {});
    return await actions[path](body);
  } catch (error) {
    throw new Error(explain(error));
  }
};

const loginStatus = message => { $("loginStatus").textContent = message; };
const status = message => { $("startStatus").textContent = message; };
const guard = (show, action) => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    show(explain(error));
  }
};

// ---------- 변경 기록 ----------
const TYPES = { add: "새로 추가", edit: "수정", delete: "삭제", restore: "되살림", import: "Excel에서 가져옴", rollback: "버전으로 되돌림", year: "연도 DB" };
const make = (tag, props, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const describe = e => [
  make("strong", { textContent: `${e.year ? `[${e.year}] ` : ""}${e.name || "(이름 없음)"} · ${TYPES[e.type] || e.type}` }),
  ...e.changes.map(c => make("div", { textContent: `${labelOf(c.label)}: ${c.from || "없음"} → ${c.to || "없음"}` })),
];
const timeText = at => at.toDate().toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });

window.openHistory = async person => {
  $("historyTitle").textContent = person ? `${person.name} 변경 기록` : "변경 기록";
  $("historyList").replaceChildren("불러오는 중…");
  if (!$("historyDialog").open) $("historyDialog").showModal();
  try {
    const found = await getDocsFromServer(person
      ? query(history, where("person", "==", person.id))
      : query(history, orderBy("at", "desc"), limit(200)));
    const entries = found.docs.map(d => d.data()).sort((a, b) => b.at.toMillis() - a.at.toMillis());
    $("historyList").replaceChildren(...entries.map(e => {
      const item = make("div", { className: "entry" },
        ...describe(e),
        make("div", { className: "sub", textContent: `${timeText(e.at)} · ${e.by}` }));
      const y = e.year || YEAR;
      if (e.type === "delete" && !data[y]?.some(r => r.id === e.person)) {
        const button = make("button", { textContent: "되살리기", type: "button", className: "edit" });
        button.onclick = async () => {
          button.disabled = true;
          try {
            await window.webApi("/api/restore", { year: y, id: e.person, name: e.name, record: e.year ? e.record : withoutId(split([e.record])[y][0]) });
            await window.openHistory(person);
          } catch (error) {
            button.disabled = false;
            button.after(` ${error.message}`);
          }
        };
        item.append(button);
      }
      return item;
    }));
    if (!entries.length) $("historyList").replaceChildren("아직 변경 기록이 없습니다.");
  } catch (error) {
    $("historyList").replaceChildren("변경 기록을 불러오지 못했습니다. " + explain(error));
  }
};
$("openHistory").onclick = () => window.openHistory();
$("closeHistory").onclick = () => $("historyDialog").close();

// ---------- 날짜별 버전 ----------
const dayOf = date => date.toLocaleDateString("sv"); // 2026-12-22
const latest = async source => (await getDocsFromServer(query(source, orderBy("at", "desc"), limit(1)))).docs[0]?.data();

// 버전 하나에는 그 시점의 모든 연도 DB가 연도별로 따로 들어간다.
async function saveVersion(id, { date = dayOf(new Date()), note = "", auto = false }) {
  const years = existingYears();
  const lists = await Promise.all(years.map(async y => toRecords(await getDocsFromServer(peopleOf(y)))));
  const ref = id ? doc(versions, id) : doc(versions);
  const batch = writeBatch(db);
  lists.forEach((list, i) => {
    const content = JSON.stringify(list);
    if (new Blob([content]).size > 900000) throw new Error("명단이 너무 커서 버전으로 저장하지 못했습니다.");
    batch.set(doc(versionData, `${ref.id}_${years[i]}`), { data: content });
  });
  batch.set(ref, { at: serverTimestamp(), by: email, date, note, auto, years, counts: lists.map(list => list.length) });
  await batch.commit();
}

// 확정하지 않고 지나간 날의 마지막 상태를, 다음 변경이 생기기 전에 저장한다.
let checkedDay = "", daily = null;
function ensureDaily() {
  const today = dayOf(new Date());
  if (checkedDay === today) return Promise.resolve();
  return daily ??= (async () => {
    const [version, change] = await Promise.all([latest(versions), latest(history)]);
    const changed = !version || (change && change.at.toMillis() > version.at.toMillis());
    const day = change ? dayOf(change.at.toDate()) : today;
    if (changed && Object.values(data).some(list => list.length) && (!change || day < today))
      await saveVersion(`auto-${day}`, { date: day, note: "하루 마지막 상태", auto: true });
    checkedDay = today;
  })().finally(() => { daily = null; });
}

const flat = r => Object.fromEntries(Object.entries({ 이름: r.name, 주소: r.address, ...r.status, ...r.other }).filter(([, v]) => v));

function compare(before, after) {
  const old = new Map(before.map(r => [r.id, r])), now = new Map(after.map(r => [r.id, r]));
  return [
    ...after.filter(r => !old.has(r.id)).map(r => ({ type: "add", name: r.name, changes: [] })),
    ...before.filter(r => !now.has(r.id)).map(r => ({ type: "delete", name: r.name, changes: [] })),
    ...after.filter(r => old.has(r.id)).map(r => {
      const a = flat(old.get(r.id)), b = flat(r);
      return { type: "edit", name: r.name, changes: [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .filter(k => a[k] !== b[k]).map(k => ({ label: labelOf(k), from: a[k], to: b[k] })) };
    }).filter(e => e.changes.length),
  ];
}

// 버전의 연도별 내용: { 2026: [...], 2025: [...] }
async function contentOf(version) {
  const read = async id => {
    const found = await getDocFromServer(doc(versionData, id));
    if (!found.exists()) throw new Error("이 버전의 내용을 찾지 못했습니다.");
    return JSON.parse(found.data().data);
  };
  if (!version.years) return split(await read(version.id)); // 연도를 나누기 전에 저장한 버전
  const lists = await Promise.all(version.years.map(y => read(`${version.id}_${y}`)));
  return Object.fromEntries(version.years.map((y, i) => [y, lists[i]]));
}

const versionStatus = message => { $("versionStatus").textContent = message; };
const versionTitle = v => `${v.date} · ${v.years ? v.years.map((y, i) => `${y}년 ${v.counts[i]}명`).join(", ") : `${v.count}명`}`;

async function showVersions() {
  $("versionDetail").hidden = true;
  $("versionHome").hidden = false;
  $("versionList").replaceChildren("불러오는 중…");
  const list = (await getDocsFromServer(query(versions, orderBy("at", "desc"), limit(200)))).docs.map(d => ({ id: d.id, ...d.data() }));
  $("versionList").replaceChildren(...list.map((v, i) => {
    const open = make("button", { textContent: "보기", type: "button", className: "edit" });
    open.onclick = guard(versionStatus, () => showVersion(v, list[i + 1]));
    return make("div", { className: "entry" },
      make("strong", { textContent: versionTitle(v) + (i ? "" : " · 최신 버전") }),
      make("div", { textContent: v.note || "확정" }),
      make("div", { className: "sub", textContent: `${timeText(v.at)} · ${v.auto ? "자동 저장" : v.by}` }), open);
  }));
  if (!list.length) $("versionList").replaceChildren("아직 저장된 버전이 없습니다.");
}

async function showVersion(version, previous) {
  versionStatus("불러오는 중…");
  const [content, before] = await Promise.all([contentOf(version), previous ? contentOf(previous) : {}]);
  versionStatus("");
  $("versionHome").hidden = true;
  $("versionDetail").hidden = false;
  $("versionName").textContent = `${version.date} · ${version.note || "확정"}`;
  const years = Object.keys(content).map(Number).sort((a, b) => b - a);
  $("versionYear").replaceChildren(...years.map(y => new Option(`${y}년 DB (${content[y].length}명)`, y)));
  const show = () => {
    const y = +$("versionYear").value, list = content[y];
    const changes = previous ? compare(before[y] || [], list) : [];
    $("versionChanges").replaceChildren(
      make("summary", { textContent: previous ? `이전 버전(${previous.date})에서 바뀐 내용 ${changes.length}건` : "첫 버전입니다." }),
      ...changes.map(e => make("div", { className: "entry" }, ...describe(e))));
    $("versionTable").replaceChildren(...tableOf(list, y).map((row, i) =>
      make("tr", {}, ...row.map(cell => make(i ? "td" : "th", { textContent: cell })))));
    $("versionRestore").textContent = `${y}년 DB를 이 버전으로 되돌리기`;
    $("versionExcel").onclick = guard(versionStatus, () => saveExcel(tableOf(list, y), `홀리데이카드-${y}년-${version.date}.xlsx`));
    $("versionRestore").onclick = guard(versionStatus, () => rollback(version, y, list));
  };
  $("versionYear").onchange = show;
  if (years.includes(year)) $("versionYear").value = year;
  show();
}

async function rollback(version, y, target) {
  const current = toRecords(await getDocsFromServer(peopleOf(y)));
  const changes = compare(current, target);
  if (!changes.length) return versionStatus("지금 명단과 같은 내용입니다.");
  if (!confirm(`${y}년 DB를 ${version.date} 버전으로 되돌릴까요? ${changes.length}명의 내용이 바뀝니다. 다른 연도는 그대로이고, 지금 상태는 새 버전으로 먼저 저장됩니다.`)) return;
  versionStatus("되돌리는 중…");
  await saveVersion("", { note: `${y}년 DB를 ${version.date} 버전으로 되돌리기 전`, auto: true });
  const wanted = new Map(target.map(r => [r.id, r])), existing = new Map(current.map(r => [r.id, r]));
  const jobs = [
    ...current.filter(r => !wanted.has(r.id)).map(r => batch => batch.delete(doc(peopleOf(y), r.id))),
    ...target.filter(r => !existing.has(r.id) || compare([existing.get(r.id)], [r]).length)
      .map(r => batch => batch.set(doc(peopleOf(y), r.id), withoutId(r))),
  ];
  for (let i = 0; i < jobs.length; i += 400) {
    const batch = writeBatch(db);
    jobs.slice(i, i + 400).forEach(job => job(batch));
    batch.set(doc(history), entry("rollback", "", `${version.date} 버전`, { year: y }));
    await batch.commit();
  }
  await saveVersion("", { note: `${y}년 DB를 ${version.date} 버전으로 되돌림` });
  await showVersions();
  versionStatus("되돌렸습니다.");
}

$("openVersions").onclick = async () => {
  versionStatus("");
  $("versionDialog").showModal();
  await guard(versionStatus, showVersions)();
};
$("closeVersions").onclick = () => $("versionDialog").close();
$("versionBack").onclick = guard(versionStatus, async () => { versionStatus(""); await showVersions(); });
$("publishForm").onsubmit = async event => {
  event.preventDefault();
  $("publish").disabled = true;
  await guard(versionStatus, async () => {
    versionStatus("저장하는 중…");
    const [version, change] = await Promise.all([latest(versions), latest(history)]);
    if (version && !(change && change.at.toMillis() > version.at.toMillis()))
      return versionStatus("마지막 버전 이후 바뀐 내용이 없습니다. 이미 최신입니다.");
    await saveVersion("", { note: $("publishNote").value.trim() });
    $("publishNote").value = "";
    await showVersions();
    versionStatus("확정했습니다.");
  })();
  $("publish").disabled = false;
};

// ---------- Excel (필요할 때만 불러온다) ----------
let py, loading;
function loadPython() {
  return loading ??= (async () => {
    const { loadPyodide } = await import("./vendor/pyodide.mjs");
    const get = async path => {
      const response = await fetch(path, { cache: "no-cache" });
      if (!response.ok) throw new Error(`${path} (${response.status})`);
      return response.arrayBuffer();
    };
    const [runtime, openpyxl, etXmlfile, source] = await Promise.all([
      loadPyodide({ indexURL: new URL("./vendor/", import.meta.url).href }),
      get("vendor/openpyxl-3.1.5-py2.py3-none-any.whl"),
      get("vendor/et_xmlfile-2.0.0-py3-none-any.whl"),
      get("holiday_cards.py"),
    ]);
    py = runtime;
    py.unpackArchive(openpyxl, "whl");
    py.unpackArchive(etXmlfile, "whl");
    py.FS.mkdirTree("/app");
    py.FS.mkdirTree("/work");
    py.FS.writeFile("/app/holiday_cards.py", new Uint8Array(source));
    py.runPython(`
import sys, json
sys.path.insert(0, "/app")
import holiday_cards as app

def attempt(action):
    try:
        return json.dumps({"ok": action()}, ensure_ascii=False)
    except app.UserError as e:
        return json.dumps({"error": str(e)}, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"error": f"처리하지 못했습니다: {e}"}, ensure_ascii=False)

def scan(name):
    def action():
        global sheets
        sheets = app.read_sheets("/work/" + name)
        return [{"title": t, "columns": len(r[0]), "rows": r[:15], **app.guess(r)} for t, r in sheets.items()]
    return attempt(action)

def extract(options):
    o = json.loads(options)
    return attempt(lambda: app.extract(sheets[o["title"]], o["header"], o["names"], o["addresses"]))

def write(table, name):
    return attempt(lambda: app.write_table(json.loads(table), "/work/" + name))
`);
  })().catch(error => {
    loading = null;
    throw new Error("Excel 기능을 불러오지 못했습니다. 다시 해 주세요. (" + error.message + ")");
  });
}

function python(name, ...args) {
  const result = JSON.parse(py.globals.get(name)(...args));
  if (result.error) throw new Error(result.error);
  return result.ok;
}

function download(name, data, type = "application/octet-stream") {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function tableOf(chosen, y) {
  const labels = labelsOf(chosen), years = yearKeysOf(chosen, y);
  return [["연도", "이름", "Owner", "주소", ADDRESS_AT, "이전 주소", FOLLOW_UP, ...labels, ...years.map(labelOf)],
    ...chosen.map(r => [String(y), r.name, r.status[OWNER] || "", r.address, r.addressAt || "", (r.oldAddresses || []).map(o => `${o.address} (${o.until}까지)`).join(" / "), r.status[FOLLOW_UP] || "", ...labels.map(l => r.other[l] || ""), ...years.map(y => r.status[y] || "")])];
}

async function saveExcel(table, name) {
  await loadPython();
  python("write", JSON.stringify(table), name);
  download(name, py.FS.readFile("/work/" + name));
  py.FS.unlink("/work/" + name);
}

$("exportList").onclick = event => {
  event.preventDefault();
  const rows = tableOf(records.filter(r => r.status[COLUMNS.send] === "예"), year);
  const text = rows.map(r => r.map(v => `"${v.replaceAll('"', '""')}"`).join(",")).join("\r\n");
  download(`${year} 카드 발송 명단.csv`, "\ufeff" + text, "text/csv;charset=utf-8");
};

// ---------- Excel 가져오기 ----------
let sheets = null;

function options() {
  const checked = kind => [...document.querySelectorAll(`#columns input[data-kind=${kind}]:checked`)].map(i => +i.value);
  return { title: $("sheet").value, header: +$("headerRow").value, names: checked("names"), addresses: checked("addresses") };
}

const keyOf = p => JSON.stringify([p.name, p.address].map(v => v.replace(/\s/g, "").toLowerCase()));

function preview() {
  const chosen = options();
  // '보낼 예정' 열이 없는 예전 파일의 '2026 보냄'은 계획으로 읽는다.
  const isNew = sheets.find(s => s.title === chosen.title).rows[chosen.header]?.includes(NEW_PLAN);
  const found = python("extract", JSON.stringify(chosen)).map(p => upgrade({ ...p, v: isNew ? VERSION : 1 }));
  const existing = new Set(records.map(keyOf));
  const fresh = found.filter(p => !existing.has(keyOf(p)));
  const row = (cells, tag) => {
    const tr = document.createElement("tr");
    for (const cell of cells) tr.append(Object.assign(document.createElement(tag), { textContent: cell || "(비어 있음)" }));
    return tr;
  };
  const rest = p => Object.entries({ ...p.status, ...p.other }).map(([k, v]) => `${labelOf(k)}: ${v}`).join(", ");
  $("preview").replaceChildren(row(["이름", "주소", "함께 가져올 내용"], "th"), ...fresh.slice(0, 8).map(p => row([p.name, p.address, rest(p)], "td")));
  $("extractNote").textContent = `가져올 사람 ${fresh.length}명 · 이름 없음 ${fresh.filter(p => !p.name).length} · 주소 없음 ${fresh.filter(p => !p.address).length}` +
    (found.length > fresh.length ? ` · 이미 있어서 건너뜀 ${found.length - fresh.length}` : "") +
    (fresh.length > 8 ? " · 처음 8명만 미리보기" : "");
  $("importPeople").disabled = !chosen.names.length || !fresh.length;
  return fresh;
}

function showColumns(useGuess) {
  const sheet = sheets.find(s => s.title === $("sheet").value);
  if (useGuess) {
    const rows = [["-1", "제목 행 없음"], ...sheet.rows.map((r, i) => [i, `${i + 1}행: ${r.filter(Boolean).slice(0, 4).join(", ") || "(빈 줄)"}`])];
    $("headerRow").replaceChildren(...rows.map(([v, t]) => new Option(t, v)));
    $("headerRow").value = sheet.header;
  }
  const kept = useGuess ? sheet : options();
  const header = +$("headerRow").value;
  $("columns").replaceChildren(...["names", "addresses"].map(kind => {
    const box = document.createElement("fieldset");
    box.append(Object.assign(document.createElement("legend"), { textContent: kind === "names" ? "이름 열" : "주소 열 (여러 개면 합칩니다)" }));
    for (let c = 0; c < sheet.columns; c++) {
      const example = sheet.rows.slice(header + 1).map(r => r[c]).find(Boolean);
      const title = (header >= 0 && sheet.rows[header][c]) || `${c + 1}번째 열`;
      if (!example && header >= 0 && !sheet.rows[header][c]) continue;
      const input = Object.assign(document.createElement("input"), { type: "checkbox", value: c, checked: kept[kind].includes(c) });
      input.dataset.kind = kind;
      input.onchange = guard(status, async () => { preview(); });
      const label = document.createElement("label");
      label.append(input, example ? `${title} (예: ${example})` : title);
      box.append(label);
    }
    return box;
  }));
  preview();
}

async function readFile(file) {
  $("extract").hidden = true;
  if (!/\.(xlsx|csv)$/i.test(file.name)) throw new Error(".xlsx 또는 .csv 파일만 쓸 수 있습니다. Excel에서 .xlsx로 다시 저장해 주세요.");
  status("파일을 읽는 중… (처음에는 조금 걸립니다)");
  await loadPython();
  py.FS.writeFile("/work/" + file.name, new Uint8Array(await file.arrayBuffer()));
  try {
    sheets = python("scan", file.name);
  } finally {
    py.FS.unlink("/work/" + file.name);
  }
  $("sheet").replaceChildren(...sheets.map(s => new Option(s.title, s.title)));
  $("sheet").value = (sheets.find(s => s.names.length && s.addresses.length) || sheets[0]).title;
  $("extract").hidden = false;
  showColumns(true);
  status("");
  // 이름과 주소 열을 확실히 찾았으면 바로 저장한다. 애매할 때만 열을 고르게 한다.
  const clear = sheets.filter(s => s.header >= 0 && s.names.length && s.addresses.length);
  if (clear.length === 1 && !$("importPeople").disabled) return savePeople();
  status("이름 열과 주소 열을 확인한 뒤 맨 아래 '명단에 저장'을 눌러 주세요. 아직 저장되지 않았습니다.");
}

$("sheet").onchange = guard(status, async () => showColumns(true));
$("headerRow").onchange = guard(status, async () => showColumns(false));
$("chooseFile").onclick = () => $("fileInput").click();
$("fileInput").onchange = guard(status, async () => {
  const file = $("fileInput").files[0];
  $("fileInput").value = "";
  if (file) await readFile(file);
});
// 원본 파일의 내용을 메모리와 화면에서 지운다. DB가 최종본이다.
function dropSource() {
  sheets = null;
  py?.runPython("sheets = None");
  $("extract").hidden = true;
  $("preview").replaceChildren();
  $("columns").replaceChildren();
}
async function savePeople() {
  const fresh = preview();
  if (!navigator.onLine) throw new Error(explain({ code: "unavailable" }));
  $("importPeople").disabled = importing = true;
  status(`${fresh.length}명을 저장하는 중…`);
  try {
    const start = Date.now();
    const created = split(fresh.map(p => {
      const { [ADDRESS_AT]: addressAt = "", ...other } = p.other; // 이 사이트에서 받은 Excel이면 날짜도 이어받는다.
      return { ...p, other, addressAt };
    }).map((p, i) => ({ ...p, id: doc(oldPeople).id, order: start + i })));
    const jobs = Object.entries(created).flatMap(([y, list]) => [
      batch => batch.set(doc(yearDocs, y), { createdAt: serverTimestamp(), by: email }, { merge: true }),
      ...list.map(r => batch => batch.set(doc(peopleOf(y), r.id), withoutId(+y === YEAR && r.status[OWNER] === FAMILY ? { ...r, status: withPlan(r.status, YEAR) } : r))),
    ]);
    jobs.push(batch => batch.set(doc(history), entry("import", "", `${fresh.length}명`)));
    for (let i = 0; i < jobs.length; i += 400) {
      const batch = writeBatch(db);
      jobs.slice(i, i + 400).forEach(job => job(batch));
      await batch.commit();
    }
  } finally {
    $("importPeople").disabled = importing = false;
  }
  status("");
  $("start").hidden = true;
  dropSource();
  dropSaved();
  // 가져온 내용은 이미 저장됐다. 버전 저장만 실패하면 알리고 계속한다.
  await saveVersion("", { note: `Excel에서 ${fresh.length}명 가져옴`, auto: true }).catch(error => window.showError("날짜별 버전을 저장하지 못했습니다: " + explain(error)));
  window.showNotice(`${fresh.length}명을 온라인 DB에 저장했습니다.`);
  window.startFill(); // 파일에 없던 항목을 바로 물어본다.
}
$("importPeople").onclick = guard(status, savePeople);

// DB 연결 전에 이 브라우저에 보관하던 주소록. 명단이 비어 있을 때만 가져오기를 권하고, DB에 저장되면 지운다.
function dropSaved() {
  $("resume").hidden = true;
  indexedDB.deleteDatabase("holiday-cards");
}
const saved = await new Promise(resolve => {
  setTimeout(resolve, 1500, null); // 예전 탭이 저장소를 붙잡고 있어도 로그인은 막히지 않게 한다.
  const open = indexedDB.open("holiday-cards", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("book");
  open.onerror = () => resolve(null);
  open.onsuccess = () => {
    const tx = open.result.transaction("book");
    const request = tx.objectStore("book").get("current");
    tx.oncomplete = () => { open.result.close(); resolve(request.result); };
    tx.onabort = () => { open.result.close(); resolve(null); };
  };
});
if (saved) {
  $("resume").hidden = false;
  $("resume").textContent = `전에 쓰던 주소록 가져오기: ${saved.name}`;
  $("resume").onclick = guard(status, async () => {
    if (!saved.handle) return readFile(new File([saved.bytes], saved.name));
    if (await saved.handle.requestPermission({ mode: "read" }) !== "granted") throw new Error("파일을 읽도록 허용해 주세요.");
    await readFile(await saved.handle.getFile());
  });
}

// ---------- 로그인 ----------
$("loginButton").onclick = async () => {
  try {
    loginStatus("");
    await login();
  } catch (error) {
    if (!["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(error.code)) loginStatus(explain(error));
  }
};
$("logout").onclick = $("logoutDenied").onclick = async () => {
  disconnect();
  await logout();
  location.reload(); // 화면과 메모리에 남은 명단을 지운다.
};
onUser(user => {
  disconnect();
  if (user) {
    $("loginButton").hidden = true;
    return connect(user);
  }
  email = "";
  $("app").hidden = $("start").hidden = true;
  $("login").hidden = $("loginButton").hidden = false;
  loginStatus("");
});
