// 웹 버전: 명단은 Firestore에 있고, Excel 읽기와 쓰기는 브라우저 안의 Python(holiday_cards.py)이 한다.
import { collection, doc, FieldPath, getDocsFromServer, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, where, writeBatch } from "./vendor/firebase-firestore.js";
import { db, login, logout, onUser } from "./cloud.js";

const $ = id => document.getElementById(id);
const people = collection(db, "people");
const history = collection(db, "history"); // 누가 언제 무엇을 바꿨는지. 명단과 항상 함께 저장된다.
let email = "";
const OWNER = "누구 컨택";
const now = new Date();
// 1~2월은 아직 지난 연말 시즌으로 본다.
const YEAR = now.getFullYear() - (now.getMonth() < 2 ? 1 : 0);
const COLUMNS = { owner: OWNER, received: `${YEAR - 1} 받음`, sent: `${YEAR - 1} 보냄`, send: `${YEAR} 보낼 예정`, done: `${YEAR} 보냄` };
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
const CHOICES = field => field === "owner" ? ["", "공통", "Wife", "Husband"] : ["", "예", "아니오"];

let records = []; // DB의 현재 내용: { id, name, address, status, other, order }
let stop = null, first = true;

// ---------- DB → 화면 ----------
function view() {
  const labels = [...new Set(records.flatMap(r => Object.keys(r.other)))];
  const years = new Set([COLUMNS.received, COLUMNS.sent, COLUMNS.send, COLUMNS.done]);
  for (const r of records) for (const key of Object.keys(r.status)) if (key !== OWNER) years.add(key);
  return {
    year: YEAR, file: "온라인 명단", columns: COLUMNS, years: [...years].sort(),
    fields: [{ col: "name", label: "이름", kind: "name" }, { col: "address", label: "주소", kind: "address" },
      ...labels.map(label => ({ col: "other:" + label, label, kind: "other" }))],
    people: records.map(r => ({
      id: r.id,
      name: r.name || "(이름 없음)",
      details: [["주소", r.address], ...labels.map(l => [l, r.other[l]])].filter(d => d[1]),
      missing: ["name", "address"].filter(k => !r[k]),
      status: { ...r.status },
      values: { name: r.name, address: r.address, ...Object.fromEntries(labels.map(l => ["other:" + l, r.other[l] || ""])) },
    })),
  };
}

function connect(user) {
  first = true;
  email = user.email;
  loginStatus("명단을 불러오는 중…");
  stop = onSnapshot(people, { includeMetadataChanges: true }, snapshot => {
    // 아직 서버와 연결되지 않은 빈 결과를 '명단 없음'으로 착각하지 않는다.
    if (first && snapshot.metadata.fromCache) return;
    $("userName").textContent = snapshot.metadata.fromCache
      ? "연결이 끊겼습니다. 다시 연결되면 자동으로 최신 내용으로 바뀝니다."
      : `${email} · 온라인에 바로 저장되고 항상 최신 내용이 보입니다.`;
    records = snapshot.docs.map(d => ({ ...upgrade(d.data()), id: d.id }))
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    window.receive(view());
    if (first) {
      first = false;
      $("login").hidden = true;
      $("app").hidden = false;
      $("webControls").hidden = false;
      if (!records.length) openImport();
    }
  }, error => {
    stop = null;
    $("app").hidden = $("start").hidden = true;
    $("login").hidden = $("logoutDenied").hidden = false;
    $("loginButton").hidden = true;
    loginStatus(error.code === "permission-denied"
      ? `${user.email} 계정은 이 명단을 볼 수 없습니다. 허용된 계정으로 다시 로그인하거나 Firebase 규칙에 이메일을 추가해 주세요.`
      : explain(error));
  });
}

