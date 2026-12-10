// 学習データの端末内保存（IndexedDB）。起動時に全件をメモリへ読み込み、変更は即時に書き込む。
// IndexedDB が使えない環境（一部のプライベートブラウズなど）ではメモリのみで動作し、その旨を画面に表示する。
import { openDB, type IDBPDatabase } from 'idb';
import type { AnswerRecord, ExamRecord, ProblemReport, QuestionState, SessionState, Settings, Understanding } from '../types';
import { cleanAnswer, cleanExam, cleanReport, cleanSession, cleanSettings, cleanState, cleanTermFavorites, MEMO_MAX, type BackupData } from '../lib/backup';
import type { Question } from '../types';

const DB_NAME = 'fe-study';
const DB_VERSION = 1;

export const DEFAULT_SETTINGS: Settings = {
  fontScale: 1,
  theme: 'system',
  reduceMotion: false,
  shuffleChoices: true,
  shuffleQuestions: true,
  quickBInput: false,
  defaultCount: 10,
  onboarded: false,
};

type Listener = () => void;

/** 中断セッションをモード別に保持するためのモード一覧（模擬試験は exams 側で別管理） */
const SESSION_MODES: SessionState['mode'][] = ['practice', 'review', 'quickB', 'deep', 'lesson'];
const sessionKey = (mode: SessionState['mode']) => `session:${mode}`;

