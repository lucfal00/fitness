// "A tempo" (#timer/<sessionId>): full-screen player of a timed day. Countdown ring, phase colours, next step,
// a beep in each of the last 3 seconds (red colours at the end of a circuit exercise), a beep halfway through exercises
// longer than 30 s, a long beep at every change; pause, back and forward. Time comes from timestamps, so it stays right
// after the app was in the background (steps that ended meanwhile are counted as done); beeps are scheduled on the audio
// clock for the running step, so they fall exactly on the second.
// A guided day (a normal day, mode 'guided') plays here too, set by set: a set by repetitions waits for «Fatto», a timed
// set of the workout for «Via»; then the rest runs on its own. «Modifica» records what was really done (that set and
// the ones left of the exercise), saved at once, so the next time starts from it.
import { getDoc, updateSession, finishSession, discardSession, isReadOnly, setSetting } from '../store.js';
import { workoutLabel, schedaOf, lastSetsOf } from '../logic.js';
import { resolveExercise } from '../library.js';
import {
  timerSteps, guidedSteps, waitsFor, totalSec, advance, clock, PART_LABELS, sideTag, voiceCue,
} from '../interval.js';
import { keepAwake, unlockAudio, setAudioSession, releaseAudio, scheduleTone, cancelTones, say, unlockVoice, hush } from '../timer.js';
import { esc, fmtKcal, fmtKg, parseNum } from '../ui.js';
import { sessionKcal } from '../calories.js';
import { figureOf, mountFigure } from '../figures.js';
import { openSheet } from './exercises.js';

const PREP = 5;                       // "Preparati" seconds before the first step
const WARN = 3;                       // last seconds of a step: a beep each second (red colours on circuit exercises)
const HALF_FROM = 30;                 // exercises longer than this get a beep halfway
const R = 108;                        // ring radius
const C = 2 * Math.PI * R;

let st = null;                        // { sid, steps, idx, startedAt, paused, leftMs, finished, started, rpe, guided, held }
                                      // held: the step waits for «Fatto» / «Via» (guided day); its clock does not run
let tick = 0;
let raf = 0;
let root = null;
let away = false;                     // the timer screen was left (its tones cancelled) while the workout went on
let spoken = -1;                      // step whose voice announcement was said (or let go)
let cueTimer = 0;                     // the voice announcement about to be said
/** Stop the voice; an announcement not said yet is left to say again (on resume, if still in time). */
function quiet() {
  if (cueTimer) { clearTimeout(cueTimer); cueTimer = 0; spoken = -1; }
  hush();
}

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith('#timer/')) leave();
  });
  document.addEventListener('visibilitychange', () => {   // the audio clock stops in the background: schedule again
    if (document.visibilityState === 'visible' && st && !st.paused && location.hash.startsWith('#timer/')) {
      step();
      schedule();
    }
  });
}

function leave() {
  away = true;
  cancelTones();
  quiet();
  if (!st || st.paused || st.finished) {           // a running workout keeps its audio: beeps go on on return
    setAudioSession('auto');
    releaseAudio();
  }
  clearInterval(tick);
  tick = 0;
  cancelAnimationFrame(raf);
  raf = 0;
  keepAwake(false);
  document.body.classList.remove('timer-on');
}

const session = () => getDoc().sessions.find((s) => s.id === st?.sid && !s.deleted) ?? null;

/** Steps of the session's day, with the preparation step first: a guided day from the session's own sets (so a change
 *  made with «Modifica» counts), a timed day from its template. */
function buildSteps(s) {
  const prep = { type: 'prep', sec: PREP, part: 'prep', round: 0 };
  if (s.mode === 'guided') {
    const steps = guidedSteps(s.items, { rest: getDoc().settings.rest });
    return steps.length ? [prep, ...steps] : [];
  }
  const t = getDoc().templates.find((x) => x.id === s.tpl);
  if (!t) return [];
  return [prep, ...timerSteps(t)];
}

const holds = (x) => !!st?.guided && !!waitsFor(x);

function init(s) {
  const steps = buildSteps(s);
  const idx = Math.min(Math.max(0, s.timer?.idx ?? 0), steps.length);
  st = {
    sid: s.id, steps, idx, startedAt: Date.now(), paused: true, leftMs: (steps[idx]?.sec ?? 0) * 1000, finished: false,
    started: idx > 0, guided: s.mode === 'guided', held: false,
  };
  st.held = holds(steps[idx]);
}

// ---- Clock -------------------------------------------------------------------------

const leftMsNow = () => (st.paused || st.held ? st.leftMs : st.startedAt + st.steps[st.idx].sec * 1000 - Date.now());

function markDone(indexes) {
  const work = indexes.map((k) => st.steps[k]).filter((x) => x?.type === 'work');
  if (!work.length || isReadOnly()) return;
  updateSession(st.sid, (s) => {
    for (const w of work) {
      const set = s.items[w.i]?.sets[w.set];
      if (set) set.done = true;
    }
    s.timer = { idx: st.idx };
  });
}

