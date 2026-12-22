// 웹 버전: holiday_cards.py를 브라우저 안에서 실행한다. 주소록은 이 기기를 벗어나지 않는다.
import { loadPyodide } from "./vendor/pyodide.mjs";

const $ = id => document.getElementById(id);
const canWriteFiles = "showOpenFilePicker" in window;
let py, book = null; // book: { name, bytes, original, handle, modified, dirty }
let queue = Promise.resolve();

// ---------- 이 브라우저에 보관 ----------
function store(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("holiday-cards", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("book");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("book", mode);
      const request = action(tx.objectStore("book"));
      tx.oncomplete = () => { open.result.close(); resolve(request.result); };
      tx.onabort = tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}
const remember = value => store("readwrite", s => s.put(value, "current"));
const recall = () => store("readonly", s => s.get("current"));
const forget = () => store("readwrite", s => s.delete("current"));

// ---------- Python ----------
const ready = (async () => {
  py = await loadPyodide({ indexURL: new URL("./vendor/", import.meta.url).href });
  const get = async path => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`${path} (${response.status})`);
    return response.arrayBuffer();
  };
  const [openpyxl, etXmlfile, source] = await Promise.all([
    get("vendor/openpyxl-3.1.5-py2.py3-none-any.whl"),
    get("vendor/et_xmlfile-2.0.0-py3-none-any.whl"),
    get("holiday_cards.py"),
  ]);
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

def open_book(name, year):
    def action():
        global book
        book = app.AddressBook("/work/" + name, year)
    return attempt(action)

def scan(name):
    def action():
        global sheets
        sheets = app.read_sheets("/work/" + name)
        return [{"title": t, "columns": len(r[0]), "rows": r[:15], **app.guess(r)} for t, r in sheets.items()]
    return attempt(action)

def extracted(options, save_as=None):
    def action():
        o = json.loads(options)
        people = app.extract(sheets[o["title"]], o["header"], o["names"], o["addresses"])
        if save_as:
            app.write_extracted(people, "/work/" + save_as)
        return {"count": len(people), "noName": sum(not n for n, a in people),
                "noAddress": sum(not a for n, a in people), "sample": people[:8]}
    return attempt(action)

def call(path, body):
    return attempt(lambda: app.dispatch(book, path, json.loads(body)))
`);
})();

function python(name, ...args) {
  const result = JSON.parse(py.globals.get(name)(...args));
  if (result.error) throw new Error(result.error);
  return result.ok;
}

const filePath = () => "/work/" + book.name;

function loadBytes(bytes) {
  const now = new Date();
  // 1~2월은 아직 지난 연말 시즌으로 본다.
  const year = now.getFullYear() - (now.getMonth() < 2 ? 1 : 0);
  py.FS.writeFile(filePath(), bytes);
  python("open_book", book.name, year);
  book.bytes = bytes;
}

async function writeToDisk(bytes) {
  const writable = await book.handle.createWritable();
  try {
    await writable.write(bytes);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  book.modified = (await book.handle.getFile()).lastModified;
}

async function run(path, body) {
  if (!book) throw new Error("먼저 주소록을 열어 주세요.");
  if (path === "/api/people" || path === "/export") {
    if (book.handle) await reloadIfChanged();
    return python("call", path, "{}");
  }
  if (book.handle && await reloadIfChanged())
    throw new Error("주소록 파일이 다른 곳에서 바뀌어 다시 읽어야 합니다. 새로고침한 뒤 다시 해 주세요.");
  const before = book.bytes;
  const result = python("call", path, JSON.stringify(body));
  const after = py.FS.readFile(filePath());
  try {
    if (book.handle) await writeToDisk(after);
    await remember({ ...book, bytes: after, dirty: !book.handle });
  } catch (error) {
    if (!book.handle) {
      loadBytes(before);
      throw new Error("이 브라우저에 저장하지 못했습니다: " + error.message);
    }
    // 디스크에 쓰지 못했으면 화면도 실제 파일 내용으로 되돌린다.
    const file = await book.handle.getFile().catch(() => null);
    loadBytes(file ? new Uint8Array(await file.arrayBuffer()) : before);
    if (file) book.modified = file.lastModified;
    throw new Error("파일에 저장하지 못했습니다. 주소록이 Excel에 열려 있으면 닫고 다시 해 주세요. (" + error.message + ")");
  }
  book.bytes = after;
  book.dirty = !book.handle;
  showControls();
  return result;
}

async function reloadIfChanged() {
  const file = await book.handle.getFile();
  if (file.lastModified === book.modified) return false;
  loadBytes(new Uint8Array(await file.arrayBuffer()));
  book.modified = file.lastModified;
  return true;
}

// 연달아 눌러도 한 번에 하나씩 저장한다.
window.webApi = (path, body) => {
  const task = queue.then(() => run(path, body));
  queue = task.catch(() => {});
  return task;
};

// ---------- 열기와 내려받기 ----------
function download(name, data, type = "application/octet-stream") {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

async function openFile(file, handle, saved) {
  status("주소록을 여는 중…");
  await ready;
  const name = file ? file.name : saved.name;
  if (!/\.(xlsx|csv)$/i.test(name)) throw new Error(".xlsx 또는 .csv 파일만 쓸 수 있습니다. Excel에서 .xlsx로 다시 저장해 주세요.");
  const bytes = file ? new Uint8Array(await file.arrayBuffer()) : saved.bytes;
  const previous = book;
  book = { name, original: bytes, dirty: false, ...saved, handle, modified: file?.lastModified };
  try {
    loadBytes(bytes);
  } catch (error) {
    book = previous;
    throw error;
  }
  await remember(book).catch(() => {});
  $("start").hidden = true;
  $("app").hidden = false;
  showControls();
  await window.loadPeople();
}

function showControls() {
  $("webControls").hidden = false;
  $("saveNote").textContent = book.handle
    ? "답을 누르면 내 컴퓨터의 파일에 바로 저장됩니다."
    : book.dirty ? "변경 내용이 이 브라우저에만 있습니다. 끝나면 주소록을 내려받으세요." : "변경 내용은 이 브라우저에 보관됩니다.";
  $("downloadBook").hidden = !!book.handle;
  $("downloadOriginal").hidden = !book.handle;
}

const status = message => { $("startStatus").textContent = message; };
const attempt = action => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    if (error.name === "AbortError") return status("");
    status(error.message);
  }
};

$("openBook").onclick = attempt(async () => {
  if (!canWriteFiles) return $("fileInput").click();
  const [handle] = await showOpenFilePicker({
    types: [{ description: "주소록", accept: {
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"], "text/csv": [".csv"] } }],
  });
  if (await handle.requestPermission({ mode: "readwrite" }) !== "granted")
    throw new Error("파일에 저장하려면 편집 권한을 허용해 주세요.");
  await openFile(await handle.getFile(), handle);
});
$("fileInput").onchange = attempt(async () => {
  const file = $("fileInput").files[0];
  $("fileInput").value = "";
  if (file) await openFile(file, null);
});
$("downloadBook").onclick = async () => {
  await queue;
  download(book.name, book.bytes);
};
$("downloadOriginal").onclick = () => download("원본-" + book.name, book.original);
$("closeBook").onclick = async () => {
  await queue;
  if (book.dirty && !confirm("변경한 주소록을 내려받으셨나요? 닫으면 이 브라우저에 보관된 내용이 지워집니다.")) return;
  await forget();
  location.reload();
};
$("exportList").onclick = async event => {
  event.preventDefault();
  try {
    const { name, text } = await window.webApi("/export");
    download(name, "\ufeff" + text, "text/csv;charset=utf-8");
  } catch (error) {
    window.showError(error.message);
  }
};

// ---------- 이름·주소 추출 ----------
let source = null; // { name, sheets }

function options() {
  const checked = kind => [...document.querySelectorAll(`#columns input[data-kind=${kind}]:checked`)].map(i => +i.value);
  return { title: $("sheet").value, header: +$("headerRow").value, names: checked("names"), addresses: checked("addresses") };
}

