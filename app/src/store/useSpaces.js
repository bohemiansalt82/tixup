import { useSyncExternalStore, useMemo, useEffect } from 'react';
import { useAuth } from './useAuth';
import { canSync, loadRemoteProfile, saveRemoteProfile, beaconSaveRemoteProfile } from './remote';

/**
 * Spaces and boxes of the signed-in account.
 *
 * localStorage is only a cache. With the backend configured the account's profile (its list of
 * spaces and their boxes, keyed by e-mail) lives on the server, so the same account sees the same
 * spaces in every browser (see `useSpaceSync`, mounted once in App):
 *  - login / focus / every POLL_MS: pull the profile if its revision changed
 *  - every change (create / rename / join / delete space or box): debounced push, last write wins
 *  - the first pull never drops spaces this browser knows and the server does not: they are
 *    merged in and the union is published — except empty ones (no Tix, no boxes), which are the
 *    default space an older build made in this browser before the account list existed
 *  - the profile also remembers the last active space, so a new browser opens on the same one
 * A browser that already has the account's list cached renders it at once and refreshes in the
 * background. Only a browser with nothing cached waits (`ready` false, splash) for the first pull,
 * so it does not invent a second "My Space" for an account that already has one; that wait is
 * capped at READY_TIMEOUT_MS so a slow backend never blanks the app.
 */

// localStorage keys (names kept from the original vanilla app so existing data survives)
const ACTIVE_SPACE_KEY = 'tixup-active-space';
const ACTIVE_BOX_KEY = 'tixup-active-box';
const spacesKey = (userId) => `tixup-spaces-${userId}`;
const boxesKey = (spaceId) => `tixup-boxes-${spaceId}`;
// `tixup-boxes-<spaceId>` is not per account: remember whose boxes it holds, and drop it when
// another account signs in (a member's empty list used to be published as the owner's).
const BOX_CACHE_USER_KEY = 'tixup-cache-user';
// Spaces / boxes the user deleted that the server has not been told about yet. The backend (v5)
// keeps anything a save leaves out unless it is named here, so a stale list can never wipe data.
const deletedKey = (userId) => `tixup-deleted-${userId}`;

const PUSH_DEBOUNCE_MS = 700;
const POLL_MS = 15000;
const READY_TIMEOUT_MS = 8000; // max time a fresh browser waits for the first profile pull

const listeners = new Set();
const emit = () => listeners.forEach((l) => l());
function subscribe(cb) {
  listeners.add(cb);
  const onStorage = () => cb();
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(cb); window.removeEventListener('storage', onStorage); };
}