function saveIdx() {
  if (!isReadOnly()) updateSession(st.sid, (s) => { s.timer = { idx: st.idx }; });
}

/** Beeps of the running step on the audio clock: halfway (exercises over 30 s), each of the last 3 seconds, and the
 *  long change beep at its end (lower after the last step). Replaces whatever was scheduled, except at a step change:
 *  the previous step's last beeps may still be due on a lagging audio clock (iPad) and must not be cut. */
function schedule(replace = true) {
  if (replace) cancelTones();
  if (!st || st.paused || st.held || st.finished) return;
  const x = st.steps[st.idx];
  const left = Math.max(0, leftMsNow()) / 1000;
  if (x.type === 'work' && x.sec > HALF_FROM && left > x.sec / 2) scheduleTone(left - x.sec / 2);
  for (let k = 1; k <= WARN; k++) if (left > k) scheduleTone(left - k);
  const last = st.idx === st.steps.length - 1;
  scheduleTone(left, last ? 660 : 1320, 0.5, 1);
}

const SIDE_WORDS = { S: 'lato sinistro', D: 'lato destro', O: 'senso orario', A: 'senso antiorario', Avanti: 'in avanti', Indietro: 'all’indietro' };

/** Spoken name of item i: the exercise and, when its note starts with a side, that side ("braccio sinistro" as the
 *  note says it when short, else "lato sinistro"). */
function spokenName(doc, s, i) {
  let name = exName(doc, s, i);
  const note = s.items[i]?.note ?? '';
  const tag = sideTag(note);
  if (!tag) return name;
  const head = note.split('·')[0].trim();
  if (/braccio|gamba/i.test(head)) name = name.replace(/,\s*(un braccio|una gamba)\b.*$/i, '');
  const first = head.split(/\s+/)[0].toLowerCase();
  if (head.length > 30 || name.toLowerCase().includes(first)) return `${name}, ${SIDE_WORDS[tag]}`;   // not "cerchi …, cerchi …"
  return `${name}, ${head.toLowerCase()}`;
}

/** Voice (if on): the next exercise, once per step, at the moment voiceCue() picks — timed to the millisecond when the
 *  200 ms tick gets close; a moment already gone (the app was in the background, or the step was resumed late) is let
 *  go rather than said late. "Cambio" when only the side or direction changes. */
function voice() {
  if (!st || st.paused || st.held || st.finished || spoken === st.idx) return;
  const doc = getDoc();
  const s = session();
  if (!doc.settings.voice || !s) return;
  const isSwitch = (i, j) => s.items[i]?.ex === s.items[j]?.ex && sideTag(s.items[j]?.note) !== '';
  const c = voiceCue(st.steps, st.idx, (i) => spokenName(doc, s, i),
    { warn: WARN, halfFrom: HALF_FROM, isSwitch, main: st.guided ? 'Allenamento' : 'Circuito' });
  if (!c) { spoken = st.idx; return; }
  const wait = leftMsNow() / 1000 - c.leftAt;
  if (wait > 0.25) return;
  spoken = st.idx;
  if (wait < -1) return;
  const idx = st.idx;
  clearTimeout(cueTimer);
  cueTimer = setTimeout(() => {
    cueTimer = 0;
    if (st && !st.paused && !st.finished && st.idx === idx && getDoc().settings.voice) say(c.text);
  }, Math.max(0, wait * 1000));
}

