import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { cpp } from "@codemirror/lang-cpp";
import { go } from "@codemirror/lang-go";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { oneDark } from "@codemirror/theme-one-dark";
import { yCollab } from "y-codemirror.next";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import {
  ArrowDown, ArrowLeft, ArrowRight, Check, Code2, Copy, ExternalLink,
  Github, Link2, LoaderCircle, Play, Radio, Share2, ShieldCheck, Users,
} from "lucide-react";

const API = import.meta.env.VITE_API_URL || "http://localhost:8000";
type Language = "python" | "javascript" | "cpp" | "java" | "go";
type Presence = { name?: string; color?: string; cursor?: number; selection?: number };
type RoomInfo = { room_id: string; token: string };

const colors = ["#ff9478", "#a78bfa", "#71cfb5", "#f0c96a", "#75a6ff"];
const extensions = { python, javascript, cpp, java, go };
const starter: Record<Language, string> = {
  python: "def summarize(values):\n    return {\n        \"count\": len(values),\n        \"total\": sum(values),\n        \"average\": sum(values) / len(values) if values else 0,\n    }\n\nprint(summarize([4, 8, 15, 16, 23, 42]))\n",
  javascript: "const summarize = (values) => ({\n  count: values.length,\n  total: values.reduce((a, b) => a + b, 0),\n  average: values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0,\n});\n\nconsole.log(summarize([4, 8, 15, 16, 23, 42]));\n",
  cpp: "#include <iostream>\n#include <vector>\n#include <numeric>\n\nint main() {\n    std::vector<int> values{4, 8, 15, 16, 23, 42};\n    const int total = std::accumulate(values.begin(), values.end(), 0);\n    std::cout << \"count: \" << values.size() << \", total: \" << total << \", average: \" << static_cast<double>(total) / values.size() << '\\n';\n}\n",
  java: "import java.util.List;\n\npublic class Main {\n    public static void main(String[] args) {\n        List<Integer> values = List.of(4, 8, 15, 16, 23, 42);\n        int total = values.stream().mapToInt(Integer::intValue).sum();\n        System.out.printf(\"count: %d, total: %d, average: %.2f%n\", values.size(), total, (double) total / values.size());\n    }\n}\n",
  go: "package main\n\nimport \"fmt\"\n\nfunc main() {\n    values := []int{4, 8, 15, 16, 23, 42}\n    total := 0\n    for _, value := range values { total += value }\n    fmt.Printf(\"count: %d, total: %d, average: %.2f\\n\", len(values), total, float64(total)/float64(len(values)))\n}\n",
};

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: "Request failed" }));
    throw new Error(error.detail || "Request failed");
  }
  return response.json();
}

function encode(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary);
}

function decode(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

class RoomProvider {
  readonly awareness: Awareness;
  readonly clientId = crypto.randomUUID();
  private socket?: WebSocket;
  private reconnectTimer?: number;
  private ready = false;
  private disposed = false;
  onStatus?: (status: boolean) => void;

  constructor(private doc: Y.Doc, private roomId: string, private token: string, private name: string) {
    this.awareness = new Awareness(doc);
    const color = colors[Math.floor(Math.random() * colors.length)];
    this.awareness.setLocalStateField("user", { name, color });
    this.connect();
    this.doc.on("update", this.onDocumentUpdate);
    this.awareness.on("update", this.onAwarenessUpdate);
  }

  private connect = () => {
    const socketUrl = API.replace(/^http/, "ws") + `/ws/${this.roomId}?token=${encodeURIComponent(this.token)}`;
    this.socket = new WebSocket(socketUrl);
    this.socket.onopen = () => {
      this.ready = true;
      this.onStatus?.(true);
      this.socket?.send(JSON.stringify({ type: "sync_request" }));
      const current = Y.encodeStateAsUpdate(this.doc);
      if (current.length > 2) this.send({ type: "document_update", update: encode(current) });
      const state = this.awareness.getStates();
      if (state.size) this.sendAwareness([...state.keys()]);
    };
    this.socket.onmessage = ({ data }) => {
      try {
        const event = JSON.parse(data as string);
        if (event.sender === this.clientId) return;
        if (event.type === "document_update" && event.update) {
          Y.applyUpdate(this.doc, decode(event.update), this);
        } else if (event.type === "sync_request") {
          this.send({ type: "document_update", update: encode(Y.encodeStateAsUpdate(this.doc)) });
          const states = this.awareness.getStates();
          if (states.size) this.sendAwareness([...states.keys()]);
        } else if (event.type === "awareness_update" && event.update) {
          applyAwarenessUpdate(this.awareness, decode(event.update), event.sender || "remote");
        }
      } catch (error) {
        console.error("Could not apply room update", error);
      }
    };
    this.socket.onclose = () => {
      this.ready = false;
      this.onStatus?.(false);
      if (!this.disposed) this.reconnectTimer = window.setTimeout(() => {
        if (!this.disposed) this.connect();
      }, 1400);
    };
  };

  private onDocumentUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== this) this.send({ type: "document_update", update: encode(update) });
  };

  private onAwarenessUpdate = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
    this.sendAwareness([...added, ...updated, ...removed]);
  };

  private sendAwareness(clientIds: number[]) {
    if (!clientIds.length) return;
    this.send({ type: "awareness_update", update: encode(encodeAwarenessUpdate(this.awareness, clientIds)) });
  }

  private send(payload: object) {
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  destroy() {
    this.disposed = true;
    this.doc.off("update", this.onDocumentUpdate);
    this.awareness.setLocalState(null);
    this.awareness.off("update", this.onAwarenessUpdate);
    this.awareness.destroy();
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
  }
}