function preview() {
  const chosen = options();
  const result = python("extracted", JSON.stringify(chosen));
  const row = (cells, tag) => {
    const tr = document.createElement("tr");
    for (const cell of cells) tr.append(Object.assign(document.createElement(tag), { textContent: cell || "(비어 있음)" }));
    return tr;
  };
  $("preview").replaceChildren(row(["이름", "주소"], "th"), ...result.sample.map(r => row(r, "td")));
  $("extractNote").textContent = `${result.count}명 추출 · 이름 없음 ${result.noName} · 주소 없음 ${result.noAddress}` +
    (result.count > result.sample.length ? ` · 처음 ${result.sample.length}명만 미리보기` : "");
  $("makeBook").disabled = !chosen.names.length || !chosen.addresses.length || !result.count;
}

function showColumns(useGuess) {
  const sheet = source.sheets.find(s => s.title === $("sheet").value);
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
      input.onchange = preview;
      const label = document.createElement("label");
      label.append(input, example ? `${title} (예: ${example})` : title);
      box.append(label);
    }
    return box;
  }));
  preview();
}

async function startExtract(file) {
  status("파일을 읽는 중…");
  await ready;
  if (!/\.(xlsx|csv)$/i.test(file.name)) throw new Error(".xlsx 또는 .csv 파일만 쓸 수 있습니다. Excel에서 .xlsx로 다시 저장해 주세요.");
  py.FS.writeFile("/work/" + file.name, new Uint8Array(await file.arrayBuffer()));
  source = { name: file.name, sheets: python("scan", file.name) };
  $("sheet").replaceChildren(...source.sheets.map(s => new Option(s.title, s.title)));
  $("sheet").value = (source.sheets.find(s => s.names.length && s.addresses.length) || source.sheets[0]).title;
  $("extract").hidden = false;
  showColumns(true);
  status("");
}