/** The voice button: a speaker, crossed out when the voice is off. */
function paintVoice(b, on) {
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', on ? 'Voce attiva: tocca per disattivarla' : 'Voce disattivata: tocca per attivarla');
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/>${on
    ? '<path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/>' : '<path d="M16 9.5l5 5M21 9.5l-5 5"/>'}</svg>`;
}

function step() {
  if (!st || st.paused || st.held || st.finished) return;
  const r = advance(st.steps, st.idx, st.startedAt, Date.now(), holds);
  const old = st.idx;
  const changed = r.idx !== old;
  if (changed) {
    st.idx = r.idx;
    st.startedAt = r.startedAt;
    if (r.held) {                                            // a set that waits for «Fatto» / «Via»: the clock stops
      st.held = true;
      st.leftMs = st.steps[r.idx].sec * 1000;
    }
    markDone(r.done);
    if (!r.done.length) saveIdx();
    if (r.idx - old === 1) navigator.vibrate?.(250);
    schedule(false);                                         // the new step's beeps (its change beep is already due)
  }
  if (r.finished) {
    st.finished = true;
    keepAwake(false);
    endAudio();
    paint();
    return;
  }
  voice();
  paint();
}

/** After the last beep the page lets go of the audio, so paused music can be resumed from its app. */
function endAudio() {
  setTimeout(() => {
    if (!st?.finished) return;
    setAudioSession('auto');
    releaseAudio();
  }, 1500);
}

/** Audio for this run, inside a tap (iOS unlocks sound and speech only there). */
function wakeAudio() {
  setAudioSession('ambient');                             // music of other apps goes on; the silent switch mutes the beeps
  unlockAudio();
  if (getDoc().settings.voice) unlockVoice();
}

function play() {
  wakeAudio();
  if (st.finished) return;
  st.started = true;
  st.paused = false;
  keepAwake(true);
  if (st.held) {                                          // a set waiting for «Fatto» / «Via»: nothing runs yet
    paint();
    return;
  }
  st.startedAt = Date.now() - (st.steps[st.idx].sec * 1000 - st.leftMs);
  step();
  schedule();
}

function pause() {
  if (!st.held) st.leftMs = Math.max(0, leftMsNow());
  st.paused = true;
  cancelTones();
  quiet();
  paint();
}

/** Jump to step k: the new step starts in full; a skipped exercise is not marked done. */
function jump(k) {
  st.idx = Math.max(0, Math.min(k, st.steps.length - 1));
  st.startedAt = Date.now();
  st.leftMs = st.steps[st.idx].sec * 1000;
  st.held = holds(st.steps[st.idx]);
  quiet();
  spoken = -1;
  saveIdx();
  if (!st.paused && !st.held) scheduleTone(0, 1320, 0.3, 0.85);
  schedule();
  paint();
}

/** «Fatto»: the set by repetitions is done (with the values on screen); its rest starts. */
function doneSet() {
  wakeAudio();
  const x = st.steps[st.idx];
  if (x?.kind !== 'reps') return;
  st.started = true;
  st.paused = false;
  keepAwake(true);
  if (!isReadOnly()) {
    updateSession(st.sid, (s) => {
      const set = s.items[x.i]?.sets[x.set];
      if (set) set.done = true;
    });
  }
  navigator.vibrate?.(60);
  const k = st.idx + 1;
  if (k >= st.steps.length) {
    finish();
    return;
  }
  st.idx = k;
  st.startedAt = Date.now();
  st.leftMs = st.steps[k].sec * 1000;
  st.held = holds(st.steps[k]);
  spoken = -1;
  saveIdx();
  if (!st.held) scheduleTone(0, 1320, 0.3, 0.85);
  schedule();
  step();
  paint();
}

/** «Via»: a timed set of the workout starts its countdown. */
function goSet() {
  wakeAudio();
  st.started = true;
  st.paused = false;
  st.held = false;
  st.startedAt = Date.now();
  st.leftMs = st.steps[st.idx].sec * 1000;
  keepAwake(true);
  scheduleTone(0, 1320, 0.3, 0.85);
  schedule();
  paint();
}

function finish() {
  st.finished = true;
  st.held = false;
  cancelTones();
  keepAwake(false);
  endAudio();
  paint();
}

/** Back: to the start of this step if it has run for more than 2 s, else to the previous exercise. */
function back() {
  const ran = st.steps[st.idx].sec * 1000 - leftMsNow();
  if (ran > 2000) { jump(st.idx); return; }
  let k = st.idx - 1;
  while (k > 0 && st.steps[k].type === 'rest') k--;
  jump(k);
}

/** Forward: straight to the next exercise (its pause skipped); after the last one the workout is over. */
function forward() {
  let k = st.idx + 1;
  while (k < st.steps.length && st.steps[k].type !== 'work') k++;
  if (k >= st.steps.length) finish();
  else jump(k);
}

// ---- Painting ------------------------------------------------------------------------

const schedaName = (doc, s) => schedaOf(doc, s.tpl)?.name ?? workoutLabel(doc, s.tpl);
const exName = (doc, s, i) => resolveExercise(doc, s.items[i]?.ex)?.name ?? 'Esercizio';
/** Exercise name with its side or direction (D / S, O / A, Avanti / Indietro) as a tag. */
const exHtml = (doc, s, i) => {
  const tag = sideTag(s.items[i]?.note);
  return `${esc(exName(doc, s, i))}${tag ? ` <span class="tr-tag">${esc(tag)}</span>` : ''}`;
};

function label(doc, s, x) {
  if (!x) return '';
  if (x.type === 'prep') return 'Preparati';
  if (x.type === 'rest') return 'Pausa';
  return exName(doc, s, x.i);
}

function phase(x) {
  if (!x || x.type === 'prep') return { key: 'prep', text: 'Si parte' };
  if (x.type === 'rest') return { key: 'rest', text: st.guided ? 'Recupero' : 'Pausa' };
  return { key: x.part === 'main' ? 'work' : x.part, text: st.guided && x.part === 'main' ? 'Allenamento' : PART_LABELS[x.part] };
}

// ---- Guided day: sets, «Modifica» ----------------------------------------------------------

/** Work step k or, from a pause or the start, the next one; null at the end. */
function workAt(k) {
  let j = k;
  while (j < st.steps.length && st.steps[j].type !== 'work') j++;
  return st.steps[j] ?? null;
}

/** The set «Modifica» changes: the one on screen (a set of the workout) or, in its rest, the one just done. */
function editTarget() {
  if (!st.guided || st.finished) return null;
  const x = st.steps[st.idx];
  let w = x?.type === 'work' ? x : null;
  if (x?.type === 'rest') {
    let j = st.idx - 1;
    while (j >= 0 && st.steps[j].type !== 'work') j--;
    w = st.steps[j] ?? null;
  }
  return w && w.part === 'main' ? w : null;
}

/** "12 rip · 5 kg", "45 s", "12 rip". */
function setValue(set, kind) {
  if (!set) return '';
  const main = kind === 'time' ? `${set.sec ?? '–'} s` : `${set.reps ?? '–'} rip`;
  return set.kg ? `${main} · ${fmtKg(set.kg)} kg` : main;
}

/** "Serie 2 di 3" of work step w (warm-up sets apart). */
function setLabel(s, w) {
  const sets = s.items[w.i]?.sets ?? [];
  const set = sets[w.set];
  if (set?.w) return 'Riscaldamento';
  const work = sets.filter((x) => !x.w);
  return work.length > 1 ? `Serie ${sets.slice(0, w.set + 1).filter((x) => !x.w).length} di ${work.length}` : '';
}

/** Sheet to record what was really done in set w: repetitions (or seconds) and kg, with − / +. Saved at once on that
 *  set (and the same set of the other side); the next time starts from it. */
function openEdit(w) {
  const doc = getDoc();
  const s = session();
  const set = s?.items[w.i]?.sets[w.set];
  if (!set) return;
  const time = w.kind === 'time';
  const ex = resolveExercise(doc, s.items[w.i].ex);
  const kgStep = ex?.kind === 'weight' ? doc.settings.kgStep : 1;
  const prev = (lastSetsOf(doc, s.items[w.i].ex, {
    occ: s.items.slice(0, w.i).filter((it) => it.ex === s.items[w.i].ex).length, before: s.start, except: s.id,
  }) ?? []).filter((x) => !!x.w === !!set.w)[s.items[w.i].sets.slice(0, w.set).filter((x) => !!x.w === !!set.w).length];
  const v = { n: time ? set.sec ?? 0 : set.reps ?? 0, kg: set.kg ?? 0 };
  const row = (k, lbl, unit) => `<div class="ed-row"><span class="ed-lbl">${lbl}</span>
    <button type="button" class="ed-btn" data-e="${k}" data-d="-1" aria-label="Meno ${lbl.toLowerCase()}">−</button>
    <label class="ed-val"><input data-k="${k}" inputmode="decimal" value="${k === 'kg' ? fmtKg(v.kg) : v.n}" aria-label="${lbl}"><small>${unit}</small></label>
    <button type="button" class="ed-btn" data-e="${k}" data-d="1" aria-label="Più ${lbl.toLowerCase()}">+</button></div>`;
  const { box, close } = openSheet(`<h2>${esc([setLabel(s, w), ex?.name ?? 'Esercizio'].filter(Boolean).join(' · '))}</h2>
    <p class="muted ed-sub">Cosa hai fatto davvero${prev?.done ? ` · la volta scorsa ${esc(setValue(prev, w.kind))}` : ''}</p>
    ${row('n', time ? 'Secondi' : 'Ripetizioni', time ? 's' : 'rip')}${row('kg', 'Peso', 'kg')}
    ${otherSide(s.items, w.i) >= 0 ? '<p class="muted ed-sub">Vale anche per la stessa serie dell’altro lato.</p>' : ''}
    <button type="button" class="btn primary" data-e="save">Salva</button>
    <button type="button" class="btn center" data-e="cancel">Annulla</button>`);
  const read = () => {
    const n = Math.round(parseNum(box.querySelector('[data-k=n]').value));
    const kg = parseNum(box.querySelector('[data-k=kg]').value || '0');
    if (Number.isFinite(n) && n >= 0) v.n = Math.min(time ? 3600 : 999, n);
    if (Number.isFinite(kg) && kg >= 0) v.kg = Math.min(999, Math.round(kg * 100) / 100);
  };
  const show = () => {
    box.querySelector('[data-k=n]').value = String(v.n);
    box.querySelector('[data-k=kg]').value = fmtKg(v.kg);
  };
  box.onclick = (e) => {
    const b = e.target.closest('button[data-e]');
    if (!b) return;
    const k = b.dataset.e;
    if (k === 'cancel') { close(); return; }
    read();
    if (k === 'n') v.n = Math.max(0, v.n + Number(b.dataset.d) * (time ? 5 : 1));
    else if (k === 'kg') v.kg = Math.max(0, Math.round((v.kg + Number(b.dataset.d) * kgStep) * 100) / 100);
    if (k !== 'save') { show(); return; }
    close();
    saveEdit(w, time, v);
  };
  box.querySelectorAll('input').forEach((inp) => {
    inp.onfocus = () => setTimeout(() => inp.select(), 0);
    inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
  });
}

/** Side of an item from its note ("Braccio sinistro", "Gamba destra avanti"): 'l', 'r' or ''. */
const sideOf = (it) => (/sinistr/i.test(it?.note ?? '') ? 'l' : /destr/i.test(it?.note ?? '') ? 'r' : '');

/** The other side of item i: the nearest item of the same exercise and part with the opposite side, or -1. */
function otherSide(items, i) {
  const side = sideOf(items[i]);
  if (!side) return -1;
  const same = (it) => it.ex === items[i].ex && (it.part ?? 'main') === (items[i].part ?? 'main');
  const js = items.map((it, j) => (j !== i && same(it) && sideOf(it) && sideOf(it) !== side ? j : -1)).filter((j) => j >= 0);
  return js.sort((a, b) => Math.abs(a - i) - Math.abs(b - i))[0] ?? -1;
}

/** Saves set w as really done; only that set changes (the next one may differ), and the same set on the other side. */
function saveEdit(w, time, v) {
  if (isReadOnly()) return;
  updateSession(st.sid, (s) => {
    if (!s.items[w.i]?.sets?.[w.set]) return;
    const o = otherSide(s.items, w.i);
    for (const x of [s.items[w.i].sets[w.set], o >= 0 ? s.items[o].sets?.[w.set] : null]) {
      if (!x) continue;
      if (time) x.sec = v.n || null;
      else x.reps = v.n;
      x.kg = v.kg || null;
      delete x.tag;
    }
  });
  const cur = st.steps[st.idx];
  const running = cur?.type === 'work' && !st.held && !st.paused;
  st.steps = buildSteps(session());
  if (running) st.steps[st.idx] = cur;                       // the set under way keeps its countdown
  if (st.held) st.leftMs = st.steps[st.idx].sec * 1000;
  paint();
}

/** Segments of a guided day: one per exercise of the part on screen, filled by its sets done. */
function guidedSegs(box) {
  const w = workAt(st.idx);
  const holder = box.querySelector('.tr-segs');
  if (!w) return [];
  const items = [...new Set(st.steps.filter((y) => y.type === 'work' && y.part === w.part).map((y) => y.i))];
  const key = `g${items.join(',')}`;
  if (holder.dataset.key !== key) {
    holder.dataset.key = key;
    holder.innerHTML = items.map(() => '<i><b></b></i>').join('');
  }
  const x = st.steps[st.idx];
  const ms = Math.max(0, leftMsNow());
  holder.querySelectorAll('b').forEach((b, n) => {
    const own = st.steps.map((y, j) => (y.type === 'work' && y.i === items[n] ? j : -1)).filter((j) => j >= 0);
    let f = own.filter((j) => j < st.idx).length;
    if (own.includes(st.idx) && x.sec && !st.held) f += 1 - ms / (x.sec * 1000);
    b.style.width = `${Math.min(100, Math.max(0, (f / own.length) * 100))}%`;
  });
  return items;
}

/** Indexes of the work steps of the part (and round, in the circuit) of step k; the start counts as the first part. */
function groupOf(k) {
  let j = k;
  while (j < st.steps.length && st.steps[j].type === 'prep') j++;
  const x = st.steps[j];
  if (!x) return [];
  return st.steps.flatMap((y, n) => (y.type === 'work' && y.part === x.part && y.round === x.round ? [n] : []));
}

/** One segment per exercise of the group: done ones full, the running one filling up. */
function paintSegs(box) {
  if (st.guided) return guidedSegs(box);
  const g = groupOf(st.idx);
  const holder = box.querySelector('.tr-segs');
  const key = g.join(',');
  if (holder.dataset.key !== key) {
    holder.dataset.key = key;
    holder.innerHTML = g.map(() => '<i><b></b></i>').join('');
  }
  const ms = Math.max(0, leftMsNow());
  const x = st.steps[st.idx];
  holder.querySelectorAll('b').forEach((b, n) => {
    const j = g[n];
    const f = j < st.idx ? 1 : j === st.idx ? 1 - ms / (x.sec * 1000) : 0;
    b.style.width = `${Math.min(100, Math.max(0, f * 100))}%`;
  });
  return g;
}

/** Figure of the current work step, or of the next one during a pause (shown dimmed). */
function paintFigure(doc, s, box) {
  const x = st.steps[st.idx];
  let k = st.idx;
  while (k < st.steps.length && st.steps[k].type !== 'work') k++;
  const w = st.steps[k];
  const ex = w ? s.items[w.i]?.ex : null;
  const note = w ? s.items[w.i]?.note ?? '' : '';
  const fig = ex ? figureOf(doc, ex, note) : null;
  const holder = box.querySelector('.tr-fig');
  const key = fig ? `${ex}|${note}` : '';
  if (holder.dataset.key !== key) {
    holder.dataset.key = key;
    mountFigure(holder, fig);
  }
  holder.hidden = !fig;
  holder.classList.toggle('upcoming', x.type !== 'work');
  box.classList.toggle('has-fig', !!fig);
}

function paint() {
  if (!root || !st) return;
  const s = session();
  if (!s) return;
  const doc = getDoc();
  const t = doc.templates.find((x) => x.id === s.tpl);
  const rounds = t?.rounds ?? 1;
  const box = root.querySelector('.tr');
  if (st.finished) {
    box.dataset.phase = 'done';
    if (box.querySelector('.tr-done')) return;              // drawn once: the effort choice stays
    const n = s.items.reduce((a, it) => a + it.sets.filter((x) => x.done).length, 0);
    const mins = Math.max(1, Math.round((Date.now() - s.start) / 60000));
    const k = sessionKcal(doc, { ...s, end: Date.now() });
    const tile = (v, l) => `<div><b>${v}</b><small>${l}</small></div>`;
    const unit = st.guided ? (n === 1 ? 'Serie' : 'Serie') : n === 1 ? 'Esercizio' : 'Esercizi';
    box.querySelector('.tr-main').innerHTML = `<div class="tr-done">
      <div class="tr-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
      <h2>Fatto</h2><p>${esc(workoutLabel(doc, s.tpl))}</p>
      <div class="tr-sum">${tile(mins, 'Minuti')}${tile(k ? fmtKcal(k.kcal) : '–', 'kcal')}${tile(n, unit)}</div>
      <p class="tr-ask">Com’è andata?</p>
      <div class="tr-rpe" role="group" aria-label="Fatica da 1 a 10">${Array.from({ length: 10 }, (_, j) => j + 1)
        .map((v) => `<button type="button" data-act="rpe" data-v="${v}" aria-pressed="${st.rpe === v}" class="${st.rpe === v ? 'on' : ''}">${v}</button>`).join('')}</div>
      <div class="tr-rpe-ends"><span>Leggero</span><span>Al limite</span></div>
      <button type="button" class="btn primary block" data-act="save">Salva allenamento</button></div>`;
    box.querySelector('.tr-foot').hidden = true;
    return;
  }
  const x = st.steps[st.idx];
  const ms = Math.max(0, leftMsNow());
  const left = Math.ceil(ms / 1000);
  const ph = phase(x);
  box.dataset.phase = ph.key;
  const g = groupOf(st.idx);
  const gx = st.steps[g[0]];
  box.querySelector('.tr-title').textContent = gx?.part === 'main' && rounds > 1 ? `Giro ${gx.round + 1} di ${rounds}` : schedaName(doc, s);
  box.classList.toggle('paused', st.paused);
  box.classList.toggle('last', !st.paused && left <= WARN && x.type === 'work' && x.part === 'main');
  box.querySelector('.tr-phase').textContent = ph.text;
  // During a pause (and the start) the next exercise is announced: its name, "Prossimo" and its note.
  let k = st.idx;
  while (k < st.steps.length && st.steps[k].type !== 'work') k++;
  const w = st.steps[k];
  const note = (it) => it?.note ?? '';
  if (x.type === 'work' || !w) {
    box.querySelector('.tr-name').innerHTML = x.type === 'work' ? exHtml(doc, s, x.i) : esc(label(doc, s, x));
    box.querySelector('.tr-note').textContent = x.type === 'work' ? note(s.items[x.i]) : '';
  } else {
    box.querySelector('.tr-name').innerHTML = exHtml(doc, s, w.i);
    box.querySelector('.tr-note').textContent = ['Prossimo', note(s.items[w.i])].filter(Boolean).join(' · ');
  }
  paintFigure(doc, s, box);
  const pp = box.querySelector('[data-act=toggle]');
  if (st.guided) {
    paintGuided(doc, s, box, x, w, left, pp);
    return;
  }
  box.querySelector('.tr-time').textContent = clock(left);
  const nx = st.steps[st.idx + 1];
  box.querySelector('.tr-next').innerHTML = x.type !== 'work' && nx?.type === 'work'
    ? `<small>Durata</small><b>${esc(clock(nx.sec))}</b>`
    : nx ? `<small>Poi</small><b>${nx.type === 'work' ? exHtml(doc, s, nx.i) : esc(label(doc, s, nx))}</b><span>${esc(clock(nx.sec))}</span>`
    : '<small>Poi</small><b>Fine</b>';
  const done = st.steps.slice(0, st.idx).reduce((a, k) => a + k.sec, 0) + (x.sec - ms / 1000);
  const all = totalSec(st.steps);
  paintSegs(box);
  const pos = g.filter((j) => (x.type === 'work' ? j <= st.idx : j < st.idx)).length;   // in a pause: the one coming
  box.querySelector('.tr-count').textContent = g.length ? `Esercizio ${Math.max(1, Math.min(g.length, x.type === 'work' ? pos : pos + 1))} di ${g.length}` : '';
  box.querySelector('.tr-left').textContent = `${clock(all - done)} rimanenti`;
  pp.innerHTML = st.paused ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
  pp.setAttribute('aria-label', st.paused ? (st.started ? 'Riprendi' : 'Inizia') : 'Pausa');
  box.querySelector('.tr-hint').hidden = st.started;
  box.querySelector('.tr-next').hidden = !st.started;           // before the start: the hint in its place
  box.querySelector('.tr-set').hidden = true;
}

const PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';

/** Guided day: the ring holds the repetitions of a set waiting for «Fatto» (or the seconds of one waiting for «Via»),
 *  under it the set ("Serie 2 di 3 · 5 kg") with «Modifica» and, in a rest, «Salta»; the big button is «Fatto» / «Via». */
function paintGuided(doc, s, box, x, w, left, pp) {
  const ring = box.querySelector('.tr-time');
  const shown = x.type === 'work' ? x : w;                   // in a pause: the set coming
  const set = shown ? s.items[shown.i]?.sets[shown.set] : null;
  const reps = x.type === 'work' && x.kind === 'reps';
  ring.classList.toggle('reps', reps);
  ring.innerHTML = reps ? `<span>${esc(set?.reps ?? '–')}</span><small>${set?.reps === 1 ? 'ripetizione' : 'ripetizioni'}</small>` : esc(clock(left));
  // the set: in its rest the one coming with its values; on screen only what the ring does not already say (the kg)
  const value = x.type !== 'work' ? setValue(set, shown?.kind) : set?.kg ? `${fmtKg(set.kg)} kg` : '';
  const lineBits = shown ? [setLabel(s, shown), shown.part === 'main' ? value : ''] : [];
  const line = lineBits.filter(Boolean).join(' · ');
  const target = editTarget();
  const setBox = box.querySelector('.tr-set');
  setBox.hidden = !st.started || (!line && !target && x.type !== 'rest');
  const html = `${line ? `<span class="tr-set-v">${x.type === 'rest' ? 'Poi: ' : ''}${esc(line)}</span>` : ''}
    <span class="tr-set-acts">${target ? `<button type="button" class="tr-link" data-act="edit">${x.type === 'rest' ? 'Modifica la serie fatta' : 'Modifica'}</button>` : ''}${
  x.type === 'rest' ? '<button type="button" class="tr-link" data-act="skip">Salta</button>' : ''}</span>`;
  if (setBox.dataset.h !== html) {                          // redrawn only on a change: a tap on its buttons is never lost
    setBox.dataset.h = html;
    setBox.innerHTML = html;
  }
  const nx = st.steps[st.idx + 1];
  box.querySelector('.tr-next').innerHTML = x.type !== 'work' ? ''
    : nx?.type === 'rest' ? `<small>Poi</small><b>Recupero</b><span>${esc(clock(nx.sec))}</span>`
      : nx ? `<small>Poi</small><b>${exHtml(doc, s, nx.i)}</b>` : '<small>Poi</small><b>Fine</b>';
  box.querySelector('.tr-next').hidden = !st.started || x.type !== 'work';
  const items = paintSegs(box);
  const cur = workAt(st.idx);
  const pos = cur ? items.indexOf(cur.i) + 1 : 0;
  box.querySelector('.tr-count').textContent = items.length && pos ? `Esercizio ${pos} di ${items.length}` : '';
  let done = 0;
  let all = 0;
  for (const it of s.items) for (const y of it.sets) { all++; if (y.done) done++; }
  box.querySelector('.tr-left').textContent = `${done} di ${all} serie`;
  const hold = st.held ? waitsFor(x) : '';
  pp.classList.toggle('word', !!hold);
  pp.innerHTML = hold === 'done' ? 'Fatto' : hold === 'go' ? 'Via' : st.paused ? PLAY_SVG : PAUSE_SVG;
  pp.setAttribute('aria-label', hold === 'done' ? 'Fatto: serie completata' : hold === 'go' ? 'Via: parte il tempo'
    : st.paused ? (st.started ? 'Riprendi' : 'Inizia') : 'Pausa');
  box.querySelector('.tr-hint').hidden = st.started;
}

/** Ring and segments, every frame: smooth also on short steps (the 200 ms tick only updates the text). */
function smooth() {
  raf = 0;
  if (!root || !st || st.finished || !root.isConnected) return;
  const box = root.querySelector('.tr');
  const x = st.steps[st.idx];
  if (box && x) {
    const ms = Math.max(0, leftMsNow());
    box.querySelector('.tr-ring-fg').style.strokeDashoffset = String(x.sec ? C * (1 - ms / (x.sec * 1000)) : 0);   // a set by reps: full
    paintSegs(box);
  }
  raf = requestAnimationFrame(smooth);
}

function save() {
  finishSession(st.sid, { rpe: st.rpe ?? null });
  leave();
  const id = st.sid;
  st = null;
  location.hash = `#sessione/${encodeURIComponent(id)}`;
}

