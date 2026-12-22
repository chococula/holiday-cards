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
$("openBook").disabled = false;
ready.then(() => status(""), error => status("프로그램을 불러오지 못했습니다. 새로고침해 주세요. (" + error.message + ")"));