export class Store {
  private db: IDBPDatabase | null = null;
  persistent = false;
  storageError: string | null = null;
  /** 読み込み時に形式が不正で無視した記録の件数（削除はしない） */
  ignoredRecords = 0;
  answers: AnswerRecord[] = [];
  states = new Map<string, QuestionState>();
  exams: ExamRecord[] = [];
  reports: ProblemReport[] = [];
  settings: Settings = { ...DEFAULT_SETTINGS };
  /** 現在表示中のセッション（Session 画面が使う） */
  session: SessionState | null = null;
  /** モード別の中断セッション。モードを切り替えて別の学習を始めても、他モードの中断データは消えない */
  sessions = new Map<SessionState['mode'], SessionState>();
  /** 用語のお気に入り（用語ID） */
  termFavorites = new Set<string>();
  private listeners = new Set<Listener>();
  private version = 0;

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getVersion = () => this.version;
  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }

  async init(): Promise<void> {
    try {
      if (typeof indexedDB === 'undefined') throw new Error('IndexedDB が利用できません');
      this.db = await openDB(DB_NAME, DB_VERSION, {
        upgrade(db) {
          const a = db.createObjectStore('answers', { keyPath: 'id', autoIncrement: true });
          a.createIndex('qid', 'qid');
          db.createObjectStore('states', { keyPath: 'qid' });
          db.createObjectStore('exams', { keyPath: 'id' });
          db.createObjectStore('reports', { keyPath: 'id' });
          db.createObjectStore('kv');
        },
      });
      const [answers, states, exams, reports, settings, legacySession, termFavorites, modeSessions] = await Promise.all([
        this.db.getAll('answers'),
        this.db.getAll('states'),
        this.db.getAll('exams'),
        this.db.getAll('reports'),
        this.db.get('kv', 'settings'),
        this.db.get('kv', 'session'),
        this.db.get('kv', 'termFavorites'),
        Promise.all(SESSION_MODES.map((m) => this.db!.get('kv', sessionKey(m)))),
      ]);
      this.termFavorites = new Set(cleanTermFavorites(termFavorites));
      this.ignoredRecords = 0;
      const keep = <T,>(rows: unknown[], f: (x: unknown, i: number) => T): T[] => {
        const out: T[] = [];
        rows.forEach((r, i) => {
          try { out.push(f(r, i)); } catch { this.ignoredRecords++; }
        });
        return out;
      };
      this.answers = (answers as unknown[]).flatMap((r, i) => {
        try {
          const a = cleanAnswer(r, i);
          const id = (r as { id?: unknown }).id;
          return [typeof id === 'number' ? { ...a, id } : a];
        } catch { this.ignoredRecords++; return []; }
      }).sort((a, b) => a.at - b.at);
      this.states = new Map(keep(states as unknown[], cleanState).map((s) => [s.qid, s]));
      this.exams = keep(exams as unknown[], cleanExam).sort((a, b) => a.startedAt - b.startedAt);
      this.reports = keep(reports as unknown[], cleanReport).sort((a, b) => b.createdAt - a.createdAt);
      try { this.settings = cleanSettings(settings ?? {}, DEFAULT_SETTINGS); } catch { this.settings = { ...DEFAULT_SETTINGS }; this.ignoredRecords++; }
      this.session = null;
      this.sessions = new Map();
      const putSession = (raw: unknown): boolean => {
        if (raw === undefined) return false;
        try {
          const s = cleanSession(raw);
          const prev = this.sessions.get(s.mode);
          if (!prev || s.createdAt >= prev.createdAt) this.sessions.set(s.mode, s);
          return true;
        } catch { this.ignoredRecords++; return false; }
      };
      (modeSessions as unknown[]).forEach(putSession);
      // 旧形式（モード共通の 'session' キー）からの自動移行：モード別キーへ移して旧キーを消す
      // 形式が不正な記録は「無視した記録は削除しない」原則どおり旧キーを残し、件数表示を再読み込み後も安定させる
      if (legacySession !== undefined && putSession(legacySession)) {
        void this.write(async (db) => {
          for (const s of this.sessions.values()) await db.put('kv', s, sessionKey(s.mode));
          await db.delete('kv', 'session');
        });
      }
      if (this.sessions.size) {
        this.session = [...this.sessions.values()].reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
      }
      this.persistent = true;
    } catch (e) {
      this.db = null;
      this.persistent = false;
      this.storageError = (e as Error).message || '端末内保存を開始できませんでした';
    }
    this.emit();
  }

  private async write(fn: (db: IDBPDatabase) => Promise<unknown>) {
    if (!this.db) return;
    try {
      await fn(this.db);
    } catch (e) {
      this.storageError = `保存に失敗しました: ${(e as Error).message}`;
      this.emit();
    }
  }

  /**
   * 教材の読み込み後に、保存済みの中断データ・模擬試験を現在の教材と突き合わせる。
   * 存在しない問題は中断データから外し、選択肢順が問題と合わないものは初期順に戻す。ユーザーの回答履歴などは変更しない。
   */
  reconcile(byId: Map<string, Question>) {
    const fixOrder = (o: number[] | undefined, q: Question) => {
      const n = q.choices.length;
      const ok = Array.isArray(o) && o.length === n && new Set(o).size === n && o.every((v) => Number.isInteger(v) && v >= 0 && v < n);
      return ok ? (o as number[]) : Array.from({ length: n }, (_, i) => i);
    };
    let changed = false;
    for (const s of [...this.sessions.values()]) {
      const idx = s.questionIds.map((id, i) => ({ id, i })).filter(({ id }) => byId.has(id));
      const bad = idx.length !== s.questionIds.length || idx.some(({ id, i }) => fixOrder(s.orders[i], byId.get(id)!) !== s.orders[i]);
      if (bad) {
        const next: SessionState = {
          ...s,
          questionIds: idx.map((k) => k.id),
          orders: idx.map((k) => fixOrder(s.orders[k.i], byId.get(k.id)!)),
          results: idx.map((k) => s.results[k.i]),
          chosen: idx.map((k) => s.chosen[k.i]),
          inputs: idx.map((k) => s.inputs[k.i]),
          hidden: idx.map((k) => s.hidden[k.i]),
          index: Math.min(s.index, idx.length),
        };
        if (idx.length) {
          this.sessions.set(s.mode, next);
          if (this.session?.id === s.id) this.session = next;
          void this.write((db) => db.put('kv', next, sessionKey(s.mode)));
        } else {
          this.sessions.delete(s.mode);
          if (this.session?.id === s.id) this.session = null;
          void this.write((db) => db.delete('kv', sessionKey(s.mode)));
        }
        changed = true;
      }
    }
    for (const e of this.exams) {
      if (e.orders.every((o, i) => { const q = byId.get(e.questionIds[i]); return !q || fixOrder(o, q) === o; })) continue;
      this.saveExam({ ...e, orders: e.orders.map((o, i) => { const q = byId.get(e.questionIds[i]); return q ? fixOrder(o, q) : o; }) });
      changed = true;
    }
    return changed;
  }

  getState(qid: string): QuestionState {
    return this.states.get(qid) ?? { qid, attempts: 0, correctCount: 0 };
  }

  private putState(s: QuestionState) {
    this.states.set(s.qid, s);
    void this.write((db) => db.put('states', s));
  }

  /** 回答を記録する。初回回答かどうかはこの問題の過去の回答数で判定する */
  recordAnswer(rec: Omit<AnswerRecord, 'first' | 'id'>): AnswerRecord {
    const prev = this.getState(rec.qid);
    const first = prev.attempts === 0;
    const full: AnswerRecord = { ...rec, first };
    this.answers.push(full);
    void this.write(async (db) => {
      const id = await db.add('answers', { ...full });
      full.id = id as number;
    });
    this.putState({
      ...prev,
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (rec.correct ? 1 : 0),
      firstCorrect: first ? rec.correct : prev.firstCorrect,
      lastCorrect: rec.correct,
      lastAt: rec.at,
    });
    this.emit();
    return full;
  }

  setUnderstanding(qid: string, u: Understanding | undefined) {
    this.putState({ ...this.getState(qid), understanding: u });
    this.emit();
  }
  toggleTermFavorite(termId: string) {
    if (this.termFavorites.has(termId)) this.termFavorites.delete(termId);
    else this.termFavorites.add(termId);
    const arr = [...this.termFavorites];
    void this.write((db) => db.put('kv', arr, 'termFavorites'));
    this.emit();
  }
  toggleFavorite(qid: string) {
    const s = this.getState(qid);
    this.putState({ ...s, favorite: !s.favorite });
    this.emit();
  }
  toggleFlag(qid: string) {
    const s = this.getState(qid);
    this.putState({ ...s, flagged: !s.flagged });
    this.emit();
  }
  /** メモを保存する。上限（MEMO_MAX 文字）を超えて切り捨てた場合は true を返す */
  setMemo(qid: string, memo: string): boolean {
    this.putState({ ...this.getState(qid), memo: memo.slice(0, MEMO_MAX) || undefined });
    this.emit();
    return memo.length > MEMO_MAX;
  }

  updateSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...patch };
    const s = this.settings;
    void this.write((db) => db.put('kv', s, 'settings'));
    this.emit();
  }

  saveSession(s: SessionState | null) {
    if (s) {
      this.session = s;
      this.sessions.set(s.mode, s);
      void this.write((db) => db.put('kv', s, sessionKey(s.mode)));
    } else {
      const cur = this.session;
      this.session = null;
      if (cur) {
        this.sessions.delete(cur.mode);
        void this.write((db) => db.delete('kv', sessionKey(cur.mode)));
      }
    }
    this.emit();
  }

  /** 中断中セッションを表示対象にする（再開） */
  activateSession(s: SessionState) {
    this.session = s;
    this.emit();
  }

  /** 指定モードの中断セッションだけを破棄する（他モードの中断データは残る） */
  discardSession(mode: SessionState['mode']) {
    this.sessions.delete(mode);
    if (this.session?.mode === mode) this.session = null;
    void this.write((db) => db.delete('kv', sessionKey(mode)));
    this.emit();
  }

  saveExam(e: ExamRecord) {
    const i = this.exams.findIndex((x) => x.id === e.id);
    if (i >= 0) this.exams[i] = e;
    else this.exams.push(e);
    void this.write((db) => db.put('exams', e));
    this.emit();
  }
  deleteExam(id: string) {
    this.exams = this.exams.filter((e) => e.id !== id);
    void this.write((db) => db.delete('exams', id));
    this.emit();
  }

  addReport(r: ProblemReport) {
    this.reports.unshift(r);
    void this.write((db) => db.put('reports', r));
    this.emit();
  }
  deleteReport(id: string) {
    this.reports = this.reports.filter((r) => r.id !== id);
    void this.write((db) => db.delete('reports', id));
    this.emit();
  }

  exportData(): BackupData {
    return {
      answers: this.answers.map(({ id: _id, ...rest }) => rest),
      states: [...this.states.values()],
      exams: this.exams,
      settings: this.settings,
      reports: this.reports,
      session: this.session,
      sessions: [...this.sessions.values()],
      termFavorites: [...this.termFavorites],
    };
  }

  /** インポート（既存データを置き換える） */
  async replaceAll(d: BackupData) {
    this.answers = d.answers.map((a) => ({ ...a }));
    this.states = new Map(d.states.map((s) => [s.qid, s]));
    this.exams = [...d.exams].sort((a, b) => a.startedAt - b.startedAt);
    this.reports = [...d.reports];
    this.settings = { ...DEFAULT_SETTINGS, ...d.settings };
    const sessionList = d.sessions ?? (d.session ? [d.session] : []);
    this.sessions = new Map(sessionList.map((s) => [s.mode, s]));
    this.session = d.session ?? (sessionList.length ? sessionList.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b)) : null);
    if (this.session && !this.sessions.has(this.session.mode)) this.sessions.set(this.session.mode, this.session);
    this.termFavorites = new Set(cleanTermFavorites(d.termFavorites));
    if (this.db) {
      const tx = this.db.transaction(['answers', 'states', 'exams', 'reports', 'kv'], 'readwrite');
      await Promise.all([
        tx.objectStore('answers').clear(),
        tx.objectStore('states').clear(),
        tx.objectStore('exams').clear(),
        tx.objectStore('reports').clear(),
        tx.objectStore('kv').clear(),
      ]);
      for (const a of this.answers) {
        const { id: _id, ...rest } = a;
        a.id = (await tx.objectStore('answers').add(rest)) as number;
      }
      for (const s of this.states.values()) await tx.objectStore('states').put(s);
      for (const e of this.exams) await tx.objectStore('exams').put(e);
      for (const r of this.reports) await tx.objectStore('reports').put(r);
      await tx.objectStore('kv').put(this.settings, 'settings');
      for (const s of this.sessions.values()) await tx.objectStore('kv').put(s, sessionKey(s.mode));
      if (this.session) await tx.objectStore('kv').put(this.session, 'session');
      await tx.objectStore('kv').put([...this.termFavorites], 'termFavorites');
      await tx.done;
    }
    this.emit();
  }

  async clearAll() {
    await this.replaceAll({ answers: [], states: [], exams: [], reports: [], settings: { ...DEFAULT_SETTINGS }, session: null });
  }

  answersToday(now = Date.now()): number {
    const d = new Date(now);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    let n = 0;
    for (let i = this.answers.length - 1; i >= 0 && this.answers[i].at >= start; i--) n++;
    return n;
  }

  /** 直近に回答した問題 ID（新しい順・重複なし） */
  recentIds(limit = 30): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = this.answers.length - 1; i >= 0 && out.length < limit; i--) {
      const id = this.answers[i].qid;
      if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
    return out;
  }
}

export const store = new Store();