$("sheet").onchange = () => showColumns(true);
$("headerRow").onchange = () => showColumns(false);
$("extractBook").onclick = () => $("extractInput").click();
$("extractInput").onchange = attempt(async () => {
  const file = $("extractInput").files[0];
  $("extractInput").value = "";
  if (file) await startExtract(file);
});
$("makeBook").onclick = attempt(async () => {
  const last = await recall().catch(() => null);
  if (last?.dirty && !confirm(`내려받지 않은 '${last.name}'의 변경 내용이 이 브라우저에 있습니다. 새 주소록으로 바꿀까요?`)) return;
  const name = source.name.replace(/\.[^.]+$/, "") + "-이름주소.xlsx";
  python("extracted", JSON.stringify(options()), name);
  await openFile(new File([py.FS.readFile("/work/" + name)], name), null);
  book.dirty = true; // 아직 이 브라우저에만 있는 새 파일이다.
  await remember(book);
  showControls();
  window.startFill(); // 파일에 없던 항목을 바로 물어본다.
});

const saved = await recall().catch(() => null);
if (saved) {
  $("resume").hidden = false;
  $("resume").textContent = `이어서 열기: ${saved.name}`;
  $("resume").onclick = attempt(async () => {
    if (!saved.handle) return openFile(null, null, saved);
    if (await saved.handle.requestPermission({ mode: "readwrite" }) !== "granted")
      throw new Error("파일에 저장하려면 편집 권한을 허용해 주세요.");
    await openFile(await saved.handle.getFile(), saved.handle);
  });
}
status("프로그램을 준비하는 중… (처음에는 조금 걸립니다)");
$("openBook").disabled = $("extractBook").disabled = false;
ready.then(() => status(""), error => status("프로그램을 불러오지 못했습니다. 새로고침해 주세요. (" + error.message + ")"));