function nameFromStorage(): string {
  return localStorage.getItem("codesync:name") || "Guest";
}

function saveName(name: string) {
  localStorage.setItem("codesync:name", name.trim() || "Guest");
}

function Avatar({ name, color }: { name: string; color: string }) {
  return <span className="avatar" style={{ "--avatar": color } as CSSProperties} title={name}>{name.slice(0, 1).toUpperCase()}</span>;
}

function Landing({ onCreate }: { onCreate: (name: string) => Promise<void> }) {
  const [name, setName] = useState(nameFromStorage());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    if (!name.trim()) return;
    setBusy(true);
    setError("");
    try {
      saveName(name);
      await onCreate(name.trim());
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Could not create a room");
      setBusy(false);
    }
  }

  return <main className="landing-shell">
    <header className="landing-nav"><a className="wordmark" href="#top"><span className="brand-glyph"><Code2 size={17} /></span>codesync<span className="wordmark-dot">.</span></a><span className="nav-caption"><i /> REAL-TIME WORKSPACE</span><a className="nav-github" href="https://github.com/akashr-806" target="_blank" rel="noreferrer"><Github size={15} /> GitHub <ExternalLink size={12} /></a></header>
    <section className="landing-hero" id="top">
      <div className="hero-left"><p className="overline"><span>01</span> COLLABORATION, WITHOUT THE HANDOFF</p><h1>Good ideas<br />get <em>better</em><br />together<span className="period">.</span></h1><p className="hero-lede">A shared coding room for thinking out loud, making changes together, and seeing what works.</p><div className="create-panel"><label htmlFor="display-name">YOUR NAME IN THE ROOM</label><div className="create-row"><input id="display-name" maxLength={40} value={name} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && void create()} placeholder="e.g. Akash" /><button onClick={() => void create()} disabled={busy || !name.trim()}>{busy ? <LoaderCircle className="spin" size={17} /> : <>Create a room <ArrowRight size={16} /></>}</button></div>{error && <p className="form-error">{error}</p>}<small>No account setup. Invite collaborators with a private room link.</small></div><div className="hero-foot"><span><ShieldCheck size={13} /> Rooms are link-only</span><span><Radio size={13} /> Live by default</span></div></div>
      <div className="hero-right"><div className="hero-window"><div className="window-top"><div className="window-dots"><i /><i /><i /></div><span>workspace / analyze.py</span><div className="live-state"><i /> LIVE</div></div><div className="window-body"><aside className="file-rail"><span>EXPLORER</span><b>⌄ src</b><p><i>py</i> analyze.py</p><p><i>py</i> helpers.py</p><b>⌄ data</b><p><i className="csv">▦</i> sample.csv</p></aside><div className="code-preview"><div className="code-lines"><span className="ln">01</span><span><i>import</i> pandas <i>as</i> pd</span><span className="ln">02</span><span className="empty"> </span><span className="ln">03</span><span>data = pd.<b>read_csv</b>(<s>"sample.csv"</s>)</span><span className="ln">04</span><span><i>def</i> <b>summarize</b>(frame):</span><span className="ln">05</span><span className="indent"><i>return</i> frame.describe()</span><span className="ln">06</span><span className="empty"> </span><span className="ln">07</span><span>summary = <b>summarize</b>(data)</span><span className="ln">08</span><span>print(summary)</span></div><span className="demo-cursor cursor-a">A</span><span className="demo-cursor cursor-b">J</span><span className="selection-highlight">describe</span></div></div><div className="window-bottom"><div><span className="presence-a">A</span><span className="presence-b">J</span><span>2 people in this room</span></div><div className="sync-ok"><i /> SYNCED</div></div></div><div className="hero-note-card"><span className="note-icon"><Share2 size={14} /></span><span><b>Stay in the flow</b><small>Share the room. Solve it together.</small></span><ArrowDown size={15} /></div><span className="hero-index">CS / 001 <i>—</i> COLLABORATIVE EDITOR</span></div>
    </section>
    <section className="capability-strip"><span>THE LOOP</span><b>Write</b><i>↗</i><b>Sync</b><i>↗</i><b>Run</b><span className="strip-note">A little less context switching.</span></section>
    <section className="landing-details"><div><span className="overline"><span>02</span> BUILT FOR THE MOMENT OF “WAIT, TRY THIS”</span><h2>Shared context.<br /><em>Faster understanding.</em></h2></div><div className="detail-list"><article><span>01 / EDIT</span><h3>One document, shared</h3><p>Yjs merges concurrent changes so collaborators can keep editing without overwriting each other.</p></article><article><span>02 / PRESENCE</span><h3>See who’s there</h3><p>Live presence and cursor indicators make the room feel like a working session, not a file handoff.</p></article><article><span>03 / RUN</span><h3>Try the idea safely</h3><p>Run short Python, JavaScript, and C++ snippets in disposable containers with network access disabled.</p></article></div></section>
    <footer className="landing-footer"><a className="wordmark" href="#top"><span className="brand-glyph"><Code2 size={16} /></span>codesync<span className="wordmark-dot">.</span></a><span>AN EXPERIMENT IN BUILDING TOGETHER</span><a href="https://github.com/akashr-806" target="_blank" rel="noreferrer">SOURCE <ExternalLink size={12} /></a></footer>
  </main>;
}