const cache = new Map(); // key -> { raw, value }
function readJson(key, fallback) {
  let raw = null;
  try { raw = localStorage.getItem(key); } catch { raw = null; }
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.value;
  let value = fallback;
  try { value = raw ? JSON.parse(raw) : fallback; } catch { value = fallback; }
  cache.set(key, { raw, value });
  return value;
}
function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
  emit();
}
function readStr(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

// Stable empty snapshot: useSyncExternalStore must get the same reference each call.
const EMPTY = Object.freeze([]);

const uid = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

// ---- Spaces ----
export function getSpaces(userId) {
  return userId ? readJson(spacesKey(userId), EMPTY) : EMPTY;
}
export function createSpace(userId, input) {
  const data = typeof input === 'string' ? { name: input } : (input || {});
  const space = {
    id: uid('space'),
    name: data.name || 'New Space',
    visibility: data.visibility || 'private',
    members: data.members || [], // invited emails
    createdAt: new Date().toISOString(),
  };
  writeJson(spacesKey(userId), [...getSpaces(userId), space]);
  setActiveSpaceId(space.id);
  schedulePush();
  return space;
}
export function renameSpace(userId, spaceId, name) {
  writeJson(spacesKey(userId), getSpaces(userId).map((s) => (s.id === spaceId ? { ...s, name } : s)));
  schedulePush();
}
/**
 * Box permissions for the space's invitees (owner only; see utils/access.js). Stored on the space
 * in the owner's profile, and published to the shared space document by useTaskStore.
 */
export function setSpaceAccess(userId, spaceId, access) {
  writeJson(spacesKey(userId), getSpaces(userId).map((s) => (s.id === spaceId ? { ...s, access } : s)));
  schedulePush();
}
/** Adds invited emails to a space (membership shown in the UI; the backend records real members on load). */
export function addMembers(userId, spaceId, emails) {
  writeJson(spacesKey(userId), getSpaces(userId).map((s) => {
    if (s.id !== spaceId) return s;
    const members = [...(s.members || [])];
    emails.forEach((e) => { if (!members.includes(e)) members.push(e); });
    return { ...s, members };
  }));
  schedulePush();
}

/**
 * Accepts an invite payload: adds the space (if missing) to this user and makes it active.
 * Before the account's profile has been pulled the join is queued and applied right after the
 * pull: joining first used to publish this browser's local list (often just the joined space,
 * with no boxes) over the server profile, which wiped the account's other spaces and boxes.
 */
export function joinSpace(userId, invite) {
  if (canSync() && !sync.disabled && sync.user?.id === userId && sync.rev === null) {
    sync.pendingJoins.push(invite);
    return;
  }
  applyJoin(userId, invite);
}
function applyJoin(userId, invite) {
  const spaces = getSpaces(userId);
  if (!spaces.some((s) => s.id === invite.id)) {
    const space = {
      id: invite.id,
      name: invite.name,
      visibility: invite.visibility || 'private',
      members: [],
      invitedBy: invite.by || null,
      createdAt: new Date().toISOString(),
    };
    writeJson(spacesKey(userId), [...spaces, space]);
    schedulePush();
  }
  setActiveSpaceId(invite.id);
}

function readDeleted(userId) {
  const d = userId ? readJson(deletedKey(userId), null) : null;
  return { spaces: Array.isArray(d?.spaces) ? d.spaces : [], boxes: Array.isArray(d?.boxes) ? d.boxes : [] };
}
function noteDeleted(kind, id) {
  const userId = sync.user?.id;
  if (!userId || !canSync()) return;
  const d = readDeleted(userId);
  if (!d[kind].includes(id)) d[kind] = [...d[kind], id];
  localStorage.setItem(deletedKey(userId), JSON.stringify(d));
}
/** Drops the ids a successful push carried (deletes made meanwhile stay queued). */
function clearDeleted(userId, sent) {
  const d = readDeleted(userId);
  const next = { spaces: d.spaces.filter((x) => !sent.spaces.includes(x)), boxes: d.boxes.filter((x) => !sent.boxes.includes(x)) };
  if (next.spaces.length || next.boxes.length) localStorage.setItem(deletedKey(userId), JSON.stringify(next));
  else localStorage.removeItem(deletedKey(userId));
}

export function deleteSpace(userId, spaceId) {
  noteDeleted('spaces', spaceId);
  const rest = getSpaces(userId).filter((s) => s.id !== spaceId);
  writeJson(spacesKey(userId), rest);
  localStorage.removeItem(boxesKey(spaceId));
  if (getActiveSpaceId() === spaceId) setActiveSpaceId(rest[0]?.id ?? null);
  schedulePush();
}
export function getActiveSpaceId() {
  return readStr(ACTIVE_SPACE_KEY);
}
export function setActiveSpaceId(spaceId) {
  if (spaceId) localStorage.setItem(ACTIVE_SPACE_KEY, spaceId);
  else localStorage.removeItem(ACTIVE_SPACE_KEY);
  localStorage.removeItem(ACTIVE_BOX_KEY);
  emit();
  schedulePush(); // the profile remembers the last active space
}

// ---- Boxes (per space) ----
export function getBoxes(spaceId) {
  return spaceId ? readJson(boxesKey(spaceId), EMPTY) : EMPTY;
}
export function createBox(spaceId, input) {
  const data = typeof input === 'string' ? { name: input } : (input || {});
  const box = {
    id: uid('box'),
    spaceId,
    name: data.name || 'New Box',
    visibility: data.visibility || 'private',
    members: data.members || [],
    createdAt: new Date().toISOString(),
  };
  writeJson(boxesKey(spaceId), [...getBoxes(spaceId), box]);
  schedulePush();
  return box;
}
export function renameBox(spaceId, boxId, name) {
  writeJson(boxesKey(spaceId), getBoxes(spaceId).map((b) => (b.id === boxId ? { ...b, name } : b)));
  schedulePush();
}
export function deleteBox(spaceId, boxId) {
  noteDeleted('boxes', boxId);
  writeJson(boxesKey(spaceId), getBoxes(spaceId).filter((b) => b.id !== boxId));
  if (getActiveBoxId() === boxId) setActiveBoxId(null);
  schedulePush();
}
export function getActiveBoxId() {
  return readStr(ACTIVE_BOX_KEY);
}
export function setActiveBoxId(boxId) {
  if (boxId) localStorage.setItem(ACTIVE_BOX_KEY, boxId);
  else localStorage.removeItem(ACTIVE_BOX_KEY);
  emit();
}

/** Ensures the user has at least one space ("My Space") and an active one. */
function ensureDefaults(userId) {
  if (!userId) return;
  let spaces = getSpaces(userId);
  if (spaces.length === 0) {
    const space = { id: uid('space'), name: 'My Space', visibility: 'private', members: [], createdAt: new Date().toISOString() };
    writeJson(spacesKey(userId), [space]);
    spaces = [space];
    schedulePush();
  }
  const active = getActiveSpaceId();
  if (!active || !spaces.some((s) => s.id === active)) {
    localStorage.setItem(ACTIVE_SPACE_KEY, spaces[0].id);
    emit();
  }
}

// ---- Remote profile sync (one instance, driven by useSpaceSync in App) ----
const sync = {
  user: null,        // { id, email, name } currently synced
  ready: !canSync(), // false while the first pull for this user is in flight
  rev: null,         // last revision seen from the server (null = never synced)
  dirty: false,
  pushing: false,
  pulling: false,
  timer: null,
  disabled: false, // deployed backend predates the profile actions → local-only this session
  pendingJoins: [],  // invites accepted before the first pull (applied once it is in)
};
/**
 * True once this browser holds the account's profile as the server has it (or there is no
 * backend). Until then the box list in localStorage may be empty or another account's, so
 * nothing may publish it: not the profile push, not the owner's box list on the space document.
 */
export const isProfileSynced = () => !canSync() || sync.disabled || sync.rev !== null;
/** A backend without the profile actions answers "Unknown action": stop retrying until reload. */
function noteBackendError(err) {
  if (err && /unknown action/i.test(err.message || '')) {
    sync.disabled = true;
    console.warn('Tixup sync: backend has no profile support yet, spaces stay local-only. Redeploy app/mail/Code.gs.');
  }
}
const setReady = (v) => { if (sync.ready !== v) { sync.ready = v; emit(); } };
export const isSpacesReady = () => sync.ready;

/** Snapshot of everything the profile holds for the synced user. */
function snapshot(userId) {
  const spaces = getSpaces(userId);
  const boxes = {};
  spaces.forEach((s) => { boxes[s.id] = getBoxes(s.id); });
  const active = getActiveSpaceId();
  return { spaces, boxes, active: spaces.some((s) => s.id === active) ? active : null };
}

/** True when this browser holds nothing for the space (no Tix, no boxes). */
function isEmptySpace(spaceId) {
  if (getBoxes(spaceId).length > 0) return false;
  try {
    const raw = localStorage.getItem(`tixup-tasks-${spaceId}`);
    return !raw || (JSON.parse(raw) || []).length === 0;
  } catch {
    return true;
  }
}

function schedulePush() {
  if (!sync.user || !canSync() || sync.disabled) return;
  sync.dirty = true;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(push, PUSH_DEBOUNCE_MS);
}

async function push() {
  const user = sync.user;
  if (!user || !canSync() || sync.disabled) return;
  // Never publish before the first pull: the local copy may be stale or empty and would replace
  // the server profile (last write wins). The pull publishes pending changes once merged.
  if (sync.rev === null) { sync.dirty = true; return; }
  if (sync.pushing) { sync.dirty = true; return; }
  sync.dirty = false;
  sync.pushing = true;
  try {
    const { spaces, boxes, active } = snapshot(user.id);
    const deleted = readDeleted(user.id);
    const r = await saveRemoteProfile(user, spaces, boxes, active, deleted);
    clearDeleted(user.id, deleted);
    if (sync.user === user && typeof r.rev === 'number') {
      // The server kept spaces / boxes this list left out: pull its merged copy next poll.
      sync.rev = r.kept > 0 ? -1 : r.rev;
      if (r.kept > 0) setTimeout(pull, 0);
    }
  } catch (err) {
    noteBackendError(err);
    if (sync.disabled) { sync.dirty = false; }
    else { console.warn('Tixup sync: profile push failed', err); sync.dirty = true; }
  } finally {
    sync.pushing = false;
    if (sync.dirty && sync.user === user && !sync.disabled) {
      clearTimeout(sync.timer);
      sync.timer = setTimeout(push, PUSH_DEBOUNCE_MS * 4);
    }
  }
}

async function pull() {
  const user = sync.user;
  if (!user || !canSync() || sync.disabled || sync.pushing || sync.pulling) return;
  // Local edits wait to be pushed — except before the first pull, when pushes are held back.
  if (sync.dirty && sync.rev !== null) return;
  sync.pulling = true;
  try {
    const r = await loadRemoteProfile(user);
    if (sync.user !== user) return;
    if (sync.rev !== null && (sync.dirty || sync.pushing)) return; // local edits happened meanwhile
    if (!r.found) {
      // Nothing on the server yet: publish what this browser has (or the default made below).
      sync.rev = 0;
      if (getSpaces(user.id).length > 0) push();
      return;
    }
    if (r.rev === sync.rev) return;
    const firstSync = sync.rev === null;
    sync.rev = r.rev;
    const remote = Array.isArray(r.spaces) ? r.spaces : [];
    const remoteBoxes = r.boxes && typeof r.boxes === 'object' ? r.boxes : {};
    // First contact for this user: keep spaces the server does not know about (merge + publish),
    // but not empty ones — those are defaults an older build invented in this browser.
    const local = firstSync ? getSpaces(user.id) : EMPTY;
    const missing = local.filter((s) => !remote.some((x) => x.id === s.id) && !isEmptySpace(s.id));
    const next = missing.length ? [...remote, ...missing] : remote;
    localStorage.setItem(spacesKey(user.id), JSON.stringify(next));
    next.forEach((s) => {
      const boxes = remoteBoxes[s.id] ?? (firstSync ? getBoxes(s.id) : EMPTY);
      localStorage.setItem(boxesKey(s.id), JSON.stringify(boxes));
    });
    local.forEach((s) => { if (!next.some((x) => x.id === s.id)) localStorage.removeItem(boxesKey(s.id)); });
    // A browser that was not on one of the account's spaces opens on the last one used elsewhere.
    const active = getActiveSpaceId();
    if (!next.some((s) => s.id === active)) {
      const target = next.find((s) => s.id === r.active) || next[0];
      if (target) { localStorage.setItem(ACTIVE_SPACE_KEY, target.id); localStorage.removeItem(ACTIVE_BOX_KEY); }
    }
    emit();
    if (missing.length || sync.dirty) push();
  } catch (err) {
    noteBackendError(err);
    if (!sync.disabled) console.warn('Tixup sync: profile pull failed', err);
  } finally {
    sync.pulling = false;
    if (sync.user === user) {
      // Invites opened before the pull: join now, on top of the account's real list.
      if (sync.rev !== null) sync.pendingJoins.splice(0).forEach((inv) => applyJoin(user.id, inv));
      ensureDefaults(user.id);
      setReady(true);
    }
  }
}

/**
 * Mount once (App). Starts / stops profile sync for the signed-in user and creates the default
 * space when the account has none.
 */
export function useSpaceSync(user) {
  const userId = user?.id ?? null;
  const email = user?.email ?? null;
  useEffect(() => {
    if (!userId) { sync.user = null; sync.rev = null; setReady(!canSync()); return undefined; }
    const me = { id: userId, email, name: user?.name ?? null };
    sync.user = me;
    sync.rev = null;
    sync.dirty = false;
    sync.pendingJoins = [];
    const cacheUser = readStr(BOX_CACHE_USER_KEY);
    if (cacheUser && cacheUser !== userId) {
      Object.keys(localStorage).filter((k) => k.startsWith('tixup-boxes-')).forEach((k) => localStorage.removeItem(k));
    }
    if (cacheUser !== userId) localStorage.setItem(BOX_CACHE_USER_KEY, userId);
    // Account switch: never keep the previous account's active space / box (browser-wide keys).
    // A returning account in a fresh browser gets its last active space back from the profile pull.
    const staleActive = getActiveSpaceId();
    if (staleActive && !getSpaces(userId).some((s) => s.id === staleActive)) {
      localStorage.removeItem(ACTIVE_SPACE_KEY);
      localStorage.removeItem(ACTIVE_BOX_KEY);
      emit();
    }
    if (!canSync()) { ensureDefaults(userId); setReady(true); return undefined; }
    // Cached list → render now, refresh in the background. Nothing cached → wait for the server.
    setReady(getSpaces(userId).length > 0);
    // Deferred so StrictMode's mount/unmount/mount only issues one initial pull.
    const initial = setTimeout(pull, 0);
    const readyTimeout = setTimeout(() => { if (sync.user === me) setReady(true); }, READY_TIMEOUT_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') pull(); };
    const onHide = () => {
      if (!sync.dirty || sync.rev === null) return;
      const { spaces, boxes, active } = snapshot(userId);
      if (beaconSaveRemoteProfile(me, spaces, boxes, active, readDeleted(userId))) sync.dirty = false;
    };
    const interval = setInterval(() => { if (document.visibilityState === 'visible') pull(); }, POLL_MS);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    window.addEventListener('pagehide', onHide);
    return () => {
      clearTimeout(initial);
      clearTimeout(readyTimeout);
      clearInterval(interval);
      clearTimeout(sync.timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('pagehide', onHide);
      if (sync.dirty && !sync.pushing) push(); // flush before the user changes
      if (sync.user === me) sync.user = null;
    };
  }, [userId, email, user?.name]);
}

export function useSpaces() {
  const user = useAuth();
  const userId = user?.id ?? null;

  const ready = useSyncExternalStore(subscribe, isSpacesReady);
  const spaces = useSyncExternalStore(subscribe, () => getSpaces(userId));
  const storedActiveId = useSyncExternalStore(subscribe, getActiveSpaceId);
  const activeBoxId = useSyncExternalStore(subscribe, getActiveBoxId);
  // `tixup-active-space` is one browser-wide key, so after switching accounts it can still point
  // at the previous account's space. Resolve it against *this* user's list first and use the
  // resolved id everywhere (boxes, createBox, deleteBox) — never the raw stored one.
  const activeSpaceId = spaces.some((s) => s.id === storedActiveId) ? storedActiveId : (spaces[0]?.id ?? null);
  const boxes = useSyncExternalStore(subscribe, () => getBoxes(activeSpaceId));

  return useMemo(() => ({
    ready,
    spaces,
    activeSpace: spaces.find((s) => s.id === activeSpaceId) ?? null,
    boxes,
    activeBox: boxes.find((b) => b.id === activeBoxId) ?? null,
    activeBoxId, // may point at a box shared by the space owner (not in `boxes`)
    setSpaceAccess: (spaceId, access) => setSpaceAccess(userId, spaceId, access),
    createSpace: (data) => createSpace(userId, data),
    renameSpace: (id, name) => renameSpace(userId, id, name),
    deleteSpace: (id) => deleteSpace(userId, id),
    addMembers: (spaceId, emails) => addMembers(userId, spaceId, emails),
    joinSpace: (invite) => joinSpace(userId, invite),
    switchSpace: setActiveSpaceId,
    createBox: (data) => (activeSpaceId ? createBox(activeSpaceId, data) : null),
    renameBox: (id, name) => (activeSpaceId ? renameBox(activeSpaceId, id, name) : null),
    deleteBox: (id) => (activeSpaceId ? deleteBox(activeSpaceId, id) : null),
    selectBox: setActiveBoxId,
  }), [ready, spaces, boxes, activeSpaceId, activeBoxId, userId]);
}
