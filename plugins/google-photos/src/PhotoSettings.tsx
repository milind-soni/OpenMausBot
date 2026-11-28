import { useEffect, useState } from "react";
import { getMausbotBridge, openExternal } from "../../sdk/index.ts";
import type { PhotoAlbum, PhotoFrameStatus, PhotoImport } from "../../../shared/dashboard-photos.ts";

type Link = { id: string; url: string; pollMs?: number };
const button = "cursor-pointer disabled:cursor-not-allowed rounded-full border border-hairline px-3 py-1.5 text-sm font-medium hover:bg-inset focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const field = "min-w-0 rounded-lg border border-hairline bg-card px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-focus";

async function request<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  const frame = getMausbotBridge().photoFrame;
  if (!frame) throw new Error("Open the photo frame settings to configure Google Photos.");
  return await frame.request({ action, ...params }) as T;
}

export function PhotoSettings() {
  const [status, setStatus] = useState<PhotoFrameStatus>();
  const [albums, setAlbums] = useState<PhotoAlbum[]>([]);
  const [album, setAlbum] = useState("");
  const [title, setTitle] = useState("HausMaus");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [managing, setManaging] = useState(false);
  const [creating, setCreating] = useState(false);
  const [previewCount, setPreviewCount] = useState<number>();
  const [auth, setAuth] = useState<Link>();
  const [picker, setPicker] = useState<Link>();
  const [polling, setPolling] = useState(false);
  const [selection, setSelection] = useState<PhotoImport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const albumTitle = albums.find((item) => item.id === album)?.title;
  const running = selection?.stage === "importing";
  const failed = selection?.photos.filter((photo) => photo.status === "failed").length ?? 0;

  async function loadAlbums(saved?: string | null) {
    const result = await request<{ albums: PhotoAlbum[] }>("albums");
    setAlbums(result.albums);
    if (saved && result.albums.some(({ id }) => id === saved)) setAlbum(saved);
  }

  async function load(continueSetup = false) {
    const next = await request<PhotoFrameStatus>("status");
    setStatus(next);
    if (next.connected && next.canConfigure) await loadAlbums(next.albumId);
    setStep(next.connected ? next.albumId ? 3 : 2 : 1);
    setManaging(continueSetup);
    if (!next.canConfigure || !next.available) return;
    let pending: { auth?: Link; picker?: Link; albumId?: string; selection?: PhotoImport };
    try {
      pending = await request<typeof pending>("resume");
    } catch (value) {
      if (value instanceof Error && value.message === "Invalid photo frame request.") {
        throw new Error("The photo frame server may be out of date. Restart the server and reload this page.");
      }
      throw value;
    }
    if (pending.auth) {
      setManaging(true);
      setStep(1);
      setAuth(pending.auth);
      setPolling(true);
    } else if (pending.picker && pending.albumId) {
      setManaging(true);
      setStep(3);
      setAlbum(pending.albumId);
      setPicker(pending.picker);
      setSelection(pending.selection);
      setPolling(pending.selection?.stage === "picking" || pending.selection?.stage === "importing");
      if (pending.selection?.stage === "complete") {
        const preview = await request<{ photos: string[] }>("preview", { albumId: pending.albumId });
        setPreviewCount(preview.photos.length);
      }
    }
  }

  function showError(value: unknown) {
    const message = value instanceof Error ? value.message : String(value);
    setError(message);
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (value) {
      showError(value);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void run(load);
  }, []);

  useEffect(() => {
    if (!auth || !polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await request<{ connected: boolean }>("finish", { id: auth.id });
        if (stopped) return;
        if (!result.connected) {
          timer = setTimeout(poll, 3000);
          return;
        }
        setAuth(undefined);
        setPolling(false);
        setAlbum("");
        await run(() => load(true));
      } catch (value) {
        if (stopped) return;
        setAuth(undefined);
        setPolling(false);
        showError(value);
      }
    };
    timer = setTimeout(poll, 2500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [auth, polling]);

  useEffect(() => {
    if (!picker || !polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await request<PhotoImport>("selection", { id: picker.id });
        if (stopped) return;
        setSelection(next);
        if (next.stage === "picking" || next.stage === "importing") {
          timer = setTimeout(poll, next.pollMs ?? 3000);
          return;
        }
        setPolling(false);
        if (next.stage === "complete") {
          const added = next.photos.filter(({ status }) => status === "added").length;
          setNotice(`${added} ${added === 1 ? "photo" : "photos"} added to this album.`);
          if (added) {
            const preview = await request<{ photos: string[] }>("preview", { albumId: album });
            setPreviewCount(preview.photos.length);
          }
        }
      } catch (value) {
        if (stopped) return;
        setPolling(false);
        showError(value);
      }
    };
    timer = setTimeout(poll, running ? 3000 : picker.pollMs ?? 4000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [album, picker, polling, running]);

  const cancel = () => {
    const id = auth?.id ?? picker?.id;
    if (id && !running) void request("cancel", { id }).catch(() => {});
    setPolling(false);
    setAuth(undefined);
    setPicker(undefined);
    setSelection(undefined);
  };
  const changeAlbum = (id: string) => {
    cancel();
    setAlbum(id);
    setPreviewCount(undefined);
    void request("clear-preview").catch(() => {});
    setNotice("");
    setError("");
  };
  const connect = () => run(async () => {
    cancel();
    const link = await request<Link>("connect");
    setAuth(link);
    await openExternal(link.url);
    setPolling(true);
  });
  const create = () => run(async () => {
    const created = await request<PhotoAlbum>("create", { title });
    setAlbums((previous) => [...previous, created]);
    changeAlbum(created.id);
    setTitle("HausMaus");
    setCreating(false);
    setNotice(`Album “${created.title}” created. Pick photos to add to it.`);
  });
  const pick = () => run(async () => {
    cancel();
    const link = await request<Link>("pick", { albumId: album });
    setPicker(link);
    await openExternal(link.url);
    setPolling(true);
  });
  const openLink = (link: Link) => run(async () => {
    await openExternal(link.url);
    setPolling(true);
  });
  const add = () => run(async () => {
    if (!picker) return;
    setSelection(await request<PhotoImport>("import", { id: picker.id }));
    setPolling(true);
  });
  const save = (id: string | null) => run(async () => {
    await request("save", { albumId: id });
    setStatus((previous) => previous && { ...previous, albumId: id });
    setNotice(id ? "Photo frame enabled." : "Photo frame disabled.");
    cancel();
    setManaging(!id);
    if (!id) setStep(2);
    else await request("show-frame");
  });

  const showAlbum = () => run(async () => {
    setStep(3);
    const preview = await request<{ photos: string[] }>("preview", { albumId: album });
    setPreviewCount(preview.photos.length);
  });
  const openSetup = (next: 2 | 3) => {
    setManaging(true);
    setStep(next);
    if (next === 3 && album) void showAlbum();
  };
  const closeSetup = () => {
    cancel();
    void request("clear-preview").catch(() => {});
    setManaging(false);
  };
  const finishSetup = () => {
    closeSetup();
    void request("show-frame").catch(showError);
  };
  const added = selection?.photos.filter((photo) => photo.status === "added").length ?? 0;
  const canActivate = Boolean(previewCount || added);
  const active = Boolean(status?.albumId);

  return <section aria-label="Photo Frame" className="space-y-3 p-1 text-sm">
    {error && <p role="alert" className="text-danger">{error}</p>}
    {notice && <p role="status" className="text-ink-secondary">{notice}</p>}
    {!status && <button type="button" className={button} disabled={busy} onClick={() => void run(load)}>{busy ? "Loading…" : "Try again"}</button>}
    {status && !status.available && <p className="text-ink-secondary">The photo frame uses a separate Google connection from Connected Apps. Ask your server admin to set up Google sign-in for the photo frame.</p>}
    {status?.available && !status.canConfigure && <p className="text-ink-secondary">A bot editor can configure the photo frame.</p>}
    {status?.available && status.canConfigure && !managing && <div className="space-y-3">
      {active ? <>
        <p role="status">Photo Frame · On</p>
        <p className="text-ink-secondary">Album: {albums.find((item) => item.id === status.albumId)?.title ?? "Selected album"}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy} onClick={() => openSetup(3)}>Add photos</button>
          <button type="button" className={button} disabled={busy} onClick={() => openSetup(2)}>Manage</button>
        </div>
      </> : <>
        <p className="text-ink-secondary">Show your favorite Google Photos on this screen.</p>
        <button type="button" className={button} onClick={() => { setManaging(true); setStep(status.connected ? 2 : 1); }}>Set up photo frame</button>
      </>}
    </div>}
    {status?.available && status.canConfigure && managing && <div className="space-y-4">
      <h3 className="font-semibold">Set up photo frame</h3>
      <ol aria-label="Setup progress" className="space-y-3">
        <li className="space-y-2">
          <button type="button" className="cursor-pointer text-left font-medium disabled:cursor-not-allowed" aria-current={step === 1 ? "step" : undefined} disabled={busy || running || (!status.connected && step !== 1)} onClick={() => setStep(1)}>
            1. Connect Google Photos {status.connected && !auth ? "· Connected" : ""}
          </button>
          {step === 1 && <div className="space-y-2 pl-4">
            {status.connected && !auth ? <>
              <p role="status" className="text-ink-secondary">Google Photos connected.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button} disabled={busy} onClick={() => setStep(2)}>Continue</button>
                <button type="button" className={button} disabled={busy} onClick={() => void connect()}>Change account</button>
              </div>
            </> : <>
              <p className="text-ink-secondary">Choose the Google account that contains the photos you want to display.</p>
              {!auth && <button type="button" className={button} disabled={busy} onClick={() => void connect()}>Connect Google Photos</button>}
              {auth && <div className="space-y-2">
                <p role="status" className="text-ink-secondary">Finish signing in with Google, then return here.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={button} disabled={busy} onClick={() => void openLink(auth)}>Continue to Google</button>
                  <button type="button" className={button} onClick={cancel}>Cancel sign-in</button>
                </div>
              </div>}
            </>}
          </div>}
        </li>
        <li className="space-y-2">
          <button type="button" className="cursor-pointer text-left font-medium disabled:cursor-not-allowed disabled:opacity-50" aria-current={step === 2 ? "step" : undefined} disabled={!status.connected || busy || running || Boolean(auth)} onClick={() => setStep(2)}>
            2. Choose an album {album && step !== 2 ? `· ${albumTitle ?? "Selected"}` : ""}
          </button>
          {step === 2 && status.connected && !auth && <div className="space-y-3 pl-4">
            <p className="text-ink-secondary">Choose an album created by HausMaus or create a new one. Existing Google Photos albums can’t be selected here.</p>
            {albums.length > 0 && <label className="flex flex-wrap items-center gap-2"><span>Photo frame album</span>
              <select className={field} value={album} disabled={busy} onChange={(event) => changeAlbum(event.target.value)}>
                <option value="">Choose an album</option>
                {albums.map(({ id, title: name }) => <option key={id} value={id}>{name}{id === status.albumId ? " (in use)" : ""}</option>)}
              </select>
            </label>}
            {(creating || albums.length === 0) ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void create(); }}>
              <label className="flex flex-wrap items-center gap-2"><span>New album name</span>
                <input className={field} maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
              <button type="button" className={button} disabled={busy || !title.trim()} onClick={() => void create()}>Create album</button>
              {albums.length > 0 && <button type="button" className={button} onClick={() => setCreating(false)}>Cancel</button>}
            </form> : <button type="button" className={button} disabled={busy} onClick={() => setCreating(true)}>Create new album</button>}
            {album && <div><button type="button" className={button} disabled={busy} onClick={() => void showAlbum()}>Continue</button></div>}
          </div>}
        </li>
        <li className="space-y-2">
          <button type="button" className="cursor-pointer text-left font-medium disabled:cursor-not-allowed disabled:opacity-50" aria-current={step === 3 ? "step" : undefined} disabled={!album || !status.connected || busy || running || Boolean(auth)} onClick={() => void showAlbum()}>
            3. Add photos and turn on the frame
          </button>
          {step === 3 && album && status.connected && !auth && <div className="space-y-3 pl-4">
            {!picker && <>
              <p className="text-ink-secondary">Choose photos in Google Photos, then return here to add copies to {albumTitle ?? "your album"}.</p>
              <button type="button" className={button} disabled={busy} onClick={() => void pick()}>Choose photos</button>
            </>}
            {picker && (!selection || selection.stage === "picking") && <div className="space-y-2">
              <p role="status" className="text-ink-secondary">Choose photos in Google Photos, select Done, then return here.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button} disabled={busy} onClick={() => void openLink(picker)}>Reopen Google Photos</button>
                <button type="button" className={button} onClick={cancel}>Cancel</button>
              </div>
            </div>}
            {selection?.stage === "ready" && <div className="space-y-2">
              {selection.photos.length > 0 ? <>
                <p role="status">{selection.photos.length} {selection.photos.length === 1 ? "photo selected" : "photos selected"}. They haven’t been added to the album yet.</p>
                <details><summary className="cursor-pointer">Selected photos</summary><ul className="list-inside list-disc text-ink-secondary">{selection.photos.map((photo) => <li key={photo.id}>{photo.name}</li>)}</ul></details>
                <p className="text-ink-secondary">HausMaus adds copies; your originals stay in Google Photos. Copies may use Google account storage.</p>
                <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={busy} onClick={() => void add()}>Add photos to album</button>
                  <button type="button" className={button} disabled={busy} onClick={() => void pick()}>Choose different photos</button></div>
              </> : <><p role="status">No supported still photos were selected.</p><button type="button" className={button} disabled={busy} onClick={() => void pick()}>Choose photos again</button></>}
            </div>}
            {running && (polling ? <p role="status" className="text-ink-secondary">Adding photos to Google Photos…</p> : <button type="button" className={button} onClick={() => setPolling(true)}>Check import</button>)}
            {selection?.stage === "complete" && <div className="space-y-2">
              <ul className="list-inside list-disc text-ink-secondary">{selection.photos.map((photo) => <li key={photo.id}>{photo.name} — {photo.status === "added" ? "added" : photo.status === "unconfirmed" ? "check the album before importing again" : "needs retry"}</li>)}</ul>
              {failed > 0 && <button type="button" className={button} disabled={busy} onClick={() => void add()}>Retry failed photos</button>}
              <button type="button" className={button} disabled={busy} onClick={() => void pick()}>Choose more photos</button>
            </div>}
            {canActivate && !running && selection?.stage !== "ready" && <div className="space-y-2">
              <p className="text-ink-secondary">Anyone who can see this screen can see these photos.</p>
              {status.albumId === album ? <button type="button" className={button} onClick={finishSetup}>Done</button>
                : <button type="button" className={button} disabled={busy} onClick={() => void save(album)}>Turn on photo frame</button>}
            </div>}
          </div>}
        </li>
      </ol>
      {active && <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy || running} onClick={closeSetup}>Close setup</button>
        <button type="button" className={button} disabled={busy || running} onClick={() => void save(null)}>Turn off photo frame</button>
      </div>}
    </div>}
  </section>;
}