function Room({ roomId }: { roomId: string }) {
  const [name, setName] = useState(nameFromStorage());
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [output, setOutput] = useState("Run your code to see the output here.");
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [language, setLanguage] = useState<Language>("python");
  const providerRef = useRef<RoomProvider | null>(null);
  const doc = useMemo(() => new Y.Doc(), [roomId]);
  const [provider, setProvider] = useState<RoomProvider | null>(null);
  const [participants, setParticipants] = useState<Presence[]>([]);
  const source = doc.getText("source");

  useEffect(() => {
    saveName(name);
    let live = true;
    const saved = sessionStorage.getItem(`codesync:token:${roomId}`);
    const join = saved ? Promise.resolve({ room_id: roomId, token: saved }) : post<RoomInfo>(`/api/rooms/${roomId}/join`, { name });
    join.then((room) => {
      if (!live) return;
      sessionStorage.setItem(`codesync:token:${roomId}`, room.token);
      setToken(room.token);
      const session = new RoomProvider(doc, roomId, room.token, name);
      providerRef.current = session;
      setProvider(session);
      session.onStatus = setConnected;
    }).catch((issue) => {
      if (live) setError(issue instanceof Error ? issue.message : "Could not join this room");
    });
    return () => {
      live = false;
      providerRef.current?.destroy();
      providerRef.current = null;
      doc.destroy();
    };
    // Room lifecycle belongs to this room id; the token is fetched once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  useEffect(() => {
    if (!provider) return;
    const refresh = () => {
      const values = [...provider.awareness.getStates().entries()]
        .filter(([id]) => id !== doc.clientID)
        .map(([, state]) => state.user as Presence)
        .filter(Boolean);
      const localUser = provider.awareness.getStates().get(doc.clientID)?.user as Presence | undefined;
      setParticipants([{ name, color: localUser?.color || colors[0] }, ...values]);
    };
    provider.awareness.on("change", refresh);
    refresh();
    return () => provider.awareness.off("change", refresh);
  }, [provider, doc, name]);

  useEffect(() => {
    if (source.length === 0) source.insert(0, starter[language]);
  }, [source, language]);

  const fallbackAwareness = useMemo(() => new Awareness(doc), [doc]);
  useEffect(() => () => fallbackAwareness.destroy(), [fallbackAwareness]);
  const editorExtensions = useMemo(() => [extensions[language](), yCollab(source, provider?.awareness ?? fallbackAwareness)], [language, provider, source, fallbackAwareness]);

  async function copyInvite() {
    await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}?room=${roomId}`);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1700);
  }

  async function run() {
    setRunning(true);
    setOutput("Starting isolated runner…");
    try {
      const result = await fetch(`${API}/api/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ language, code: source.toString() }),
      });
      const payload = await result.json();
      if (!result.ok) throw new Error(payload.detail || "Execution failed");
      setOutput(`${payload.output || "(no output)"}${payload.truncated ? "\n…output truncated" : ""}`);
    } catch (issue) {
      setOutput(issue instanceof Error ? issue.message : "Could not run this snippet");
    } finally {
      setRunning(false);
    }
  }

  if (error) return <main className="room-error"><div className="error-card"><span className="brand-glyph"><Code2 /></span><h1>Can’t open this room.</h1><p>{error}</p><a className="primary-button" href="/">Back to CodeSync <ArrowRight size={15} /></a></div></main>;

  return <main className="room-app"><header className="room-header"><a className="wordmark" href="/"><span className="brand-glyph"><Code2 size={16} /></span>codesync<span className="wordmark-dot">.</span></a><div className="room-crumb"><span>ROOM</span><b>{roomId.slice(0, 7).toUpperCase()}</b><i>·</i><span className={connected ? "connection is-live" : "connection"}><i /> {connected ? "CONNECTED" : "CONNECTING"}</span></div><div className="room-header-actions"><div className="participant-stack">{participants.slice(0, 4).map((person, index) => <Avatar key={`${person.name}-${index}`} name={person.name || "Guest"} color={person.color || colors[index % colors.length]} />)}<span className="participant-count"><Users size={13} /> {participants.length || 1}</span></div><button className="invite-button" onClick={() => void copyInvite()}>{copied ? <Check size={14} /> : <Link2 size={14} />}{copied ? "Copied" : "Invite"}</button></div></header>
      <section className="room-toolbar"><div className="file-label"><span className="file-icon">{language === "python" ? "Py" : language === "cpp" ? "C++" : language === "java" ? "Java" : language === "go" ? "Go" : "JS"}</span><b>main.{language === "python" ? "py" : language === "cpp" ? "cpp" : language === "javascript" ? "js" : language === "java" ? "java" : "go"}</b><span className="unsaved-dot" /></div><div className="toolbar-right"><label htmlFor="language">LANGUAGE</label><select id="language" value={language} onChange={(event) => setLanguage(event.target.value as Language)}><option value="python">Python</option><option value="javascript">JavaScript</option><option value="cpp">C++</option><option value="java">Java</option><option value="go">Go</option></select><button className="run-button" onClick={() => void run()} disabled={running || !connected}>{running ? <LoaderCircle className="spin" size={14} /> : <Play size={14} fill="currentColor" />} Run <kbd>⌘ ↵</kbd></button></div></section>
    <section className="workspace"><div className="editor-pane"><div className="pane-heading"><span>EDITOR</span><span>SHARED DOCUMENT</span></div><div className="editor-wrap"><CodeMirror value={source.toString()} onChange={() => {}} extensions={editorExtensions} theme={oneDark} basicSetup={{ lineNumbers: true, foldGutter: true, highlightActiveLine: true, autocompletion: true }} height="100%" /></div><div className="editor-status"><span><i /> UTF-8</span><span>{language.toUpperCase()}</span><span>YJS SYNC</span></div></div><aside className="side-pane"><div className="side-pane-heading"><span>SESSION</span><span className="session-live"><i /> LIVE</span></div><div className="session-card"><div className="session-card-top"><span className="session-glyph"><Users size={15} /></span><span className="session-tag">ROOM LINK</span></div><h3>Think out loud.</h3><p>Invite someone in and work through the problem together.</p><button className="copy-room" onClick={() => void copyInvite()}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copied to clipboard" : "Copy invite link"}</button></div><div className="people-panel"><div className="subhead"><span>HERE NOW</span><b>{participants.length}</b></div>{participants.map((person, index) => <div className="person-row" key={`${person.name}-${index}`}><Avatar name={person.name || "Guest"} color={person.color || colors[index % colors.length]} /><span><b>{person.name || "Guest"}</b><small>{index === 0 ? "You" : "Collaborator"}</small></span><i className="online-dot" /></div>)}</div><div className="sandbox-note"><ShieldCheck size={14} /><span><b>Sandboxed execution</b><small>Each run uses a fresh, network-disabled container.</small></span></div><a className="repo-note" href="https://github.com/akashr-806/codesync" target="_blank" rel="noreferrer"><Github size={13} /> View source <ExternalLink size={11} /></a></aside></section>
    <section className="output-pane"><div className="output-heading"><span><span className="terminal-icon">›_</span> OUTPUT</span><span>{running ? "RUNNING" : "READY"}</span></div><pre>{output}</pre></section><footer className="room-footer"><span><span className="brand-glyph mini"><Code2 size={12} /></span> codesync / <b>Shared by design.</b></span><span>ROOM HISTORY EXPIRES AFTER 8 HOURS</span><a href="/">LEAVE ROOM <ArrowLeft size={12} /></a></footer>
  </main>;
}

export default function App() {
  const [roomId, setRoomId] = useState(new URLSearchParams(window.location.search).get("room"));

  useEffect(() => {
    const onPop = () => setRoomId(new URLSearchParams(window.location.search).get("room"));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  async function createRoom(name: string) {
    const room = await post<RoomInfo>("/api/rooms", { name });
    sessionStorage.setItem(`codesync:token:${room.room_id}`, room.token);
    window.history.pushState({}, "", `?room=${room.room_id}`);
    setRoomId(room.room_id);
  }

  return roomId ? <Room roomId={roomId} /> : <Landing onCreate={(name) => createRoom(name)} />;
}