// ---------- 화면 → DB ----------
function explain(error) {
  return {
    "permission-denied": "저장 권한이 없습니다. 허용된 계정으로 로그인했는지 확인해 주세요.",
    "unavailable": "인터넷에 연결되지 않아 저장하지 못했습니다. 연결을 확인하고 다시 해 주세요.",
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

// 가족이 동시에 고쳐도 서로의 답을 지우지 않도록 바뀐 항목만 쓴다.
async function change(id, plan) {
  const ref = doc(people, id);
  await runTransaction(db, async tx => {
    const current = await tx.get(ref);
    if (!current.exists()) throw new Error("다른 기기에서 삭제된 사람입니다.");
    const record = upgrade(current.data());
    const read = ([group, key]) => (group ? record[group][key] : record[key]) || "";
    const items = plan(record, read).filter(item => read(item) !== item[2]);
    if (!items.length) return;
    if (!(current.data().v >= VERSION)) tx.update(ref, { v: VERSION, status: record.status });
    tx.update(ref, ...items.flatMap(([group, key, value]) => [group ? new FieldPath(group, key) : new FieldPath(key), value]));
    tx.set(doc(history), entry("edit", id, record.name, {
      changes: items.map(item => ({ label: item[0] ? item[1] : LABELS[item[1]], from: read(item), to: item[2] })),
    }));
  });
}

const actions = {
  "/api/people": async () => view(),
  "/api/update": async ({ id, field, value }) => {
    checkAnswers({ [field]: value });
    await change(id, () => [["status", COLUMNS[field], value]]);
  },
  "/api/fill": async ({ id, values, answers }) => {
    checkAnswers(answers);
    await change(id, (record, read) => {
      const items = [
        ...Object.entries(trimmed(values)).filter(([, v]) => v).map(([col, v]) => itemOf(col, v)),
        ...Object.entries(answers).filter(([, v]) => v).map(([f, v]) => ["status", COLUMNS[f], v]),
      ];
      if (items.some(read)) throw new Error("다른 기기에서 이미 입력한 항목이 있습니다. '나중에'를 누른 뒤 다시 열어 주세요.");
      return items;
    });
  },
  "/api/add": async ({ values, answers }) => {
    checkAnswers(answers);
    const { name, address, ...rest } = trimmed(values);
    if (!name || !address) throw new Error("이름과 주소를 입력해 주세요.");
    if (!answers.owner || !answers.received || !answers.sent) throw new Error("누구 컨택인지, 작년에 받았는지와 보냈는지를 선택해 주세요.");
    if (!navigator.onLine) throw new Error(explain({ code: "unavailable" }));
    const ref = doc(people), batch = writeBatch(db);
    batch.set(ref, {
      name, address, order: Date.now(), v: VERSION,
      status: Object.fromEntries(Object.entries(answers).filter(([, v]) => v).map(([f, v]) => [COLUMNS[f], v])),
      other: Object.fromEntries(Object.entries(rest).filter(([, v]) => v).map(([k, v]) => [k.slice(6), v])),
    });
    batch.set(doc(history), entry("add", ref.id, name));
    await batch.commit();
  },
  "/api/edit": async ({ id, values, before }) => {
    const changed = Object.entries(trimmed(values)).filter(([col, v]) => v !== (before[col] || ""));
    await change(id, () => changed.map(([col, v]) => itemOf(col, v)));
  },
  "/api/delete": async ({ id }) => {
    const ref = doc(people, id);
    await runTransaction(db, async tx => {
      const current = await tx.get(ref);
      if (!current.exists()) return;
      tx.delete(ref);
      tx.set(doc(history), entry("delete", id, current.data().name || "", { record: current.data() }));
    });
  },
  "/api/restore": async ({ id, name, record }) => {
    const ref = doc(people, id);
    await runTransaction(db, async tx => {
      if ((await tx.get(ref)).exists()) throw new Error("이미 명단에 있는 사람입니다.");
      tx.set(ref, record);
      tx.set(doc(history), entry("restore", id, name));
    });
  },
};

window.webApi = async (path, body) => {
  try {
    return await actions[path](body);
  } catch (error) {
    throw new Error(explain(error));
  }
};

// ---------- 변경 기록 ----------
const TYPES = { add: "새로 추가", edit: "수정", delete: "삭제", restore: "되살림", import: "Excel에서 가져옴" };

window.openHistory = async person => {
  const make = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  $("historyTitle").textContent = person ? `${person.name} 변경 기록` : "변경 기록";
  $("historyList").replaceChildren("불러오는 중…");
  if (!$("historyDialog").open) $("historyDialog").showModal();
  try {
    const found = await getDocsFromServer(person
      ? query(history, where("person", "==", person.id))
      : query(history, orderBy("at", "desc"), limit(200)));
    const entries = found.docs.map(d => d.data()).sort((a, b) => b.at.toMillis() - a.at.toMillis());
    $("historyList").replaceChildren(...entries.map(e => {
      const when = e.at.toDate().toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });
      const item = make("div", { className: "entry" },
        make("strong", { textContent: `${e.name || "(이름 없음)"} · ${TYPES[e.type] || e.type}` }),
        ...e.changes.map(c => make("div", { textContent: `${c.label}: ${c.from || "없음"} → ${c.to || "없음"}` })),
        make("div", { className: "sub", textContent: `${when} · ${e.by}` }));
      if (e.type === "delete" && !records.some(r => r.id === e.person)) {
        const button = make("button", { textContent: "되살리기", type: "button", className: "edit" });
        button.onclick = async () => {
          button.disabled = true;
          try {
            await window.webApi("/api/restore", { id: e.person, name: e.name, record: e.record });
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

// ---------- Excel (필요할 때만 불러온다) ----------
let py, loading;
function loadPython() {
  return loading ??= (async () => {
    const { loadPyodide } = await import("./vendor/pyodide.mjs");
    const get = async path => {
      const response = await fetch(path);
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

function tableOf(chosen) {
  const { fields, years } = view();
  const labels = fields.filter(f => f.kind === "other").map(f => f.label);
  return [["이름", OWNER, "주소", ...labels, ...years],
    ...chosen.map(r => [r.name, r.status[OWNER] || "", r.address, ...labels.map(l => r.other[l] || ""), ...years.map(y => r.status[y] || "")])];
}

const loginStatus = message => { $("loginStatus").textContent = message; };
const status = message => { $("startStatus").textContent = message; };
const guard = (show, action) => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    show(explain(error));
  }
};

$("backup").onclick = guard(window.showError, async () => {
  $("backup").disabled = true;
  try {
    await loadPython();
    const name = `홀리데이카드-${new Date().toLocaleDateString("sv")}.xlsx`;
    python("write", JSON.stringify(tableOf(records)), name);
    download(name, py.FS.readFile("/work/" + name));
  } finally {
    $("backup").disabled = false;
  }
});
$("exportList").onclick = event => {
  event.preventDefault();
  const rows = tableOf(records.filter(r => r.status[COLUMNS.send] === "예"));
  const text = rows.map(r => r.map(v => `"${v.replaceAll('"', '""')}"`).join(",")).join("\r\n");
  download(`${YEAR} 카드 발송 명단.csv`, "\ufeff" + text, "text/csv;charset=utf-8");
};

// ---------- Excel 가져오기 ----------
let sheets = null;

function openImport() {
  $("start").hidden = false;
  $("closeImport").hidden = !records.length;
  status("");
}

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
  const rest = p => Object.entries({ ...p.status, ...p.other }).map(([k, v]) => `${k}: ${v}`).join(", ");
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
  sheets = python("scan", file.name);
  $("sheet").replaceChildren(...sheets.map(s => new Option(s.title, s.title)));
  $("sheet").value = (sheets.find(s => s.names.length && s.addresses.length) || sheets[0]).title;
  $("extract").hidden = false;
  showColumns(true);
  status("");
}

$("sheet").onchange = guard(status, async () => showColumns(true));
$("headerRow").onchange = guard(status, async () => showColumns(false));
$("chooseFile").onclick = () => $("fileInput").click();
$("fileInput").onchange = guard(status, async () => {
  const file = $("fileInput").files[0];
  $("fileInput").value = "";
  if (file) await readFile(file);
});
$("openImport").onclick = openImport;
$("closeImport").onclick = () => { $("start").hidden = true; };
$("importPeople").onclick = guard(status, async () => {
  const fresh = preview();
  if (!navigator.onLine) throw new Error(explain({ code: "unavailable" }));
  $("importPeople").disabled = true;
  status(`${fresh.length}명을 저장하는 중…`);
  try {
    const start = Date.now();
    for (let i = 0; i < fresh.length; i += 400) {
      const batch = writeBatch(db);
      fresh.slice(i, i + 400).forEach((p, j) => batch.set(doc(people), { ...p, order: start + i + j }));
      batch.set(doc(history), entry("import", "", `${Math.min(400, fresh.length - i)}명`));
      await batch.commit();
    }
  } finally {
    $("importPeople").disabled = false;
  }
  status("");
  $("start").hidden = $("extract").hidden = true;
  window.startFill(); // 파일에 없던 항목을 바로 물어본다.
});

// DB 연결 전에 이 브라우저에 보관하던 주소록이 있으면 가져올 수 있게 한다.
const saved = await new Promise(resolve => {
  const open = indexedDB.open("holiday-cards", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("book");
  open.onerror = () => resolve(null);
  open.onsuccess = () => {
    const request = open.result.transaction("book").objectStore("book").get("current");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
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
  stop?.();
  await logout();
  location.reload(); // 화면과 메모리에 남은 명단을 지운다.
};
onUser(user => {
  stop?.();
  stop = null;
  if (user) {
    $("loginButton").hidden = true;
    return connect(user);
  }
  records = [];
  $("app").hidden = $("start").hidden = true;
  $("login").hidden = $("loginButton").hidden = false;
  loginStatus("");
});
