/**
 * An in-memory stand-in for the Firestore Admin API, enough for the server services: documents,
 * collections, where/orderBy/limit queries, set with merge or mergeFields, batches, transactions and
 * FieldValue.
 */

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const parentOf = path => path.split('/').slice(0, -1).join('/');

export function createFakeFirestore() {
  const store = new Map();
  let autoId = 0;

  const FieldValue = { delete: () => ({ __op: 'delete' }), increment: n => ({ __op: 'inc', n }) };

  function write(path, data, merge) {
    const current = merge && store.has(path) ? clone(store.get(path)) : {};
    for (const [k, v] of Object.entries(data)) {
      if (v && v.__op === 'delete') delete current[k];
      else if (v && v.__op === 'inc') current[k] = (current[k] || 0) + v.n;
      else current[k] = clone(v);
    }
    store.set(path, current);
  }

  const snap = path => ({ id: path.split('/').pop(), exists: store.has(path), data: () => clone(store.get(path)), ref: new DocRef(path) });

  class DocRef {
    constructor(path) { this.path = path; this.id = path.split('/').pop(); }
    collection(name) { return new ColRef(`${this.path}/${name}`); }
    async get() { return snap(this.path); }
    async set(data, opts) {
      if (opts && opts.mergeFields) {
        // Only the fields named change: one named but not given is removed
        const given = {};
        for (const f of opts.mergeFields) given[f] = f in data ? data[f] : FieldValue.delete();
        write(this.path, given, true);
      } else write(this.path, data, opts && opts.merge);
    }
    async update(data) {
      if (!store.has(this.path)) throw new Error('No document to update: ' + this.path);
      write(this.path, data, true);
    }
    async delete() { store.delete(this.path); }
  }

  class ColRef {
    constructor(path, filters = [], order = null, lim = null, dir = 'asc') { Object.assign(this, { path, filters, order, lim, dir }); }
    doc(id) { return new DocRef(`${this.path}/${id || 'auto' + (++autoId)}`); }
    async add(data) { const ref = this.doc(); await ref.set(data); return ref; }
    where(f, op, v) { return new ColRef(this.path, [...this.filters, [f, op, v]], this.order, this.lim, this.dir); }
    orderBy(f, dir = 'asc') { return new ColRef(this.path, this.filters, f, this.lim, dir); }
    limit(n) { return new ColRef(this.path, this.filters, this.order, n, this.dir); }
    async get() {
      let docs = [...store.keys()].filter(k => parentOf(k) === this.path).map(snap).filter(d => this.filters.every(([f, op, v]) => {
        const x = f.split('.').reduce((o, k) => (o == null ? undefined : o[k]), d.data());
        if (x === undefined) return false;   // like Firestore: a missing field never matches
        return op === '==' ? x === v : op === '<' ? x < v : op === '>' ? x > v : op === '>=' ? x >= v : op === '<=' ? x <= v : op === 'in' ? v.includes(x) : op === 'array-contains' ? Array.isArray(x) && x.includes(v) : false;
      }));
      if (this.order) {
        // Like Firestore, ordering by a field leaves out documents without it
        docs = docs.filter(d => d.data()[this.order] !== undefined);
        docs.sort((a, b) => (a.data()[this.order] - b.data()[this.order]) * (this.dir === 'desc' ? -1 : 1));
      }
      if (this.lim) docs = docs.slice(0, this.lim);
      return { docs, empty: docs.length === 0, size: docs.length, forEach: f => docs.forEach(f) };
    }
  }

  const db = {
    collection: name => new ColRef(name),
    doc: path => new DocRef(path),
    batch: () => {
      const ops = [];
      return {
        set: (ref, d, o) => ops.push(() => ref.set(d, o)),
        update: (ref, d) => ops.push(() => ref.update(d)),
        delete: ref => ops.push(() => ref.delete()),
        commit: async () => { for (const op of ops) await op(); }
      };
    },
    runTransaction: async fn => fn({
      get: ref => ref.get(),
      set: (ref, d, o) => ref.set(d, o),
      update: (ref, d) => ref.update(d),
      delete: ref => ref.delete()
    })
  };

  // Top-level documents of a collection, with their IDs
  const docs = collection => [...store.keys()]
    .filter(k => parentOf(k) === collection)
    .map(k => ({ id: k.split('/').pop(), ...store.get(k) }));

  return { db, FieldValue, store, write, docs, get: path => store.get(path) };
}
