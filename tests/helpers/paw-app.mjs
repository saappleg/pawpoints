import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function loadPawApp(options = {}) {
  let authListener;
  const state = {
    clients: new Map(),
    admins: new Map(),
    referral_claims: new Map(),
    referral_codes: new Map(),
    search_logs: new Map(),
    broadcasts: new Map()
  };
  for (const [collection, records] of Object.entries(options.records || {})) {
    state[collection] = new Map(Object.entries(records).map(([id, data]) => [id, structuredClone(data)]));
  }

  const transactionLog = [];
  const queryLog = [];

  function collectionMap(name) {
    if (!state[name]) state[name] = new Map();
    return state[name];
  }

  function locate(reference) {
    return collectionMap(reference.collection).get(reference.id);
  }

  function snapshot(reference) {
    const data = locate(reference);
    return {
      id: reference.id,
      ref: reference,
      exists: () => data !== undefined,
      data: () => data === undefined ? undefined : structuredClone(data)
    };
  }

  const authSdk = {
    currentUser: null,
    onAuthStateChanged(next) { authListener = next; return () => {}; },
    useDeviceLanguage() {},
    signOut: async () => {},
    sendPasswordResetEmail: async () => {},
    createUserWithEmailAndPassword: async () => { throw new Error('Unexpected auth call'); },
    signInWithEmailAndPassword: async () => { throw new Error('Unexpected auth call'); },
    signInWithPopup: async () => { throw new Error('Unexpected auth call'); }
  };

  const firestoreSdk = {
    async getDoc(reference) {
      const capturedSnapshot = snapshot(reference);
      return options.getDoc
        ? options.getDoc(reference, capturedSnapshot)
        : capturedSnapshot;
    },
    async getDocs(query) {
      queryLog.push(query.collection);
      let entries = [...collectionMap(query.collection).entries()];
      for (const constraint of query.constraints || []) {
        if (constraint.where) {
          const [field, operator, value] = constraint.where;
          entries = entries.filter(([, data]) => {
            if (operator === '==') return data[field] === value;
            if (operator === '>=') return data[field] >= value;
            if (operator === '<=') return data[field] <= value;
            return false;
          });
        }
        if (constraint.orderBy) {
          const [field, direction] = constraint.orderBy;
          entries.sort(([leftId, left], [rightId, right]) => {
            const order = left[field] < right[field] ? -1 : (left[field] > right[field] ? 1 : leftId.localeCompare(rightId));
            return direction === 'desc' ? -order : order;
          });
        }
        if (constraint.limit) entries = entries.slice(0, constraint.limit);
      }
      const docs = entries.map(([id, data]) => ({
        id,
        ref: { collection: query.collection, id },
        exists: () => true,
        data: () => structuredClone(data)
      }));
      return { docs, empty: docs.length === 0, size: docs.length, docChanges: () => [] };
    },
    async setDoc(reference, data, options = {}) {
      const current = locate(reference);
      const next = options.merge && current ? { ...current, ...structuredClone(data) } : structuredClone(data);
      collectionMap(reference.collection).set(reference.id, next);
    },
    async updateDoc(reference, data) {
      const existing = locate(reference);
      if (!existing) throw new Error('Document does not exist.');
      Object.assign(existing, structuredClone(data));
    },
    async deleteDoc(reference) { collectionMap(reference.collection).delete(reference.id); },
    async addDoc(reference, data) {
      const id = `test-${crypto.randomUUID()}`;
      collectionMap(reference.collection).set(id, structuredClone(data));
      return { id, collection: reference.collection };
    },
    async runTransaction(_database, callback) {
      const pendingWrites = [];
      const transaction = {
        async get(reference) { return snapshot(reference); },
        update(reference, data) { pendingWrites.push({ type: 'update', reference, data: structuredClone(data) }); },
        set(reference, data) { pendingWrites.push({ type: 'set', reference, data: structuredClone(data) }); }
      };
      const result = await callback(transaction);
      for (const write of pendingWrites) {
        if (write.type === 'update' && !locate(write.reference)) {
          throw new Error('Document does not exist.');
        }
      }
      transactionLog.push(pendingWrites.map(write => ({
        type: write.type,
        reference: { ...write.reference },
        data: structuredClone(write.data)
      })));
      for (const write of pendingWrites) {
        if (write.type === 'set') {
          collectionMap(write.reference.collection).set(write.reference.id, write.data);
        } else {
          const existing = locate(write.reference);
          if (!existing) throw new Error('Document does not exist.');
          Object.assign(existing, write.data);
        }
      }
      return result;
    }
  };

  const window = {
    location: new URL('https://petcarebysteven.me/'),
    navigator: {},
    PET_CARE_NOTIFICATIONS_URL: options.notificationServiceUrl || '',
    PET_CARE_ONESIGNAL_APP_ID: options.oneSignal ? 'test-onesignal-app' : '',
    OneSignalDeferred: options.oneSignal
      ? { push(callback) { Promise.resolve().then(() => callback(options.oneSignal)); } }
      : { push() {} },
    loadOneSignalSdk: options.oneSignal ? async () => {} : undefined,
    addEventListener() {},
    dispatchEvent() {},
    matchMedia() { return { matches: false, addEventListener() {} }; },
    history: { pushState() {} }
  };
  const document = {
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    getElementById() { return null; },
    createElement() { return { addEventListener() {}, dataset: {}, style: {} }; }
  };
  const localStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); }
  };

  let confirmResult = options.confirmResult ?? true;
  const NativeDate = Date;
  class TestDate extends NativeDate {
    constructor(...argumentsList) {
      super(...(argumentsList.length ? argumentsList : [options.now || NativeDate.now()]));
    }

    static now() {
      return options.now ? new NativeDate(options.now).getTime() : NativeDate.now();
    }
  }
  const sandbox = {
    console: { error() {}, warn() {}, log() {}, info() {} },
    window,
    document,
    navigator: {},
    localStorage,
    fetch: options.fetch || (async () => { throw new Error('Unexpected network call'); }),
    confirm: () => confirmResult,
    alert: options.alert || (() => {}),
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    URL,
    URLSearchParams,
    Date: TestDate,
    IntersectionObserver: undefined,
    requestAnimationFrame(callback) { callback(); return 0; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    crypto,
    structuredClone,
    initializeApp: () => ({}),
    GoogleAuthProvider: class GoogleAuthProvider {},
    createUserWithEmailAndPassword: authSdk.createUserWithEmailAndPassword,
    getAuth: () => authSdk,
    onAuthStateChanged: (instance, next, error) => instance.onAuthStateChanged(next, error),
    reload: async () => {},
    sendEmailVerification: async () => {},
    sendPasswordResetEmail: authSdk.sendPasswordResetEmail,
    signInWithEmailAndPassword: authSdk.signInWithEmailAndPassword,
    signInWithPopup: authSdk.signInWithPopup,
    signOut: authSdk.signOut,
    updateEmail: async () => {},
    useDeviceLanguage: () => {},
    addDoc: firestoreSdk.addDoc,
    collection: (reference, ...parts) => ({
      collection: reference?.collection
        ? (reference.id ? `${reference.collection}/${reference.id}/${parts.join('/')}` : [reference.collection, ...parts].filter(Boolean).join('/'))
        : parts.join('/')
    }),
    deleteDoc: firestoreSdk.deleteDoc,
    doc: (reference, ...parts) => {
      if (parts.length > 1) return { collection: [...parts.slice(0, -1)].join('/'), id: parts.at(-1) };
      if (parts.length === 0) return { collection: reference.collection, id: `test-${crypto.randomUUID()}` };
      return { collection: reference.collection, id: parts[0] };
    },
    getDoc: firestoreSdk.getDoc,
    getDocs: firestoreSdk.getDocs,
    getFirestore: () => ({}),
    limit: value => ({ limit: value }),
    onSnapshot: () => () => {},
    orderBy: (field, direction) => ({ orderBy: [field, direction] }),
    query: (reference, ...constraints) => ({ ...reference, constraints }),
    serverTimestamp: () => new Date(),
    setDoc: firestoreSdk.setDoc,
    updateDoc: firestoreSdk.updateDoc,
    where: (...values) => ({ where: values }),
    runTransaction: firestoreSdk.runTransaction,
    initializeAppCheck() {},
    ReCaptchaEnterpriseProvider: class ReCaptchaEnterpriseProvider {}
  };

  let source = await readFile(path.join(projectRoot, 'src/app.js'), 'utf8');
  source = source.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*/gm, '');
  vm.runInNewContext(source, sandbox, { filename: 'src/app.js' });

  return {
    app: window.pawApp(),
    state,
    transactionLog,
    queryLog,
    authSdk,
    get authListener() { return authListener; },
    window,
    localStorage,
    setConfirmResult(value) { confirmResult = value; }
  };
}