function end() {
  const s = session();
  const any = s?.items.some((it) => it.sets.some((x) => x.done));
  if (!any) {
    if (!confirm('Uscire senza salvare? Non hai ancora completato nessun esercizio.')) return;
    if (!isReadOnly()) discardSession(st.sid);
    leave();
    st = null;
    location.hash = '#oggi';
    return;
  }
  if (!confirm('Terminare adesso? Salvo gli esercizi già fatti.')) return;
  save();
}

// ---- Render --------------------------------------------------------------------------

export function render(el, { doc, param }) {
  const s = doc.sessions.find((x) => x.id === param && !x.deleted);
  if (!s || s.end != null) {
    location.replace(s ? `#sessione/${encodeURIComponent(s.id)}` : '#oggi');
    return;
  }
  if (!st || st.sid !== s.id) init(s);
  root = el;
  document.body.classList.add('timer-on');
  const title = schedaName(doc, s);
  el.innerHTML = `<div class="tr" data-phase="prep">
    <header class="tr-top">
      <a class="tr-icon" href="#oggi" aria-label="Esci (il timer continua)">‹</a>
      <span class="tr-title">${esc(title)}</span>
      <button type="button" class="tr-end" data-act="end" aria-label="Termina l’allenamento">Fine</button>
    </header>
    <div class="tr-main">
      <p class="tr-phase"></p>
      <h1 class="tr-name"></h1>
      <p class="tr-note"></p>
      <div class="tr-figrow"><div class="tr-fig" hidden></div>
        <button type="button" class="tr-voice" data-act="voice"></button></div>
      <div class="tr-ring">
        <svg viewBox="0 0 240 240" aria-hidden="true"><circle class="tr-ring-bg" cx="120" cy="120" r="${R}"/>
          <circle class="tr-ring-fg" cx="120" cy="120" r="${R}" stroke-dasharray="${C}" transform="rotate(-90 120 120)"/></svg>
        <div class="tr-time" role="timer" aria-live="off"></div>
      </div>
      <div class="tr-set" hidden></div>
      <p class="tr-hint">Tocca ▶ per iniziare<small>Se vuoi sentire i bip insieme alla musica togli il silenzioso del telefono</small></p>
      <div class="tr-next"></div>
    </div>
    <footer class="tr-foot">
      <div class="tr-ctrl">
        <button type="button" class="tr-skip" data-act="back" aria-label="Esercizio precedente"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6v12M18 6.5 9.5 12 18 17.5z"/></svg></button>
        <button type="button" class="tr-play" data-act="toggle"></button>
        <button type="button" class="tr-skip" data-act="skip" aria-label="Esercizio successivo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6v12M6 6.5 14.5 12 6 17.5z"/></svg></button>
      </div>
      <div class="tr-segs" aria-hidden="true"></div>
      <p class="tr-total"><span class="tr-count"></span><span class="tr-left"></span></p>
    </footer>
  </div>`;
  paintVoice(el.querySelector('.tr-voice'), !!doc.settings.voice);
  if (!st.steps.length) {
    el.querySelector('.tr-main').innerHTML = `<p class="tr-phase">${s.mode === 'guided' ? 'Questo allenamento non ha serie.' : 'Questo giorno non ha esercizi a tempo.'}</p>`;
    el.querySelector('.tr-foot').hidden = true;
    return;
  }
  el.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'toggle') {
      const hold = st.held ? waitsFor(st.steps[st.idx]) : '';
      if (hold === 'done') doneSet();
      else if (hold === 'go') goSet();
      else (st.paused ? play : pause)();
    } else if (act === 'edit') {
      const target = editTarget();
      if (target) openEdit(target);
    }
    else if (act === 'back') back();
    else if (act === 'skip') forward();
    else if (act === 'end') end();
    else if (act === 'save') save();
    else if (act === 'voice') {
      const on = !getDoc().settings.voice;
      setSetting('voice', on);
      paintVoice(b, on);
      if (on) say('Voce attiva');                                     // inside the tap: also unlocks speech on iOS
      else quiet();
    }
    else if (act === 'rpe') {
      const v = +b.dataset.v;
      st.rpe = st.rpe === v ? null : v;
      el.querySelectorAll('[data-act=rpe]').forEach((c) => {
        const on = +c.dataset.v === st.rpe;
        c.classList.toggle('on', on);
        c.setAttribute('aria-pressed', String(on));
      });
    }
  };
  clearInterval(tick);
  tick = setInterval(step, 200);
  if (!st.paused) keepAwake(true);
  if (away && !st.paused && !st.finished) schedule();    // back from another screen: the current step's beeps
  away = false;
  paint();
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(smooth);
}
